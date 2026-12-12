import { qualifyId } from "@cardigan/domain";
import { createContext, type ReactNode, useContext } from "react";

/**
 * C-674: pages read across projects (Needs You) show full numbers
 * (`SEN-C-34`). Project pages keep the short form: outside a provider,
 * `useFullId` returns the id unchanged.
 */
const FullIdCode = createContext<string | undefined>(undefined);

export function FullIdProvider({
  code,
  children,
}: {
  code: string | null | undefined;
  children: ReactNode;
}) {
  return (
    <FullIdCode.Provider value={code ?? undefined}>
      {children}
    </FullIdCode.Provider>
  );
}

export function useFullId(id: string): string {
  return qualifyId(useContext(FullIdCode), id);
}

/**
 * C-975: the open project's code, for numbers copied to paste elsewhere.
 * Unlike `FullIdProvider` it does not change what the page shows.
 */
const ProjectCode = createContext<string | undefined>(undefined);

export function ProjectCodeProvider({
  code,
  children,
}: {
  code: string | null | undefined;
  children: ReactNode;
}) {
  return (
    <ProjectCode.Provider value={code ?? undefined}>
      {children}
    </ProjectCode.Provider>
  );
}

/** `CDG-C-970#3` for `C-970#3`; the short id when the project has no code. */
export function useQualifiedId(id: string): string {
  const project = useContext(ProjectCode);
  const shown = useContext(FullIdCode);
  return qualifyId(project ?? shown, id);
}
