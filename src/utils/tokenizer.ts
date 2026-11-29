const EN_STOPWORDS = new Set([
  "a", "an", "the", "and", "or", "but", "if", "then", "else", "when", "whenever",
  "use", "this", "skill", "that", "for", "with", "from", "into", "onto", "upon",
  "user", "users", "asks", "ask", "wants", "want", "need", "needs", "should",
  "can", "will", "would", "could", "also", "any", "all", "such", "as", "like",
  "to", "of", "in", "on", "at", "by", "is", "are", "was", "were", "be", "been",
  "being", "have", "has", "had", "do", "does", "did", "it", "its", "their", "them",
  "your", "you", "about", "how", "what", "which", "who", "whom", "where", "why",
  "including", "includes", "include", "via", "using", "used", "make", "create"
]);

const ZH_STOPWORDS = new Set([
  "的", "了", "和", "与", "或", "在", "是", "我", "你", "他", "她", "它",
  "我们", "你们", "帮我", "请", "想", "要", "一个", "一下", "一些", "这个",
  "那个", "怎么", "如何", "什么", "使用", "进行", "可以", "需要", "当用户"
]);

/**
 * Lightweight English stemmer for common suffixes so "presentations" matches "presentation",
 * "creating" matches "create", etc.
 */
export function stemEnglish(word: string): string {
  if (word.length <= 3) return word;
  if (word.endsWith("ies") && word.length > 4) return word.slice(0, -3) + "y";
  if (word.endsWith("ing") && word.length > 5) return word.slice(0, -3);
  if (word.endsWith("ed") && word.length > 4) return word.slice(0, -2);
  if (word.endsWith("es") && word.length > 4 && !word.endsWith("ses")) return word.slice(0, -2);
  if (word.endsWith("s") && !word.endsWith("ss") && word.length > 3) return word.slice(0, -1);
  return word;
}

/**
 * Hybrid English + CJK tokenizer:
 * - Splits camelCase, kebab-case, snake_case, and ASCII alphanumerics (with stemming)
 * - Extracts CJK character bigrams (and meaningful 2+ char chunks) plus single CJK chars as fallback
 */
export function tokenizeBilingual(text: string): string[] {
  if (!text) return [];
  const normalized = text
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase();

  const tokens: string[] = [];

  // 1. Extract ASCII words / identifiers (e.g., pptx, pdf, h5, v2, ocr, remotion)
  const asciiMatches = normalized.match(/[a-z0-9]+/g);
  if (asciiMatches) {
    for (const raw of asciiMatches) {
      if (raw.length < 2 && !/^\d+$/.test(raw)) continue;
      if (EN_STOPWORDS.has(raw)) continue;
      tokens.push(raw);
      const stemmed = stemEnglish(raw);
      if (stemmed !== raw && !EN_STOPWORDS.has(stemmed)) {
        tokens.push(stemmed);
      }
    }
  }

  // 2. Extract contiguous CJK sequences -> emit bigrams + unigrams (excluding stop chars)
  const cjkMatches = normalized.match(/[\u4e00-\u9fff]+/g);
  if (cjkMatches) {
    for (const seq of cjkMatches) {
      let cleaned = seq;
      for (const stop of ["帮我", "请问", "我想", "我要", "当用户", "如果用户"]) {
        cleaned = cleaned.replaceAll(stop, " ");
      }
      for (const part of cleaned.split(/\s+/).filter(Boolean)) {
        if (ZH_STOPWORDS.has(part)) continue;
        if (part.length === 1) {
          if (!ZH_STOPWORDS.has(part)) tokens.push(part);
        } else {
          for (let i = 0; i < part.length - 1; i++) {
            const bg = part.slice(i, i + 2);
            if (!ZH_STOPWORDS.has(bg)) tokens.push(bg);
          }
          // Also keep 3-gram for high-specificity Chinese compounds (e.g., 起诉状, 去水印, 透视表)
          for (let i = 0; i < part.length - 2; i++) {
            tokens.push(part.slice(i, i + 3));
          }
        }
      }
    }
  }

  return tokens;
}

/**
 * Accurate mixed English/CJK token estimator:
 * - CJK characters: ~1.5 tokens per char in BPE tokenizers (or ~0.7-1.2 depending on vocab; ~1.1 avg)
 * - ASCII characters: ~0.25 tokens per char (~4 chars per token)
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjkCount = 0;
  let otherCount = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) {
      cjkCount++;
    } else {
      otherCount++;
    }
  }
  return Math.max(1, Math.ceil(cjkCount * 1.1 + otherCount * 0.26));
}
