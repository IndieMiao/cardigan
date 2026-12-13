import { lazy } from "react";

// Keep the landing board in the entry; fetch other views only when opened.
export const ActivityPage = lazy(() =>
  import("./views/ActivityPage.js").then((m) => ({ default: m.ActivityPage })),
);
export const CardDetailPage = lazy(() =>
  import("./views/CardDetailPage.js").then((m) => ({
    default: m.CardDetailPage,
  })),
);
export const DecisionHistoryPage = lazy(() =>
  import("./views/DecisionHistoryPage.js").then((m) => ({
    default: m.DecisionHistoryPage,
  })),
);
export const ExecutionPage = lazy(() =>
  import("./views/ExecutionPage.js").then((m) => ({
    default: m.ExecutionPage,
  })),
);
export const FavoritesPage = lazy(() =>
  import("./views/FavoritesPage.js").then((m) => ({
    default: m.FavoritesPage,
  })),
);
export const HelpPage = lazy(() =>
  import("./views/HelpPage.js").then((m) => ({ default: m.HelpPage })),
);
export const NeedsYouPage = lazy(() =>
  import("./views/NeedsYouPage.js").then((m) => ({ default: m.NeedsYouPage })),
);
export const ReleaseNotesPage = lazy(() =>
  import("./views/ReleaseNotesPage.js").then((m) => ({
    default: m.ReleaseNotesPage,
  })),
);
export const MemoryPage = lazy(() =>
  import("./views/MemoryPage.js").then((m) => ({ default: m.MemoryPage })),
);
export const SharedFilesPage = lazy(() =>
  import("./views/SharedFilesPage.js").then((m) => ({
    default: m.SharedFilesPage,
  })),
);
export const SettingsPage = lazy(() =>
  import("./views/SettingsPage.js").then((m) => ({ default: m.SettingsPage })),
);
export const SnapshotPage = lazy(() =>
  import("./views/SnapshotPage.js").then((m) => ({ default: m.SnapshotPage })),
);
