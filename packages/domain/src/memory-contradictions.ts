/**
 * C-884: layered memory M4, rules that contradict each other (plan §8 M4).
 * Pure text rules (§20.2). A rule's summary is cut into clauses and each
 * clause read as one claim:
 *
 * - a requirement: `<subject> 必须|不要|禁止… <object>` (also `must`,
 *   `never`, `do not`…), with its polarity;
 * - a setting: `<subject>：<value>`, `<subject> = <value>`,
 *   `<subject>为|采用|统一为… <value>`.
 *
 * Two claims contradict when one requires what the other forbids (same
 * object, same subject or one without a subject), or they set the same
 * subject to different values. Only a hint: wording that does not follow
 * these shapes is not compared, and a hit is worded “可能矛盾” for PM Office
 * to check.
 */

export type MemoryClaimPolarity = "must" | "must_not";

export interface MemoryRuleClaim {
  /** Normalized subject; may be empty for a requirement (`必须描边`). */
  readonly subject: string;
  /** Normalized object of a requirement. */
  readonly object?: string;
  readonly polarity?: MemoryClaimPolarity;
  /** Normalized value, for a setting. */
  readonly value?: string;
  /** The clause as written, for the hint. */
  readonly text: string;
}

// Longer markers first, so `不需要` is not read as `需要`.
const MUST_NOT = [
  "不应该",
  "不允许",
  "不可以",
  "不需要",
  "不要",
  "不得",
  "不能",
  "不准",
  "不许",
  "不可",
  "不应",
  "不用",
  "不必",
  "不再",
  "禁止",
  "严禁",
  "切勿",
  "避免",
  "无需",
  "勿",
];
const MUST = [
  "一定要",
  "必须",
  "务必",
  "一律",
  "总是",
  "始终",
  "只能",
  "只用",
  "应该",
  "应当",
  "需要",
];
const MUST_NOT_EN =
  /\b(?:must not|mustn't|never|do not|don't|should not|shouldn't|avoid)\b/iu;
const MUST_EN = /\b(?:must|always|should)\b/iu;
const SETTING = /^(.{1,30}?)\s*(?:[:：=]|统一为|统一用|采用|为)\s*(.+)$/u;
const CLAUSES = /[。；;！!？?，,\n]+/u;
const NOISE = /[\s"'`“”‘’「」『』（）()【】[\]《》<>、。.,，!！?？;；:：]/gu;

const norm = (text: string) => text.replace(NOISE, "").toLowerCase();

interface Marker {
  readonly at: number;
  readonly length: number;
  readonly polarity: MemoryClaimPolarity;
}

function firstMarker(clause: string): Marker | null {
  const found: Marker[] = [
    ...MUST_NOT.map((m) => ({
      at: clause.indexOf(m),
      length: m.length,
      polarity: "must_not" as const,
    })),
    ...MUST.map((m) => ({
      at: clause.indexOf(m),
      length: m.length,
      polarity: "must" as const,
    })),
  ];
  const no = MUST_NOT_EN.exec(clause);
  if (no)
    found.push({ at: no.index, length: no[0].length, polarity: "must_not" });
  const yes = MUST_EN.exec(clause);
  if (yes)
    found.push({ at: yes.index, length: yes[0].length, polarity: "must" });
  return (
    found
      .filter((m) => m.at >= 0)
      .sort((a, b) => a.at - b.at || b.length - a.length)[0] ?? null
  );
}

/** The claims of one rule summary, in order; clauses of no known shape are skipped. */
export function memoryRuleClaims(summary: string): MemoryRuleClaim[] {
  const out: MemoryRuleClaim[] = [];
  for (const raw of summary.split(CLAUSES)) {
    const text = raw.trim();
    if (!text) continue;
    const marker = firstMarker(text);
    if (marker) {
      const subject = norm(text.slice(0, marker.at));
      const object = norm(text.slice(marker.at + marker.length));
      if (object)
        out.push({ subject, object, polarity: marker.polarity, text });
      continue;
    }
    const setting = SETTING.exec(text);
    const subject = norm(setting?.[1] ?? "");
    const value = norm(setting?.[2] ?? "");
    if (subject.length >= 2 && value) out.push({ subject, value, text });
  }
  return out;
}

/** The first pair of claims that contradict each other; null when none do. */
export function contradictingClaims(
  left: readonly MemoryRuleClaim[],
  right: readonly MemoryRuleClaim[],
): readonly [MemoryRuleClaim, MemoryRuleClaim] | null {
  for (const a of left)
    for (const b of right) {
      // A requirement without a subject (`不要描边`) covers every subject.
      if (
        a.polarity &&
        b.polarity &&
        a.polarity !== b.polarity &&
        a.object === b.object &&
        (a.subject === b.subject || !a.subject || !b.subject)
      )
        return [a, b];
      if (
        a.value !== undefined &&
        b.value !== undefined &&
        a.subject === b.subject &&
        a.value !== b.value
      )
        return [a, b];
    }
  return null;
}
