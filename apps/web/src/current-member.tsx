import { createContext, useContext, useEffect, useState } from "react";
import type { CardiganClient } from "./api.js";

/**
 * C-962: the member signed in to this Workbench session, so the timeline can
 * mark that person's own comments. Unknown (no highlight) while loading, when
 * the session has no member, or when the read fails; it is only a look.
 */
const CurrentMember = createContext<string | undefined>(undefined);
export const CurrentMemberProvider = CurrentMember.Provider;
export const useCurrentMemberId = () => useContext(CurrentMember);

/** Read once per signed-in shell; a new login mounts a new shell. */
export function useSignedInMemberId(client: CardiganClient) {
  const [id, setId] = useState<string | undefined>(undefined);
  useEffect(() => {
    let live = true;
    setId(undefined);
    client.me?.().then(
      (me) => {
        if (live) setId(me.member?.id ?? undefined);
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, [client]);
  return id;
}
