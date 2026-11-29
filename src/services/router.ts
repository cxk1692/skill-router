import { CHITCHAT_EXACT_REGEX, HOOK_FIXED_SCHEMA_TOKENS, MCP_FIXED_SCHEMA_TOKENS } from "../constants.js";
import { RouteMatch, RouterOptions, RouteResult, SkillEntry, VaultCatalog } from "../types.js";
import { tokenizeBilingual } from "../utils/tokenizer.js";

interface IndexedDoc {
  skill: SkillEntry;
  termFreq: Map<string, number>;
  docLen: number;
}

export class HybridSkillRouter {
  private catalog: VaultCatalog;
  private docs: IndexedDoc[] = [];
  private docFreq = new Map<string, number>();
  private avgDocLen = 1;

  constructor(catalog: VaultCatalog) {
    this.catalog = catalog;
    this.buildIndex();
  }

  private buildIndex(): void {
    const skills = this.catalog.skills;
    if (skills.length === 0) return;

    let totalLen = 0;
    for (const skill of skills) {
      // Weight fields by repeating high-signal tokens in synthetic document representation
      const weightedSource = [
        skill.id,
        skill.id,
        skill.name,
        skill.name,
        skill.zhTriggers.join(" "),
        skill.zhTriggers.join(" "),
        skill.enTriggers.join(" "),
        skill.clusterLabel,
        skill.description,
        skill.headings.join(" ")
      ].join(" ");

      const tokens = tokenizeBilingual(weightedSource);
      const tf = new Map<string, number>();
      for (const tok of tokens) {
        tf.set(tok, (tf.get(tok) ?? 0) + 1);
      }

      for (const uniqueTok of tf.keys()) {
        this.docFreq.set(uniqueTok, (this.docFreq.get(uniqueTok) ?? 0) + 1);
      }

      const docLen = Math.max(1, tokens.length);
      totalLen += docLen;
      this.docs.push({ skill, termFreq: tf, docLen });
    }

    this.avgDocLen = totalLen / skills.length;
  }

  /**
   * Executes Stage 0 (Chitchat filter) -> Stage 1 (Bilingual BM25 + Phrase Boost + Cluster Folding)
   * -> Stage 2 (Optional cheap LLM rerank fallback when ambiguous).
   */
  public async route(query: string, options: RouterOptions = {}): Promise<RouteResult> {
    const start = performance.now();
    const topK = Math.max(1, Math.min(options.topK ?? 1, 5));
    const mode = options.mode ?? "mcp";
    const routerOverhead = mode === "hook" ? HOOK_FIXED_SCHEMA_TOKENS : MCP_FIXED_SCHEMA_TOKENS;
    const baseline = this.catalog.totalCatalogTokens;

    const trimmed = query.trim();

    // Stage 0: Instant zero-cost bypass for greetings / trivial acks
    if (!trimmed || CHITCHAT_EXACT_REGEX.test(trimmed)) {
      const latencyMs = Math.round((performance.now() - start) * 100) / 100;
      return {
        query,
        status: "chitchat_bypassed",
        stage: "stage0_chitchat",
        confidence: "none",
        matches: [],
        latencyMs,
        accounting: this.computeAccounting(baseline, routerOverhead, 0)
      };
    }

    // Stage 1: Weighted Bilingual BM25 + Exact Trigger Phrase Boost
    const queryLower = trimmed.toLowerCase();
    const queryTokens = tokenizeBilingual(trimmed);
    const N = this.docs.length;
    const k1 = 1.5;
    const b = 0.75;

    const rawScored: Array<{ skill: SkillEntry; score: number; matchedHints: string[]; explicitNamed: boolean }> = [];

    for (const doc of this.docs) {
      let score = 0;
      const hints = new Set<string>();
      const s = doc.skill;

      // 1a. Explicit skill ID, name, or distinctive brand token mention in query
      const idLower = s.id.toLowerCase();
      const nameLower = s.name.toLowerCase();
      const GENERIC_ID_PARTS = new Set([
        "skill", "skills", "qoder", "create", "creator", "general", "basic",
        "video", "image", "data", "analysis", "report", "generator", "office",
        "pdf", "ppt", "pptx", "docx", "xlsx", "excel", "web", "app", "agent", "mcp", "cli"
      ]);
      const brandParts = idLower
        .split(/[-_]+/)
        .filter((p) => p.length >= 4 && !GENERIC_ID_PARTS.has(p));

      let explicitNamed = false;
      const isGenericId = GENERIC_ID_PARTS.has(idLower);
      if (!isGenericId && idLower.length >= 4 && queryLower.includes(idLower)) {
        score += 18;
        hints.add(`id:${s.id}`);
        explicitNamed = true;
      } else if (!isGenericId && nameLower.length >= 4 && queryLower.includes(nameLower)) {
        score += 16;
        hints.add(`name:${s.name}`);
        explicitNamed = true;
      } else {
        const hitBrand = brandParts.find((bp) => queryLower.includes(bp));
        if (hitBrand) {
          score += 15;
          hints.add(`brand:${hitBrand}`);
          explicitNamed = true;
        }
      }

      // 1b. Native description/heading phrase match vs shared cluster bridge alias match
      const nativeTextLower = `${s.description} ${s.headings.join(" ")}`.toLowerCase();
      for (const zh of s.zhTriggers) {
        const zLower = zh.toLowerCase();
        if (zLower.length >= 2 && queryLower.includes(zLower)) {
          const isNative = nativeTextLower.includes(zLower);
          score += isNative ? 6.5 + Math.min(4, zLower.length * 0.8) : 2.8;
          hints.add(zh);
        }
      }
      for (const en of s.enTriggers) {
        const eLower = en.toLowerCase();
        if (eLower.length >= 3 && queryLower.includes(eLower)) {
          const boundaryRegex = /^[a-z0-9]+$/.test(eLower)
            ? new RegExp(`\\b${eLower.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "i")
            : null;
          if (!boundaryRegex || boundaryRegex.test(queryLower)) {
            const isNative = nativeTextLower.includes(eLower);
            score += isNative ? 5.5 + Math.min(3, eLower.length * 0.3) : 2.5;
            hints.add(en);
          }
        }
      }

      // 1c. BM25 lexical similarity over bilingual token stream
      for (const qTok of queryTokens) {
        const tf = doc.termFreq.get(qTok) ?? 0;
        if (tf === 0) continue;
        const df = this.docFreq.get(qTok) ?? 0;
        const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
        const denom = tf + k1 * (1 - b + b * (doc.docLen / this.avgDocLen));
        const termScore = idf * ((tf * (k1 + 1)) / denom);
        score += termScore;
        if (hints.size < 4 && qTok.length >= 2) hints.add(qTok);
      }

      // Slight tie-breaker bonus for higher quality / primary skills within same cluster
      if (score > 0) {
        if (s.isPrimary) score += 0.8;
        score += Math.min(0.6, s.qualityScore * 0.01);
        rawScored.push({
          skill: s,
          score: Math.round(score * 100) / 100,
          matchedHints: Array.from(hints).slice(0, 4),
          explicitNamed
        });
      }
    }

    rawScored.sort((a, b) => b.score - a.score);

    // Threshold filtering
    const MIN_MATCH_SCORE = 3.2;
    const viable = rawScored.filter((r) => r.score >= MIN_MATCH_SCORE);

    if (viable.length === 0) {
      const latencyMs = Math.round((performance.now() - start) * 100) / 100;
      return {
        query,
        status: "no_match",
        stage: "stage1_bm25",
        confidence: "none",
        matches: [],
        latencyMs,
        accounting: this.computeAccounting(baseline, routerOverhead, 0)
      };
    }

    // Cluster Folding: prevent 5 duplicate PPT skills from flooding top-K
    const folded: RouteMatch[] = [];
    const seenClusters = new Map<string, RouteMatch>();

    for (const item of viable) {
      const cluster = item.skill.cluster;
      if (!options.includeAlternates && cluster !== "general") {
        const existingInCluster = seenClusters.get(cluster);
        if (existingInCluster) {
          if (
            item.skill.id !== existingInCluster.skill.id &&
            !existingInCluster.suppressedAlternates.includes(item.skill.id)
          ) {
            existingInCluster.suppressedAlternates.push(item.skill.id);
          }
          continue;
        }
        // If user didn't explicitly name a specific alternate, prefer the cluster's elected primary
        // ONLY when scores are a near-tie (>= 92% of raw cluster winner, e.g. generic "帮我做个PPT")
        let chosen = item;
        if (!item.explicitNamed && !item.skill.isPrimary) {
          const primaryCandidate = viable.find(
            (v) => v.skill.cluster === cluster && v.skill.isPrimary && v.score >= item.score * 0.92
          );
          if (primaryCandidate) {
            chosen = primaryCandidate;
          }
        }
        const matchObj: RouteMatch = {
          skill: chosen.skill,
          score: chosen.score,
          reason: `Matched [${chosen.matchedHints.join(", ")}] in cluster "${chosen.skill.clusterLabel}"`,
          suppressedAlternates:
            chosen.skill.id !== item.skill.id ? [item.skill.id] : []
        };
        seenClusters.set(cluster, matchObj);
        folded.push(matchObj);
      } else {
        folded.push({
          skill: item.skill,
          score: item.score,
          reason: `Matched [${item.matchedHints.join(", ")}]`,
          suppressedAlternates: []
        });
      }
    }

    const topScore = folded[0].score;
    const secondScore = folded[1]?.score ?? 0;
    let confidence: RouteResult["confidence"] =
      topScore >= 10 && (secondScore === 0 || topScore / secondScore >= 1.25)
        ? "high"
        : topScore >= 5.5
          ? "medium"
          : "low";

    let stage: RouteResult["stage"] = "stage1_bm25";
    let finalMatches = folded.slice(0, topK);

    // Stage 2: Optional cheap LLM Rerank when confidence is medium/low and API key is configured
    if (
      options.enableLlmFallback !== false &&
      confidence !== "high" &&
      folded.length >= 2 &&
      process.env.SKILL_ROUTER_LLM_API_KEY
    ) {
      const reranked = await this.tryLlmRerank(trimmed, folded.slice(0, 5));
      if (reranked === "NONE") {
        const latencyMs = Math.round((performance.now() - start) * 100) / 100;
        return {
          query,
          status: "no_match",
          stage: "stage2_llm_rerank",
          confidence: "none",
          matches: [],
          latencyMs,
          accounting: this.computeAccounting(baseline, routerOverhead, 0)
        };
      } else if (reranked) {
        const picked = folded.find((f) => f.skill.id === reranked);
        if (picked) {
          stage = "stage2_llm_rerank";
          confidence = "high";
          picked.reason += " + Verified by Stage-2 LLM reranker";
          finalMatches = [picked, ...folded.filter((f) => f.skill.id !== picked.skill.id)].slice(0, topK);
        }
      }
    }

    const injectedTokens = finalMatches.reduce((sum, m) => sum + m.skill.bodyTokens, 0);
    const latencyMs = Math.round((performance.now() - start) * 100) / 100;

    return {
      query,
      status: "matched",
      stage,
      confidence,
      matches: finalMatches,
      latencyMs,
      accounting: this.computeAccounting(baseline, routerOverhead, injectedTokens)
    };
  }

  /**
   * Calls any OpenAI-compatible chat completions endpoint (e.g. Gemini Flash-Lite, DeepSeek, Qwen-Turbo)
   * with a ~200-token micro-prompt to disambiguate top-5 candidates.
   */
  private async tryLlmRerank(query: string, candidates: RouteMatch[]): Promise<string | null> {
    const apiKey = process.env.SKILL_ROUTER_LLM_API_KEY;
    if (!apiKey) return null;

    const baseUrl = (process.env.SKILL_ROUTER_LLM_BASE_URL ?? "https://api.openai.com/v1").replace(/\/+$/, "");
    const model = process.env.SKILL_ROUTER_LLM_MODEL ?? "gpt-4o-mini";

    const menu = candidates
      .map((c) => `- ${c.skill.id}: ${c.skill.description.slice(0, 140)}`)
      .join("\n");

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3500);
      const res = await fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`
        },
        body: JSON.stringify({
          model,
          temperature: 0,
          max_tokens: 30,
          messages: [
            {
              role: "system",
              content:
                "Pick the single best skill ID for the user request from the list, or reply NONE if none apply. Output ONLY the exact skill ID or NONE."
            },
            {
              role: "user",
              content: `Request: ${query}\n\nCandidates:\n${menu}`
            }
          ]
        }),
        signal: controller.signal
      });
      clearTimeout(timer);
      if (!res.ok) return null;
      const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
      const text = data.choices?.[0]?.message?.content?.trim() ?? "";
      if (text.toUpperCase() === "NONE") return "NONE";
      const exact = candidates.find((c) => text.includes(c.skill.id));
      return exact ? exact.skill.id : null;
    } catch {
      return null;
    }
  }

  /**
   * Computes honest token savings:
   * Baseline per turn = full catalog of all skills (`baselineCatalogTokens`) + reading matched skill (`injectedTokens`)
   *                     (plus in un-routed setups, models often read 2+ duplicate skills when un-clustered).
   * With Router:
   * - On chitchat / general coding / Q&A (no skill matched): pays ONLY `routerOverheadTokens` (0 for Hook, 380 for MCP),
   *   saving `baselineCatalogTokens - routerOverheadTokens` of catalog bloat.
   * - On matched skill: in Both setups the target SKILL.md body (`injectedTokens`) must be read to execute the skill,
   *   so the net per-turn catalog saving is `baselineCatalogTokens - routerOverheadTokens`!
   */
  private computeAccounting(
    baselineCatalogTokens: number,
    routerOverheadTokens: number,
    injectedTokens: number
  ) {
    const netSavedTokens = Math.max(0, baselineCatalogTokens - routerOverheadTokens);
    const savingRatio =
      baselineCatalogTokens > 0
        ? Math.round((netSavedTokens / baselineCatalogTokens) * 1000) / 10
        : 0;
    return {
      baselineCatalogTokens,
      routerOverheadTokens,
      injectedTokens,
      netSavedTokens,
      savingRatio
    };
  }
}
