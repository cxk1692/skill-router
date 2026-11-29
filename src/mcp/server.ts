import fs from "node:fs/promises";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { getDefaultVaultDir } from "../constants.js";
import { HybridSkillRouter } from "../services/router.js";
import { recordRouteTelemetry } from "../services/telemetry.js";
import { loadCatalog } from "../services/vault.js";
import { resolveSafeAssetPath } from "../utils/markdown.js";

/**
 * Resolves absolute directory of a skill inside the vault (or its original path if un-copied).
 */
function resolveSkillAbsDir(vaultDir: string, skillVaultDir: string): string {
  return path.isAbsolute(skillVaultDir) ? skillVaultDir : path.join(vaultDir, skillVaultDir);
}

/**
 * Starts the ultra-thin MCP server over stdio.
 * Exposes ONLY 2 compact tools (~380 tokens of serialised schema) to replace the
 * 5,000–40,000 token per-turn skill catalog some hosts pay.
 */
export async function startMcpServer(vaultDir = getDefaultVaultDir()): Promise<void> {
  const server = new McpServer({
    name: "skill-router-mcp-server",
    version: "0.1.0"
  });

  server.registerTool(
    "skill_route",
    {
      title: "Route & Load Specialized Skill",
      description:
        "Match user request against local Skill Vault (PPT, Word, Excel, PDF, OCR, Video, Browser, Design, Legal, Dev workflows) and return the best SKILL.md instructions + script paths. Call once at task start when specialized workflow guidance may help.",
      inputSchema: {
        intent: z
          .string()
          .min(2)
          .max(500)
          .describe("User's original prompt or concise task description (Chinese or English)"),
        top_k: z
          .number()
          .int()
          .min(1)
          .max(3)
          .default(1)
          .describe("Number of top skills to load (default 1)")
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async ({ intent, top_k }) => {
      const catalog = await loadCatalog(vaultDir);
      if (!catalog || catalog.skills.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: `Skill Vault at "${vaultDir}" is empty. Run "skill-router import <skills-dir>" first, or proceed with standard tools.`
            }
          ]
        };
      }

      const router = new HybridSkillRouter(catalog);
      const result = await router.route(intent, { topK: top_k ?? 1, mode: "mcp" });
      await recordRouteTelemetry(result, "mcp", vaultDir);

      if (result.status !== "matched" || result.matches.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: `No specialized skill required (${result.status}). Proceed directly with built-in tools.`
            }
          ]
        };
      }

      const blocks: string[] = [];
      for (const m of result.matches) {
        const absDir = resolveSkillAbsDir(vaultDir, m.skill.vaultDir);
        const skillMdPath = path.join(absDir, "SKILL.md");
        let body = m.skill.description;
        try {
          body = await fs.readFile(skillMdPath, "utf8");
        } catch {
          // fallback to description if file unreadable
        }

        const assetNote =
          m.skill.assets.length > 0
            ? `\n\n### Bundled Skill Assets (Base Dir: \`${absDir}\`)\n` +
              m.skill.assets.slice(0, 25).map((a) => `- \`${a}\``).join("\n") +
              (m.skill.assets.length > 25 ? `\n- ... (${m.skill.assets.length - 25} more)` : "") +
              `\n*(Use \`skill_read_asset\` to inspect reference docs, or run scripts from Base Dir)*`
            : "";

        const altNote =
          m.suppressedAlternates.length > 0
            ? `\n> Folded duplicate skills in same cluster: ${m.suppressedAlternates.join(", ")}`
            : "";

        blocks.push(
          `## Matched Skill: ${m.skill.name} (\`${m.skill.id}\`, score=${m.score}, confidence=${result.confidence})\n` +
            `Skill Base Directory: \`${absDir}\`${altNote}\n\n` +
            `${body}${assetNote}`
        );
      }

      return {
        content: [{ type: "text", text: blocks.join("\n\n---\n\n") }]
      };
    }
  );

  server.registerTool(
    "skill_read_asset",
    {
      title: "Read Bundled Skill Reference File",
      description:
        "Read a reference/example markdown or text file bundled inside a matched skill folder.",
      inputSchema: {
        skill_id: z.string().min(1).describe("Skill ID returned by skill_route"),
        asset_path: z
          .string()
          .min(1)
          .describe("Relative path inside the skill folder, e.g. 'references/guide.md'")
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async ({ skill_id, asset_path }) => {
      const catalog = await loadCatalog(vaultDir);
      const entry = catalog?.skills.find((s) => s.id === skill_id || s.name === skill_id);
      if (!entry) {
        return {
          isError: true,
          content: [{ type: "text", text: `Skill "${skill_id}" not found in vault.` }]
        };
      }

      const absDir = resolveSkillAbsDir(vaultDir, entry.vaultDir);
      try {
        const targetFile = resolveSafeAssetPath(absDir, asset_path);
        const text = await fs.readFile(targetFile, "utf8");
        return {
          content: [{ type: "text", text }]
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Failed to read asset "${asset_path}" in skill "${skill_id}": ${msg}. Available assets: ${entry.assets.slice(0, 15).join(", ") || "none"}`
            }
          ]
        };
      }
    }
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
}
