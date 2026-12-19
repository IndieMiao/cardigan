// @vitest-environment jsdom
/**
 * C-988 (ADR 0013 §8): the Workbench as a member or observer sees it. Rows
 * the person cannot act on stay visible with every control disabled and the
 * reason on hover; the administrator's view is unchanged. Hiding is only a
 * convenience — the server decides every request.
 */
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { CardDetail, NeedsDecision, NeedsPage } from "./api.js";
import { cardNextSteps } from "./components/CardNextStep.js";
import { SidebarNav } from "./components/SidebarNav.js";
import {
  OBSERVER_READ_ONLY,
  type ProjectRole,
  ProjectRoleProvider,
  projectRoleOf,
  readOnlyReason,
} from "./current-member.js";
import { inSnapshotGroup } from "./snapshot-groups.js";
import { card, cardDetail, fakeClient } from "./testing/fixtures.js";
import { NeedsYouPage } from "./views/NeedsYouPage.js";
import { SettingsPage } from "./views/SettingsPage.js";

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ADMIN_TEXT = "花钱、凭据和账号、删除真实数据、对外发布只能由管理员处理";

const decision = (o: Partial<NeedsDecision> = {}): NeedsDecision => ({
  id: "Q-1",
  question: "选择发布方式",
  context: "背景",
  why: "等待拍板",
  status: "open",
  blocking: true,
  decider: "human",
  card_id: "C-1",
  affected_cards: ["C-1"],
  options: [
    { key: "a", description: "灰度发布", impact: "先开放一半" },
    { key: "b", description: "直接发布", impact: "全部生效" },
  ],
  recommended: "a",
  waited_ms: 120_000,
  trigger: null,
  category: "general",
  assignment_id: null,
  related_cards: [{ id: "C-1", title: "发布卡" }],
  merge_confirmation: null,
  ...o,
});

test("the project role comes from /api/me; the administrator and older servers are owner", () => {
  expect(projectRoleOf(undefined, "p")).toBe("owner");
  expect(projectRoleOf({ member: null }, "p")).toBe("owner");
  expect(
    projectRoleOf({ member: null, role: "owner", projects: null }, "p"),
  ).toBe("owner");
  const me = {
    member: null,
    role: "member" as const,
    projects: [
      { id: "p", role: "member" as const },
      { id: "q", role: "observer" as const },
    ],
  };
  expect(projectRoleOf(me, "p")).toBe("member");
  expect(projectRoleOf(me, "q")).toBe("observer");
  // A project missing from the grants is never writable.
  expect(projectRoleOf(me, "r")).toBe("observer");
});

test("an item is read-only for an observer always, for a member only when administrator-only", () => {
  const general = { admin_only_reason: null };
  const special = {
    admin_only_reason: "high_risk_category",
    admin_only_text: ADMIN_TEXT,
  };
  expect(readOnlyReason("owner", general)).toBeUndefined();
  expect(readOnlyReason("owner", special)).toBeUndefined();
  expect(readOnlyReason("member", general)).toBeUndefined();
  expect(readOnlyReason("member", special)).toBe(ADMIN_TEXT);
  expect(readOnlyReason("observer", general)).toBe(OBSERVER_READ_ONLY);
  // A Needs You row says it itself.
  expect(
    readOnlyReason("owner", { actionable: false, admin_only_text: ADMIN_TEXT }),
  ).toBe(ADMIN_TEXT);
  expect(readOnlyReason("member", { actionable: true })).toBeUndefined();
});

function needs(data: NeedsPage, role: ProjectRole = "owner") {
  render(
    <ProjectRoleProvider value={role}>
      <NeedsYouPage
        projectId="p-1"
        client={fakeClient({ needsYou: async () => data })}
      />
    </ProjectRoleProvider>,
  );
}
async function row(name: string) {
  const panel = await screen.findByRole("tabpanel", { name: /^要你处理/ });
  return within(panel).findByRole("article", { name });
}
const handle = (article: HTMLElement, id: string) =>
  within(article).getByRole("button", { name: `处理 ${id}` });

test("a member's Needs You disables administrator-only rows with the reason on hover", async () => {
  needs(
    {
      viewer_role: "member",
      decisions: [
        decision({ actionable: true, admin_only_reason: null }),
        decision({
          id: "Q-2",
          category: "spending",
          actionable: false,
          admin_only_reason: "high_risk_category",
          admin_only_text: ADMIN_TEXT,
        }),
      ],
      human_actions: [],
      incidents: [],
    },
    "member",
  );
  const ordinary = await row("拍板 Q-1");
  const special = await row("拍板 Q-2");
  expect(handle(ordinary, "Q-1").matches(":disabled")).toBe(false);
  expect(ordinary.querySelector("[data-read-only]")).toBeNull();
  const button = handle(special, "Q-2");
  expect(button.matches(":disabled")).toBe(true);
  expect(button.closest("[data-needs-row-action]")?.getAttribute("title")).toBe(
    ADMIN_TEXT,
  );
  // The row still opens; its form controls stay disabled.
  fireEvent.click(
    within(special).getByRole("button", { name: "详情 拍板 Q-2" }),
  );
  await waitFor(() =>
    expect(
      within(special)
        .getAllByRole("radio")
        .every((radio) => radio.matches(":disabled")),
    ).toBe(true),
  );
});

test("an observer's Needs You shows every row with nothing actionable", async () => {
  needs(
    {
      viewer_role: "observer",
      decisions: [decision({ actionable: false, admin_only_reason: null })],
      human_actions: [],
      incidents: [],
    },
    "observer",
  );
  const article = await row("拍板 Q-1");
  expect(handle(article, "Q-1").matches(":disabled")).toBe(true);
  expect(
    handle(article, "Q-1")
      .closest("[data-needs-row-action]")
      ?.getAttribute("title"),
  ).toBe(OBSERVER_READ_ONLY);
});

test("the administrator's Needs You is unchanged", async () => {
  needs({
    decisions: [
      decision({
        category: "spending",
        admin_only_reason: "high_risk_category",
        admin_only_text: ADMIN_TEXT,
      }),
    ],
    human_actions: [],
    incidents: [],
  });
  const article = await row("拍板 Q-1");
  expect(handle(article, "Q-1").matches(":disabled")).toBe(false);
  expect(article.querySelector("[data-read-only]")).toBeNull();
});

test("the card's next step lists only what this person can act on", () => {
  const detail = (q: NeedsDecision): CardDetail =>
    cardDetail({
      card: {
        ...card,
        waiting_on: [],
        next_owners: [{ kind: "human", ref: "human" }],
      },
      decisions: [q],
    });
  const general = decision({ admin_only_reason: null });
  const special = decision({
    category: "spending",
    admin_only_reason: "high_risk_category",
    admin_only_text: ADMIN_TEXT,
  });
  const kind = (q: NeedsDecision, role: ProjectRole) =>
    cardNextSteps(detail(q), role).current.kind;
  expect(kind(general, "owner")).toBe("decision");
  expect(kind(special, "owner")).toBe("decision");
  expect(kind(general, "member")).toBe("decision");
  expect(kind(special, "member")).not.toBe("decision");
  expect(kind(general, "observer")).not.toBe("decision");
});

test("“等你处理” never means an observer, nor a member on a sensitive card", () => {
  const waiting = {
    ...card,
    next_owners: [{ kind: "human" as const, ref: "human" }],
  };
  expect(inSnapshotGroup(waiting, "human")).toBe(true);
  expect(inSnapshotGroup(waiting, "human", "member")).toBe(true);
  expect(inSnapshotGroup(waiting, "human", "observer")).toBe(false);
  expect(
    inSnapshotGroup({ ...waiting, sensitive: true }, "human", "member"),
  ).toBe(false);
  expect(
    inSnapshotGroup({ ...waiting, sensitive: true }, "human", "owner"),
  ).toBe(true);
});

test("the administrator's tools are hidden below the administrator", () => {
  const nav = (projectRole: ProjectRole) => {
    render(
      <SidebarNav
        projectId="p-1"
        projectRole={projectRole}
        activeView="cards"
        needsCount={0}
        loggingOut={false}
        onLogout={() => {}}
      />,
    );
    const names = screen
      .getAllByRole("link")
      .map((link) => link.textContent ?? "");
    cleanup();
    return names;
  };
  for (const tool of ["记忆", "共享文件"]) {
    expect(nav("owner")).toContain(tool);
    expect(nav("member")).not.toContain(tool);
    expect(nav("observer")).not.toContain(tool);
  }
  // C-990: settings opens for everyone, holding their own Feishu binding.
  for (const role of ["owner", "member", "observer"] as const)
    expect(nav(role)).toContain("设置");
  expect(nav("observer")).toContain("帮助");
});

test("below the administrator, settings holds only the Feishu binding and appearance", async () => {
  const preferences = vi.fn(async () => {
    throw new Error("not for members");
  });
  const feishuBinding = vi.fn(async () => ({
    state: "connected",
    at: 0,
    bound: false,
  }));
  render(
    <SettingsPage
      client={fakeClient({ preferences, feishuBinding })}
      projectId="p-1"
      admin={false}
    />,
  );
  const tabs = within(screen.getByRole("navigation", { name: "设置分栏" }))
    .getAllByRole("button")
    .map((b) => b.textContent);
  expect(tabs).toEqual(["飞书绑定", "外观"]);
  await screen.findByRole("button", { name: "绑定飞书" });
  expect(feishuBinding).toHaveBeenCalled();
  expect(preferences).not.toHaveBeenCalled();
});
