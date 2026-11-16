const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

export function decodeEntities(text: string) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
    if (code[0] === "#") {
      const point = code[1]?.toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(point) && point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : whole;
    }
    return ENTITIES[code.toLowerCase()] ?? whole;
  });
}

/** HTML from an API (HN, Mastodon, Stack Exchange) to plain text. */
export function stripHtml(html: string) {
  const text = html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    // Hacker News separates paragraphs with a bare <p>, so opening tags break lines too.
    .replace(/<\/?(p|div|li|h\d|blockquote|pre)(\s[^>]*)?>|<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "");
  return decodeEntities(text)
    .replace(/[ \t\r\f\v]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

/** Keywords are stored trimmed, lower-cased, with single spaces. */
export function normalizeKeyword(keyword: string) {
  return keyword.trim().toLowerCase().replace(/\s+/g, " ");
}

function escapeRegExp(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * True when the text really contains the keyword as whole words. The search
 * APIs match loosely (prefixes, typos, stemming), so every result is re-checked
 * here. A multi-word keyword also matches its hashtag form ("#salesautomation").
 */
export function matchesKeyword(text: string, keyword: string) {
  const normalized = normalizeKeyword(keyword);
  if (!normalized) return false;
  const words = normalized.split(" ").map(escapeRegExp);
  const phrase = new RegExp(`(?<![\\p{L}\\p{N}])${words.join("[\\s\\-_]+")}(?![\\p{L}\\p{N}])`, "iu");
  if (phrase.test(text)) return true;
  if (words.length < 2) return false;
  return new RegExp(`#${words.join("")}(?![\\p{L}\\p{N}])`, "iu").test(text);
}

/** The first web link a person put in their own bio, if any. */
export function firstUrl(text: string | undefined | null) {
  const match = text?.match(/https?:\/\/[^\s<>"')\]]+/i);
  return match ? match[0].replace(/[.,;:!?]+$/, "") : undefined;
}

export function truncate(text: string, max: number) {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}
