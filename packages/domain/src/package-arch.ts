/**
 * C-925: a work item that installs Android packages on an emulator its
 * machine hosts can only run where the emulator's architecture matches the
 * packages' native code (SEN-C-549: arm64-only packages, queued Run moved to
 * an x64 machine). The packages a work item installs are the live APKs on its
 * own card (delivery, comment and release-chain attachments alike); their
 * ABIs were recorded at upload (`Attachment.android_abis`).
 *
 * An architecture the human wrote in the requirements always wins; the
 * derived one is only added when none is written. Packages on other cards
 * are not linked automatically; they only raise a hint for PM.
 *
 * No IO here (§20.2).
 */
import { ANDROID_EMULATOR, packageMachineArchs } from "./android-package.js";
import { ANDROID_ANY } from "./capability-alternatives.js";
import type { Attachment, Card } from "./entities.js";
import type { AttachmentId, CardId } from "./ids.js";
import {
  parseCapabilityRequirement,
  type WorkItemRequirements,
} from "./machine-requirements.js";

export interface PackageArchPackage {
  readonly attachment_id: AttachmentId;
  readonly abis: readonly string[];
}

/** What the `machine_selected` audit records about a derived architecture. */
export interface PackageArch {
  readonly arch: string;
  readonly source: {
    readonly kind: "card_packages";
    readonly card_id: CardId;
    readonly packages: readonly PackageArchPackage[];
  };
}

/** Whether a Run of these requirements may install a package on the machine's own emulator. */
export function installsOnMachineEmulator(
  required: WorkItemRequirements,
): boolean {
  return (required.capabilities ?? []).some((raw) => {
    const parsed = parseCapabilityRequirement(raw);
    if (!parsed.ok) return false;
    const key = parsed.value.key;
    return (
      key === ANDROID_ANY ||
      key === ANDROID_EMULATOR ||
      key.startsWith(`${ANDROID_EMULATOR}:`)
    );
  });
}

const order = (id: string) => Number(/(\d+)$/u.exec(id)?.[1] ?? 0);

/**
 * The live APKs on a card, oldest first: ABIs recorded, not superseded by a
 * later upload, file not expired.
 */
export function cardPackages(
  attachments: readonly Attachment[],
  card_id: CardId,
): Attachment[] {
  const superseded = new Set(
    attachments.flatMap((a) => (a.supersedes ? [a.supersedes] : [])),
  );
  return attachments
    .filter(
      (a) =>
        a.card_id === card_id &&
        a.android_abis !== undefined &&
        !superseded.has(a.id) &&
        !a.streamed_artifact?.expired,
    )
    .sort((a, b) => order(a.id) - order(b.id));
}

/**
 * The one machine architecture every package with native code runs on, and
 * those packages; `undefined` when they leave a choice, contradict each other
 * or carry no native code at all.
 */
function packagesArch(packages: readonly Attachment[]) {
  let allowed: Set<string> | undefined;
  const used: PackageArchPackage[] = [];
  for (const p of packages) {
    const archs = packageMachineArchs(p.android_abis ?? []);
    if (!archs) continue;
    used.push({ attachment_id: p.id, abis: [...(p.android_abis ?? [])] });
    allowed = allowed
      ? new Set([...allowed].filter((a) => archs.has(a)))
      : new Set(archs);
  }
  const [arch] = allowed?.size === 1 ? allowed : [];
  return arch === undefined ? undefined : { arch, packages: used };
}

/**
 * The architecture to add to a selection: the packages on the work item's
 * own card need one, the Run may use the machine's emulator, and no
 * architecture is written yet.
 */
export function packageArchRequirement(
  attachments: readonly Attachment[],
  card_id: CardId,
  required: WorkItemRequirements,
): PackageArch | undefined {
  if (required.arch || !installsOnMachineEmulator(required)) return undefined;
  const found = packagesArch(cardPackages(attachments, card_id));
  return found
    ? {
        arch: found.arch,
        source: { kind: "card_packages", card_id, packages: found.packages },
      }
    : undefined;
}

export interface PackageArchHint {
  readonly arch: string;
  readonly card_id: CardId;
  readonly packages: readonly PackageArchPackage[];
  /** Where the packages were found: a dependency or related card, or the project's latest package. */
  readonly basis: "linked_card" | "latest_project_package";
}

/**
 * For PM when no package links to the work item: its own card has no
 * package, the Run may use the machine's emulator, no architecture is
 * written, and the packages of a card it depends on or relates to — else
 * the project's latest package with native code — need one architecture.
 */
export function packageArchHint(
  attachments: readonly Attachment[],
  card: Pick<Card, "id" | "related_cards" | "depends_on_cards">,
  required: WorkItemRequirements,
): PackageArchHint | undefined {
  if (required.arch || !installsOnMachineEmulator(required)) return undefined;
  if (cardPackages(attachments, card.id).length) return undefined;
  for (const other of new Set([
    ...(card.depends_on_cards ?? []),
    ...card.related_cards,
  ])) {
    if (other === card.id) continue;
    const found = packagesArch(cardPackages(attachments, other));
    if (found)
      return {
        arch: found.arch,
        card_id: other,
        packages: found.packages,
        basis: "linked_card",
      };
  }
  const superseded = new Set(
    attachments.flatMap((a) => (a.supersedes ? [a.supersedes] : [])),
  );
  const latest = attachments
    .filter(
      (a) =>
        a.android_abis !== undefined &&
        packageMachineArchs(a.android_abis) !== undefined &&
        !superseded.has(a.id) &&
        !a.streamed_artifact?.expired,
    )
    .sort((a, b) => order(b.id) - order(a.id))[0];
  const found = latest && packagesArch([latest]);
  return latest && found
    ? {
        arch: found.arch,
        card_id: latest.card_id,
        packages: found.packages,
        basis: "latest_project_package",
      }
    : undefined;
}

/** One line naming the packages and their ABIs. */
export function describePackages(packages: readonly PackageArchPackage[]) {
  return packages
    .map((p) => `${p.attachment_id}（${p.abis.join("、")}）`)
    .join("、");
}
