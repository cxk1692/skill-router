import crypto from "node:crypto";
import path from "node:path";

export interface ParsedSkillMarkdown {
  name: string;
  description: string;
  body: string;
  headings: string[];
}

/**
 * Parses YAML frontmatter (supports both LF and CRLF, quoted and multiline block scalars)
 * from a SKILL.md file without external YAML parser bloat.
 */
export function parseSkillMarkdown(raw: string, fallbackName: string): ParsedSkillMarkdown {
  const normalized = raw.replace(/\r\n/g, "\n");
  let frontmatter = "";
  let body = normalized;

  if (normalized.startsWith("---\n")) {
    const endIdx = normalized.indexOf("\n---\n", 4);
    if (endIdx !== -1) {
      frontmatter = normalized.slice(4, endIdx);
      body = normalized.slice(endIdx + 5).trim();
    }
  }

  let name = fallbackName;
  let description = "";

  if (frontmatter) {
    const lines = frontmatter.split("\n");
    let currentKey = "";
    let buffer: string[] = [];

    const flush = () => {
      if (!currentKey) return;
      const val = buffer
        .join(" ")
        .trim()
        .replace(/^['"]|['"]$/g, "");
      if (currentKey === "name" && val) name = val;
      if (currentKey === "description" && val) description = val;
    };

    for (const line of lines) {
      const keyMatch = line.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
      if (keyMatch && !line.startsWith(" ") && !line.startsWith("\t")) {
        flush();
        currentKey = keyMatch[1].toLowerCase();
        const inlineVal = keyMatch[2].trim();
        if (inlineVal === "|" || inlineVal === ">" || inlineVal === "|-" || inlineVal === ">-") {
          buffer = [];
        } else {
          buffer = inlineVal ? [inlineVal] : [];
        }
      } else if (currentKey && (line.startsWith("  ") || line.startsWith("\t") || line.startsWith("- "))) {
        buffer.push(line.trim());
      }
    }
    flush();
  }

  // Fallback description from first non-empty paragraph if frontmatter lacked one
  if (!description) {
    const firstPara = body
      .split("\n\n")
      .map((p) => p.replace(/^#+\s*/, "").trim())
      .find((p) => p.length > 10);
    description = firstPara ? firstPara.slice(0, 300) : name;
  }

  const headings: string[] = [];
  for (const line of body.split("\n")) {
    const m = line.match(/^#{1,3}\s+(.+)$/);
    if (m) {
      headings.push(m[1].trim());
      if (headings.length >= 15) break;
    }
  }

  return { name, description, body, headings };
}

export function sha256Text(content: string): string {
  return crypto.createHash("sha256").update(content, "utf8").digest("hex");
}

export function slugifySkillId(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff_-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "unnamed-skill";
}

/**
 * Ensures requested relative asset path stays strictly inside baseDir (prevents ../ traversal).
 */
export function resolveSafeAssetPath(baseDir: string, relPath: string): string {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, relPath);
  const rel = path.relative(resolvedBase, resolvedTarget);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Security error: path "${relPath}" escapes skill directory.`);
  }
  return resolvedTarget;
}
