/**
 * Link checks shared by Markdown bodies and plain links (C-1010: kept apart
 * from `markdown.ts` so pages that only show links do not load markdown-it).
 */

/** Only `http(s)` URLs and in-site paths (`/…`, `#…`) are allowed. */
export function isAllowedLink(url: string): boolean {
  const trimmed = url.trim();
  if (trimmed.length === 0) return false;
  const lower = trimmed.toLowerCase();
  // Control characters (including newlines and tabs) are stripped by browsers
  // before the scheme is read, so reject them outright instead of guessing.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting them is the point.
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return false;
  if (lower.startsWith("http://") || lower.startsWith("https://")) {
    return true;
  }
  // A same-site path starts with a single slash; `//host` is another origin.
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return true;
  if (trimmed.startsWith("#")) return true;
  return false;
}

/**
 * Only absolute `http(s)` URLs. Used where a same-site path makes no sense — a
 * pull-request address comes from an Agent's delivery and must not become a
 * `javascript:` or `data:` link just because React happens to block it.
 */
export function isHttpLink(url: string): boolean {
  const trimmed = url.trim();
  if (!isAllowedLink(trimmed)) return false;
  const lower = trimmed.toLowerCase();
  return lower.startsWith("http://") || lower.startsWith("https://");
}
