# ⚡ Skill Router

[![CI](https://github.com/cxk1692/skill-router/actions/workflows/ci.yml/badge.svg)](https://github.com/cxk1692/skill-router/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

> A local skill vault and bilingual intent router for AI coding agents and any MCP-compatible host.
> Moves idle `SKILL.md` folders out of the host's auto-scan path, then injects
> only the one skill a prompt actually needs — ranked by a bilingual (English + 中文) BM25 index, entirely on your machine.

- **Universal MCP / Agent Skill protocol** — works with Claude Code, Cursor, Codex, Antigravity and any MCP client; a zero-token `UserPromptSubmit` hook is included for Claude Code.
- **Bilingual BM25 routing** — English skill descriptions still match colloquial Chinese prompts; median routing latency is under 1 ms on 109 skills.
- **Local-only, zero telemetry egress** — no API key required; optional OpenAI-compatible LLM rerank only fires when you opt in.
- **MIT licensed**, TypeScript, Node ≥ 18.18, zero runtime dependencies beyond the MCP SDK and zod.

---

## The problem this solves

If you use Claude Code (or Antigravity / Cursor / Codex) and have installed a lot of
skills, you may have noticed your token bill is high even on turns where you asked
nothing complicated.

That is because most agent hosts print **every installed skill's name and description
into the system prompt on every single turn**. Progressive disclosure means the *body*
is not loaded — but the catalog line always is.

Measured on a real machine with 109 installed skills:

```
Catalog lines alone        : 13,395 tokens ... every turn
Full SKILL.md bodies       : 340,602 tokens ... loaded on demand
```

At ~13k tokens of pure overhead per turn, a 30-turn session spends roughly
**400,000 tokens** before you have asked anything useful. And when you have five
different PPT skills installed, the model gets five near-identical descriptions and
often reads two or three of them.

Skill Router takes a different approach: **uninstall nothing, but move the files out
of the directory the host scans**, and put a two-tool MCP server in their place.

---

## What it actually does

Three separate jobs. You can use any of them alone.

### 1. Vault — get the catalog out of the prompt

```bash
skill-router scan                 # read-only audit: how much are you burning?
skill-router absorb ~/.claude/skills   # move skills into ~/.skill-router
skill-router restore              # put every skill back exactly where it was
```

`absorb` records the original path and a SHA-256 of every `SKILL.md` in
`manifest.json`. `restore` copies the folder back, **verifies the checksum**, and only
then deletes the vault copy. If anything fails to verify, the vault copy is kept.

### 2. Route — one skill instead of a hundred

```bash
skill-router route "帮我把这张扫描件发票转成 Excel"
# ★ yescan-ocr-qoder [score=54.24] (OCR文字识别与扫描件转换)
```

Bilingual BM25 over a synthetic document that weights `id`, `name`, trigger phrases,
cluster label, description and headings. English prompts match English skills; Chinese
colloquial prompts match them too, because every skill gets Chinese alias phrases at
import time.

Median routing latency on 109 skills: **under 1 ms**. It is a local string match, not a
model call.

### 3. Cluster — stop five PPT skills from fighting

Skills about the same topic are grouped into a cluster. The most complete one (has
`scripts/`, has `references/`, sane length, clean name) is elected **Primary** and the
rest are folded away in results. You can override with `skill-router pin <id>`.

```bash
skill-router pin general-ppt    # "this is my PPT skill, use it"
```

---

## Two ways to plug it in

| | MCP server | Hook |
|---|---|---|
| Command | `skill-router mcp` | `skill-router hook` |
| Works with | Claude Code, Cursor, Codex, Antigravity, any MCP client | Claude Code `UserPromptSubmit` only |
| Fixed cost | ~380 tokens of tool schema | **0 tokens** |
| Extra tool call | yes, one | no |
| Chitchat cost | 380 tokens | 0 tokens, silent exit |

### MCP mode

```json
{
  "mcpServers": {
    "skill-router": {
      "command": "npx",
      "args": ["-y", "skill-router-mcp", "mcp"]
    }
  }
}
```

### Hook mode (Claude Code)

```json
{
  "hooks": {
    "UserPromptSubmit": [
      { "hooks": [{ "type": "command", "command": "npx -y skill-router-mcp hook" }] }
    ]
  }
}
```

---

## Who should use this

**This tool is worth your time if all three are true:**

- ✅ Your agent host loads skill descriptions into the prompt **every turn**
  (Claude Code is the main one; Codex and Antigravity behave similarly)
- ✅ You have installed **roughly 30 or more** skills
- ✅ You write prompts in Chinese and your skills are described in English,
  or you have several overlapping skills in one category

**Do not bother if any of these apply:**

- ❌ **You use DeepSeek Harness (DSH).** DSH publishes its skill catalog once per
  session and re-sends it only when the list changes
  (`packages/skill/tool-skill`, digest comparison). There is no per-turn tax to remove,
  so this tool would add ~380 tokens of MCP schema and save nothing.
- ❌ **You use Doubao / Coze / WorkBuddy or similar.** Their "plugins" are *capabilities*
  (call an API, generate an image), stored server-side. They are not `SKILL.md` files in
  your context window. Nothing to route.
- ❌ You have fewer than ~15 skills. Below that, the catalog is smaller than this
  server's own schema.
- ❌ You need skills to run in a sandbox or on a remote machine. This tool assumes a
  local filesystem and moves real directories.

### Honest accounting

This tool saves **catalog** tokens, not total tokens.

| | Without router | With router (MCP) |
|---|---|---|
| Idle turn (chat, general coding) | full catalog (e.g. 13,395) | 380 |
| Turn that uses a skill | full catalog + that skill's body | 380 + that skill's body |

Once a skill matches, its body still has to be read — average ~3,200 tokens, and the
largest in the test set was 14,356. The saving comes from the turns where **no** skill
is needed, and from not loading two or three duplicate skills on the turns where one is.

A previous version of this README claimed a flat 98.7% saving. That number only
described the catalog line, and the code now reports it as such.

---

## Commands

```
scan [dirs...]        Read-only audit. Changes nothing.
import [dirs...]      Copy skills into the vault. Originals untouched.
absorb [dirs...]      Move skills into the vault. --dry-run to preview.
restore [--id <id>]   Put skills back at their original paths and clean the vault.
route "<query>"       Try a prompt and see what would match.
list [--cluster <id>] List indexed skills and elected primaries.
pin <skill-id>        Force a skill to win its cluster.
stats [--markdown]    Cumulative savings report.
mcp                   Start the MCP server.
hook                  Run the UserPromptSubmit hook.
```

Host skill directories detected automatically when no path is given:
`~/.claude/skills`, `~/.gemini/config/plugins/migrated-settings/skills`,
`~/.gemini/antigravity/builtin/skills`, `~/.codex/skills`, `~/.cursor/skills`.

Symbolic links and Windows junctions are followed, so skills shared between hosts are
indexed once and restored to the link path, not the target.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `SKILL_ROUTER_HOME` | `~/.skill-router` | Vault location |
| `SKILL_ROUTER_LLM_API_KEY` | *(unset)* | Enables optional ambiguity rerank |
| `SKILL_ROUTER_LLM_BASE_URL` | `https://api.openai.com/v1` | Any OpenAI-compatible endpoint |
| `SKILL_ROUTER_LLM_MODEL` | `gpt-4o-mini` | e.g. `deepseek-chat`, `gemini-2.5-flash-lite` |

No key is needed. The reranker only fires when local confidence is medium/low *and*
the top two candidates are close.

## How routing scores a match

| Signal | Weight |
|---|---|
| Exact skill id in the prompt | +18 |
| Exact skill name in the prompt | +16 |
| Distinctive brand token (`remotion`, `pptx`) | +15 |
| Native trigger phrase found in the skill's own description | +6.5 … +10.5 |
| Cluster alias phrase (shared across the cluster) | +2.8 |
| BM25 over the bilingual token stream | variable |

Native phrases outscore borrowed cluster aliases by design: when two skills in the same
cluster share aliases, the one whose own description actually contains the phrase wins.

Stage 0 short-circuits greetings at zero cost. Below a score of 3.2 the answer is
"no skill needed" rather than a bad guess.

## Development

```bash
npm install
npm run build
npm test        # 6 tests, no network, no fixtures on disk
```

Tests use `os.tmpdir()` and skip the symlink case on platforms that disallow it.

## Known limitations

- Discovery skips dot-directories (`.system`, `.git`) and `node_modules`, so a skill
  hidden inside one of those will not be found.
- Cluster assignment is regex-based over ~19 built-in categories. A skill that fits none
  of them lands in `general` and is never folded, which is correct but means it will
  never be deduplicated either.
- `absorb` is a filesystem move. Run `--dry-run` first, and keep `manifest.json` —
  it is the only record of where things came from.
- Confidence labels (`high` / `medium` / `low`) are heuristic thresholds, not calibrated
  probabilities. Treat `high` as "one clear winner", not "correct".

## License

MIT
