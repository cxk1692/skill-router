import fs from "node:fs/promises";
import path from "node:path";
import { getDefaultVaultDir, MCP_FIXED_SCHEMA_TOKENS } from "../constants.js";
import { RouteResult, TelemetryEvent, VaultCatalog } from "../types.js";

function getTelemetryPath(vaultDir: string): string {
  return path.join(vaultDir, "telemetry.jsonl");
}

export async function recordRouteTelemetry(
  result: RouteResult,
  mode: TelemetryEvent["mode"],
  vaultDir = getDefaultVaultDir()
): Promise<void> {
  try {
    await fs.mkdir(vaultDir, { recursive: true });
    const event: TelemetryEvent = {
      ts: new Date().toISOString(),
      mode,
      queryPreview: result.query.slice(0, 60),
      status: result.status,
      stage: result.stage,
      matchedIds: result.matches.map((m) => m.skill.id),
      baselineTokens: result.accounting.baselineCatalogTokens,
      actualTokens: result.accounting.routerOverheadTokens,
      savedTokens: result.accounting.netSavedTokens,
      latencyMs: result.latencyMs
    };
    await fs.appendFile(getTelemetryPath(vaultDir), JSON.stringify(event) + "\n", "utf8");
  } catch {
    // Telemetry should never break routing
  }
}

export interface TelemetrySummary {
  totalQueries: number;
  matchedQueries: number;
  bypassedQueries: number;
  totalBaselineTokens: number;
  totalRouterOverheadTokens: number;
  totalSavedTokens: number;
  avgSavingRatio: number;
  avgLatencyMs: number;
  topSkills: Array<{ id: string; hits: number }>;
}

export async function loadTelemetrySummary(vaultDir = getDefaultVaultDir()): Promise<TelemetrySummary> {
  let raw = "";
  try {
    raw = await fs.readFile(getTelemetryPath(vaultDir), "utf8");
  } catch {
    return {
      totalQueries: 0,
      matchedQueries: 0,
      bypassedQueries: 0,
      totalBaselineTokens: 0,
      totalRouterOverheadTokens: 0,
      totalSavedTokens: 0,
      avgSavingRatio: 0,
      avgLatencyMs: 0,
      topSkills: []
    };
  }

  const lines = raw.split("\n").filter(Boolean);
  let matchedQueries = 0;
  let bypassedQueries = 0;
  let totalBaselineTokens = 0;
  let totalRouterOverheadTokens = 0;
  let totalSavedTokens = 0;
  let totalLatency = 0;
  const skillHits = new Map<string, number>();

  for (const line of lines) {
    try {
      const ev = JSON.parse(line) as TelemetryEvent;
      if (ev.status === "matched") matchedQueries++;
      else bypassedQueries++;
      totalBaselineTokens += ev.baselineTokens;
      totalRouterOverheadTokens += ev.actualTokens;
      totalSavedTokens += ev.savedTokens;
      totalLatency += ev.latencyMs;
      for (const id of ev.matchedIds) {
        skillHits.set(id, (skillHits.get(id) ?? 0) + 1);
      }
    } catch {
      // skip malformed line
    }
  }

  const totalQueries = lines.length;
  const avgSavingRatio =
    totalBaselineTokens > 0
      ? Math.round((totalSavedTokens / totalBaselineTokens) * 1000) / 10
      : 0;
  const avgLatencyMs = totalQueries > 0 ? Math.round((totalLatency / totalQueries) * 100) / 100 : 0;

  const topSkills = Array.from(skillHits.entries())
    .map(([id, hits]) => ({ id, hits }))
    .sort((a, b) => b.hits - a.hits)
    .slice(0, 8);

  return {
    totalQueries,
    matchedQueries,
    bypassedQueries,
    totalBaselineTokens,
    totalRouterOverheadTokens,
    totalSavedTokens,
    avgSavingRatio,
    avgLatencyMs,
    topSkills
  };
}

export function formatStatsReport(
  summary: TelemetrySummary,
  catalog: VaultCatalog | null,
  asMarkdown = false
): string {
  const skillCount = catalog?.skills.length ?? 0;
  const perTurnBloat = catalog?.totalCatalogTokens ?? 0;
  const projected100TurnsSaved = Math.max(0, (perTurnBloat - MCP_FIXED_SCHEMA_TOKENS) * 100);

  if (asMarkdown) {
    return [
      `### ⚡ Skill Router 省流账单战报`,
      ``,
      `| 指标 | 数据 |`,
      `| :--- | :--- |`,
      `| 📦 保险库收编技能数 | **${skillCount} 个** |`,
      `| 🛑 原全量常驻底噪 (每轮固定消耗) | **${perTurnBloat.toLocaleString()} tokens/轮** |`,
      `| 🪶 路由后常驻底噪 (MCP/Hook) | **${MCP_FIXED_SCHEMA_TOKENS} / 0 tokens/轮** |`,
      `| 📊 实测累计路由请求 | **${summary.totalQueries} 次**（精准命中 ${summary.matchedQueries} 次 / 零意图拦截 ${summary.bypassedQueries} 次） |`,
      `| 💰 实测已净省目录 Token | **${summary.totalSavedTokens.toLocaleString()} tokens (${summary.avgSavingRatio}%)** |`,
      `| 🚀 平均本地路由耗时 | **${summary.avgLatencyMs} ms** |`,
      `| 📈 预估每 100 轮对话净省 | **~${projected100TurnsSaved.toLocaleString()} tokens** |`
    ].join("\n");
  }

  const lines = [
    `┌──────────────────────────────────────────────────────────────┐`,
    `│                ⚡ SKILL ROUTER TOKEN SAVINGS                 │`,
    `├──────────────────────────────────────────────────────────────┤`,
    `│  Vault Skills Indexed    : ${String(skillCount).padEnd(33)} │`,
    `│  Unrouted Catalog Bloat  : ${`${perTurnBloat.toLocaleString()} tokens / turn`.padEnd(33)} │`,
    `│  Routed Fixed Overhead   : ${`${MCP_FIXED_SCHEMA_TOKENS} tokens (MCP) / 0 (Hook)`.padEnd(33)} │`,
    `├──────────────────────────────────────────────────────────────┤`,
    `│  Total Queries Routed    : ${String(summary.totalQueries).padEnd(33)} │`,
    `│  ├─ Skill Matched        : ${String(summary.matchedQueries).padEnd(33)} │`,
    `│  └─ Noise/Chat Bypassed  : ${String(summary.bypassedQueries).padEnd(33)} │`,
    `│  Net Catalog Tokens Saved: ${`${summary.totalSavedTokens.toLocaleString()} (${summary.avgSavingRatio}%)`.padEnd(33)} │`,
    `│  Avg Routing Latency     : ${`${summary.avgLatencyMs} ms`.padEnd(33)} │`,
    `│  Est. 100-Turn Savings   : ${`~${projected100TurnsSaved.toLocaleString()} tokens`.padEnd(33)} │`,
    `└──────────────────────────────────────────────────────────────┘`
  ];

  if (summary.topSkills.length > 0) {
    lines.push(`Top Triggered Skills: ${summary.topSkills.map((s) => `${s.id}(${s.hits})`).join(", ")}`);
  }
  return lines.join("\n");
}
