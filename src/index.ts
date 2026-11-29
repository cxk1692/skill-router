#!/usr/bin/env node
import fs from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { getDefaultVaultDir, MCP_FIXED_SCHEMA_TOKENS } from "./constants.js";
import { startMcpServer } from "./mcp/server.js";
import { HybridSkillRouter } from "./services/router.js";
import { formatStatsReport, loadTelemetrySummary, recordRouteTelemetry } from "./services/telemetry.js";
import {
  absorbSkillsToVault,
  importSkillsToVault,
  loadCatalog,
  pinSkillInVault,
  restoreSkillsFromVault,
  scanSkillDirectories
} from "./services/vault.js";

function printHelp(): void {
  console.log(`
⚡ skill-router — Local Skill Vault & Bilingual Intent Router (MCP + Hook)

Usage:
  skill-router scan [dirs...] [--vault <dir>]         Read-only audit of skill token bloat & duplicate clusters
  skill-router import [dirs...] [--vault <dir>]       Safely copy skills into Vault & build bilingual index
  skill-router absorb [dirs...] [--vault <dir>]       Move host skills into Vault (supports --dry-run)
  skill-router restore [--id <skill>] [--vault <dir>] Restore absorbed skills back to original host paths
  skill-router route "<query>" [--top <k>] [--all]    Test intent routing, folded duplicates & token savings
  skill-router list [--cluster <id>] [--vault <dir>]  List indexed skills and elected cluster primaries
  skill-router pin <skill-id> [--vault <dir>]         Pin your preferred skill as primary for its cluster
  skill-router stats [--markdown] [--vault <dir>]     Show cumulative token-saving report card
  skill-router mcp [--vault <dir>]                    Start ultra-thin MCP server over stdio (~380 tokens)
  skill-router hook [--vault <dir>]                   Run zero-turn UserPromptSubmit hook (reads stdin)

Environment Variables:
  SKILL_ROUTER_HOME          Custom vault directory (default: ~/.skill-router)
  SKILL_ROUTER_LLM_API_KEY   Optional cheap LLM API key for Stage-2 ambiguous rerank
  SKILL_ROUTER_LLM_BASE_URL  Optional OpenAI-compatible base URL (default: https://api.openai.com/v1)
  SKILL_ROUTER_LLM_MODEL     Optional model name (e.g. gemini-2.5-flash-lite, deepseek-chat)
`);
}

async function readStdinText(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function handleHook(vaultDir: string): Promise<void> {
  const rawInput = (await readStdinText()).trim();
  if (!rawInput) return;

  let prompt = rawInput;
  let isJsonHook = false;
  try {
    const parsed = JSON.parse(rawInput) as { prompt?: string; user_prompt?: string; message?: string };
    const extracted = parsed.prompt ?? parsed.user_prompt ?? parsed.message;
    if (typeof extracted === "string") {
      prompt = extracted;
      isJsonHook = true;
    }
  } catch {
    // plain text stdin
  }

  const catalog = await loadCatalog(vaultDir);
  if (!catalog || catalog.skills.length === 0) return;

  const router = new HybridSkillRouter(catalog);
  const res = await router.route(prompt, { topK: 1, mode: "hook" });
  await recordRouteTelemetry(res, "hook", vaultDir);

  if (res.status !== "matched" || res.matches.length === 0) {
    return; // Silent exit = 0 tokens injected on chitchat / unrelated prompts
  }

  const top = res.matches[0];
  const absDir = path.isAbsolute(top.skill.vaultDir)
    ? top.skill.vaultDir
    : path.join(vaultDir, top.skill.vaultDir);
  const skillMdPath = path.join(absDir, "SKILL.md");

  let content = top.skill.description;
  try {
    content = await fs.readFile(skillMdPath, "utf8");
  } catch {
    // fallback
  }

  const contextBlock =
    `<routed_skill id="${top.skill.id}" base_dir="${absDir}" score="${top.score}">\n` +
    `${content}\n` +
    `</routed_skill>`;

  if (isJsonHook) {
    console.log(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "UserPromptSubmit",
          additionalContext: contextBlock
        }
      })
    );
  } else {
    console.log(contextBlock);
  }
}

async function main(): Promise<void> {
  const parsed = parseArgs({
    allowPositionals: true,
    options: {
      vault: { type: "string" },
      top: { type: "string", short: "k" },
      all: { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      id: { type: "string" },
      cluster: { type: "string" },
      markdown: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false }
    }
  });

  const [cmd, ...rest] = parsed.positionals;
  const vaultDir = parsed.values.vault ? path.resolve(parsed.values.vault) : getDefaultVaultDir();

  if (!cmd || parsed.values.help) {
    printHelp();
    return;
  }

  switch (cmd) {
    case "scan": {
      const report = await scanSkillDirectories(rest);
      console.log(`\n🔍 Read-Only Skill Audit`);
      console.log(`Scanned Directories   : ${report.scannedDirs.join(", ") || "(none found)"}`);
      console.log(`Total Skills Found    : ${report.totalSkills}`);
      console.log(`Per-Turn Catalog Bloat: ${report.totalCatalogTokens.toLocaleString()} tokens (every single turn!)`);
      console.log(`Full SKILL.md Bodies  : ${report.totalBodyTokens.toLocaleString()} tokens`);
      console.log(
        `Estimated MCP Saving  : ${Math.max(0, report.totalCatalogTokens - MCP_FIXED_SCHEMA_TOKENS).toLocaleString()} tokens/turn (${
          report.totalCatalogTokens > 0
            ? Math.round((Math.max(0, report.totalCatalogTokens - MCP_FIXED_SCHEMA_TOKENS) / report.totalCatalogTokens) * 1000) / 10
            : 0
        }%)  -- saves the CATALOG only; a matched SKILL.md body is still injected on demand`
      );

      const dupClusters = report.clusters.filter((c) => c.cluster !== "general" && c.count > 1);
      if (dupClusters.length > 0) {
        console.log(`⚠️  Duplicate / Overlapping Skill Clusters Detected (${dupClusters.length}):`);
        for (const c of dupClusters) {
          console.log(
            `  • [${c.label}] (${c.count} skills) -> Elected Primary: "${c.primaryId}" | Alternates: ${c.members
              .filter((m) => m !== c.primaryId)
              .join(", ")}`
          );
        }
      }
      break;
    }

    case "import": {
      const catalog = await importSkillsToVault(rest, vaultDir);
      console.log(`✅ Imported ${catalog.skills.length} skills into Vault: ${vaultDir}`);
      console.log(
        `   Baseline catalog bloat indexed: ${catalog.totalCatalogTokens.toLocaleString()} tokens/turn -> Compressed to ~${MCP_FIXED_SCHEMA_TOKENS} tokens (MCP) / 0 tokens (Hook).`
      );
      break;
    }

    case "absorb": {
      const dryRun = Boolean(parsed.values["dry-run"]);
      const res = await absorbSkillsToVault(rest, vaultDir, { dryRun });
      console.log(
        `${dryRun ? "[DRY-RUN] Would absorb" : "✅ Absorbed"} ${res.absorbedCount} skills into ${vaultDir} (frees ${res.savedCatalogTokens.toLocaleString()} per-turn catalog tokens).`
      );
      if (!dryRun && res.absorbedCount > 0) {
        console.log(`   Original paths saved in manifest.json. Run "skill-router restore" anytime to undo.`);
      }
      break;
    }

    case "restore": {
      const dryRun = Boolean(parsed.values["dry-run"]);
      const res = await restoreSkillsFromVault(vaultDir, {
        skillId: parsed.values.id,
        dryRun
      });
      console.log(`${dryRun ? "[DRY-RUN] Would restore" : "✅ Restored"} ${res.restoredCount} skills.`);
      for (const p of res.restoredPaths) console.log(`  ↩ ${p}`);
      break;
    }

    case "route": {
      const query = rest.join(" ").trim();
      if (!query) {
        console.error(`Error: Please provide a query, e.g. skill-router route "帮我做个产品发布会PPT"`);
        process.exitCode = 1;
        return;
      }
      const catalog = await loadCatalog(vaultDir);
      if (!catalog) {
        console.error(`No catalog found in ${vaultDir}. Run "skill-router import" first.`);
        process.exitCode = 1;
        return;
      }
      const topK = parsed.values.top ? parseInt(parsed.values.top, 10) : 1;
      const router = new HybridSkillRouter(catalog);
      const result = await router.route(query, {
        topK,
        includeAlternates: Boolean(parsed.values.all),
        mode: "cli"
      });
      await recordRouteTelemetry(result, "cli", vaultDir);

      console.log(`\n🎯 Query      : "${result.query}"`);
      console.log(`⚡ Status     : ${result.status} (${result.stage}, confidence=${result.confidence}, ${result.latencyMs}ms)`);
      console.log(
        `💰 Accounting : Baseline ${result.accounting.baselineCatalogTokens.toLocaleString()} tok -> Saved ${result.accounting.netSavedTokens.toLocaleString()} catalog tok (${result.accounting.savingRatio}%)`
      );

      if (result.matches.length > 0) {
        console.log(`\nMatched Skills:`);
        for (const m of result.matches) {
          console.log(
            `  ★ ${m.skill.id} [score=${m.score}] (${m.skill.clusterLabel}) — ${m.reason}` +
              (m.suppressedAlternates.length > 0
                ? `\n    └─ Folded duplicates: ${m.suppressedAlternates.join(", ")}`
                : "")
          );
        }
      }
      break;
    }

    case "list": {
      const catalog = await loadCatalog(vaultDir);
      if (!catalog) {
        console.error(`No catalog found in ${vaultDir}.`);
        process.exitCode = 1;
        return;
      }
      const filterCluster = parsed.values.cluster;
      const items = filterCluster
        ? catalog.skills.filter((s) => s.cluster === filterCluster)
        : catalog.skills;
      console.log(`📦 Vault (${vaultDir}) — ${items.length} skills:\n`);
      for (const s of items) {
        const badge = s.pinned ? "📌 PINNED" : s.isPrimary ? "★ PRIMARY" : "  alt    ";
        console.log(
          `${badge} | ${s.id.padEnd(28)} | ${s.cluster.padEnd(18)} | cat:${String(s.catalogTokens).padStart(4)}t | q:${s.qualityScore}`
        );
      }
      break;
    }

    case "pin": {
      const targetId = rest[0] ?? parsed.values.id;
      if (!targetId) {
        console.error(`Usage: skill-router pin <skill-id>`);
        process.exitCode = 1;
        return;
      }
      const pinned = await pinSkillInVault(targetId, vaultDir);
      console.log(`📌 Pinned "${pinned.id}" as Primary winner for cluster [${pinned.clusterLabel}].`);
      break;
    }

    case "stats": {
      const catalog = await loadCatalog(vaultDir);
      const summary = await loadTelemetrySummary(vaultDir);
      console.log(formatStatsReport(summary, catalog, Boolean(parsed.values.markdown)));
      break;
    }

    case "mcp": {
      await startMcpServer(vaultDir);
      break;
    }

    case "hook": {
      await handleHook(vaultDir);
      break;
    }

    default:
      console.error(`Unknown command: "${cmd}"`);
      printHelp();
      process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(`Fatal error:`, err instanceof Error ? err.message : err);
  process.exit(1);
});
