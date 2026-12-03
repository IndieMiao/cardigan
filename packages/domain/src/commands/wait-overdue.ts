/** C-874: whether a wait registered at `since` is at least `ms` old at `now`. */
export function waitOverdue(
  now: string,
  since: string | undefined,
  ms: number,
): boolean {
  const at = since ? Date.parse(since) : Number.NaN;
  return Number.isFinite(at) && Date.parse(now) - at >= ms;
}
