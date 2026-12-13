import type { Actor, Event } from "./entities.js";
import type { EmployeeId, EventId, MemberId } from "./ids.js";

/** Human management of global identities does not require a project selection. */
export type GlobalActor =
  | Actor
  | { readonly kind: "human"; readonly member_id?: MemberId };
export type GlobalEvent = Omit<Event, "card_id" | "actor"> & {
  /** C-986: a human actor carries the acting member when one is known. */
  readonly actor: {
    readonly kind: "human" | "system";
    readonly member_id?: MemberId;
  };
};
export interface GlobalIdAllocator {
  nextEmployeeId(): EmployeeId;
  nextMemberId(): MemberId;
  nextEventId(): EventId;
  nextEventSequence(): number;
}
