import fs from "node:fs/promises";
import path from "node:path";
import { DOMAIN_CLUSTERS } from "../constants.js";
import { SkillEntry } from "../types.js";
import { parseSkillMarkdown, sha256Text, slugifySkillId } from "../utils/markdown.js";
import { estimateTokens } from "../utils/tokenizer.js";

const ASSET_SUBDIRS = ["scripts", "references", "reference", "examples", "resources", "templates"];

/**
 * Recursively collects relative file paths inside known skill asset subdirectories (up to 60 files).
 */
async function collectSkillAssets(skillDir: string): Promise<string[]> {
  const assets: string[] = [];

  async function walk(currentDir: string, depth: number) {
    if (depth > 3 || assets.length >= 60) return;
    let entries;
    try {
      entries = await fs.readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (assets.length >= 60) break;
      if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.name === "__pycache__") {
        continue;
      }
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath, depth + 1);
      } else if (entry.isFile()) {
        const rel = path.relative(skillDir, fullPath).replace(/\\/g, "/");
        if (rel !== "SKILL.md") {
          assets.push(rel);
        }
      }
    }
  }

  for (const sub of ASSET_SUBDIRS) {
    const subPath = path.join(skillDir, sub);
    try {
      const stat = await fs.stat(subPath);
      if (stat.isDirectory()) {
        await walk(subPath, 1);
      }
    } catch {
      // subdir does not exist
    }
  }

  return assets.sort();
}

/**
 * Classifies a skill into a semantic domain cluster and extracts bilingual trigger phrases.
 */
function classifyClusterAndTriggers(
  id: string,
  name: string,
  description: string,
  headings: string[]
): {
  cluster: string;
  clusterLabel: string;
  zhTriggers: string[];
  enTriggers: string[];
} {
  const combined = `${id} ${name} ${description}`;
  const matchedRules: Array<{ rule: (typeof DOMAIN_CLUSTERS)[number]; weight: number }> = [];

  for (const rule of DOMAIN_CLUSTERS) {
    let weight = 0;
    if (rule.skillPattern.test(`${id} ${name}`)) {
      weight += 3;
    }
    if (rule.skillPattern.test(description)) {
      weight += 1;
    }
    if (weight > 0) {
      matchedRules.push({ rule, weight });
    }
  }

  matchedRules.sort((a, b) => b.weight - a.weight);

  // Extract inline Chinese phrases already present in description/headings
  const inlineZh = new Set<string>();
  const zhQuoted = `${description} ${headings.join(" ")}`.match(/[\u4e00-\u9fff]{2,8}/g);
  if (zhQuoted) {
    for (const phrase of zhQuoted.slice(0, 18)) {
      if (!["当用户", "使用此技能", "本技能", "适用于", "包括但不限于", "如果用户"].includes(phrase)) {
        inlineZh.add(phrase);
      }
    }
  }

  // Extract clean English keywords from id & name
  const inlineEn = new Set<string>();
  for (const part of `${id} ${name}`.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3)) {
    if (part !== "skill" && part !== "qoder") inlineEn.add(part);
  }

  if (matchedRules.length === 0) {
    return {
      cluster: "general",
      clusterLabel: "通用独立技能",
      zhTriggers: Array.from(inlineZh),
      enTriggers: Array.from(inlineEn)
    };
  }

  // Umbrella meta-routers (e.g. a generic "documents" wrapper touching 4+ office formats) stay in their own bucket
  if (matchedRules.length >= 4 && matchedRules[0].weight === 1) {
    return {
      cluster: "general",
      clusterLabel: "综合套件路由",
      zhTriggers: Array.from(inlineZh),
      enTriggers: Array.from(inlineEn)
    };
  }

  const best = matchedRules[0].rule;
  // Keep skill-specific native Chinese phrases first, then append cluster bridge aliases
  const nativeList = Array.from(inlineZh);
  for (const z of best.zhAliases) inlineZh.add(z);
  for (const e of best.enAliases) inlineEn.add(e);

  return {
    cluster: best.id,
    clusterLabel: best.label,
    // Prefix native phrases with "!" marker internally? Better: keep clean strings,
    // router checks description/headings directly for high-precision native differentiation!
    zhTriggers: [...nativeList, ...best.zhAliases.filter((z) => !nativeList.includes(z))],
    enTriggers: Array.from(inlineEn)
  };
}

/**
 * Scores a skill's engineering completeness so the best implementation wins primary status
 * when a user has multiple overlapping skills (e.g. 5 PPT skills).
 */
function computeQualityScore(
  id: string,
  description: string,
  headings: string[],
  assets: string[],
  bodyTokens: number
): number {
  let score = 10;
  const hasScripts = assets.some((a) => a.startsWith("scripts/"));
  const hasRefs = assets.some((a) => a.startsWith("references/") || a.startsWith("reference/"));
  if (hasScripts) score += 20;
  if (hasRefs) score += 12;
  score += Math.min(10, assets.length * 1.5);
  score += Math.min(10, headings.length * 1.2);
  if (description.length >= 80) score += 6;
  if (bodyTokens >= 300 && bodyTokens <= 6000) score += 8;
  // Canonical concise names (e.g. "pptx", "docx", "xlsx", "pdf", "slides") get a clean-naming bonus
  if (/^[a-z]{3,10}$/.test(id)) score += 6;
  return Math.round(score * 10) / 10;
}

/**
 * Compiles a single skill directory containing SKILL.md into a SkillEntry.
 */
export async function compileSkillDirectory(
  skillDir: string,
  vaultRelDir?: string,
  existingIds?: Set<string>
): Promise<SkillEntry | null> {
  const skillMdPath = path.join(skillDir, "SKILL.md");
  let raw: string;
  try {
    raw = await fs.readFile(skillMdPath, "utf8");
  } catch {
    return null;
  }

  const folderName = path.basename(skillDir);
  const parsed = parseSkillMarkdown(raw, folderName);
  let id = slugifySkillId(folderName || parsed.name);

  if (existingIds) {
    let suffix = 2;
    const baseId = id;
    while (existingIds.has(id)) {
      id = `${baseId}-${suffix++}`;
    }
    existingIds.add(id);
  }

  const assets = await collectSkillAssets(skillDir);
  const { cluster, clusterLabel, zhTriggers, enTriggers } = classifyClusterAndTriggers(
    id,
    parsed.name,
    parsed.description,
    parsed.headings
  );

  // Typical host system prompt line per skill: "- <name> (<path>): <description>"
  const catalogLine = `- ${parsed.name} (${skillMdPath}): ${parsed.description}`;
  const catalogTokens = estimateTokens(catalogLine);
  const bodyTokens = estimateTokens(raw);
  const qualityScore = computeQualityScore(id, parsed.description, parsed.headings, assets, bodyTokens);

  return {
    id,
    name: parsed.name,
    description: parsed.description,
    vaultDir: vaultRelDir ?? skillDir,
    sourceDir: path.resolve(skillDir),
    cluster,
    clusterLabel,
    isPrimary: true,
    pinned: false,
    qualityScore,
    zhTriggers,
    enTriggers,
    headings: parsed.headings,
    assets,
    catalogTokens,
    bodyTokens,
    sha256: sha256Text(raw)
  };
}

/**
 * Elects a single Primary skill per duplicate domain cluster (excluding 'general').
 * Respects user-pinned skills first, then highest qualityScore.
 */
export function electClusterPrimaries(entries: SkillEntry[]): void {
  const byCluster = new Map<string, SkillEntry[]>();
  for (const entry of entries) {
    if (entry.cluster === "general") {
      entry.isPrimary = true;
      continue;
    }
    const list = byCluster.get(entry.cluster) ?? [];
    list.push(entry);
    byCluster.set(entry.cluster, list);
  }

  for (const [, group] of byCluster) {
    group.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      if (b.qualityScore !== a.qualityScore) return b.qualityScore - a.qualityScore;
      return a.id.localeCompare(b.id);
    });
    group.forEach((item, idx) => {
      item.isPrimary = idx === 0;
    });
  }
}
