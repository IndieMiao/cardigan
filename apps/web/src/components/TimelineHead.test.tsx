// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { URL as NodeURL } from "node:url";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { HttpCardiganClient } from "../api.js";
import {
  CurrentMemberProvider,
  useSignedInMemberId,
} from "../current-member.js";
import { cardDetail, fakeClient, timelineEntry } from "../testing/fixtures.js";
import { timelineOwnEntryClassName } from "./layout/TimelineHeadLayout.js";
import { ownComment, Timeline } from "./Timeline.js";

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
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const layoutCss = readFileSync(
  new NodeURL("./layout/TimelineHeadLayout.module.css", import.meta.url),
  "utf8",
);
const themeCss = readFileSync(
  new NodeURL("./ui/theme.css", import.meta.url),
  "utf8",
);
function Probe({
  client,
}: {
  client: Parameters<typeof useSignedInMemberId>[0];
}) {
  return <output>{useSignedInMemberId(client) ?? "none"}</output>;
}
const me = { id: "M-1", name: "周明", title: "所有者", avatar: null };
const other = { id: "M-2", name: "陈晓", title: "成员", avatar: null };

test("C-962 the time sits in the header row after the speaker, relative only; hover names the action and full time", () => {
  vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-09T12:00:00Z"));
  render(
    <Timeline
      projectId="p-1"
      cardId="C-1"
      entries={[
        timelineEntry({
          id: "C-1#2",
          author: "human",
          member: me,
          created_at: "2026-11-09T11:57:00Z",
        }),
      ]}
      attachments={[]}
    />,
  );
  const head = document.querySelector(".timeline-head") as HTMLElement;
  const when = head.querySelector(".timeline-when") as HTMLElement;
  // Speaker first; the time closes the trailing group after it.
  expect(head.children).toHaveLength(2);
  expect(head.firstElementChild?.classList).toContain("timeline-identity");
  expect(head.lastElementChild?.lastElementChild).toBe(when);
  const time = when.querySelector("time") as HTMLElement;
  expect(time.textContent).toBe("3 分钟前");
  expect(time.title).toMatch(/^评论于 2026/);
  expect(time.title).toContain("GMT");
  // The action is read out but not shown.
  expect(when.querySelector(".visually-hidden")?.textContent).toBe("评论于 ");
});

test("C-962 a retracted entry keeps its mark beside the time", () => {
  render(
    <Timeline
      projectId="p-1"
      cardId="C-1"
      entries={[timelineEntry({ retracted: true })]}
      attachments={[]}
    />,
  );
  const when = document.querySelector(".timeline-when") as HTMLElement;
  const mark = screen.getByText("已撤回");
  expect(mark.parentElement).toBe(when);
  expect(mark.classList).toContain("timeline-retracted-label");
  expect(when.querySelector("time")).toBeTruthy();
});

test("C-962 a structured record puts its result between the speaker and the time", () => {
  const detail = cardDetail({
    deliveries: [
      {
        id: "D-8",
        work_item_id: "W-1",
        kind: "code",
        status: "accepted",
        summary: "完成",
        subject: { kind: "git_head", value: "a".repeat(40) },
      } as never,
    ],
  });
  render(
    <Timeline
      projectId="p-1"
      cardId="C-1"
      entries={[
        timelineEntry({
          id: "e1",
          type: "delivery",
          delivery_id: "D-8",
          author: "assignment:A-2",
        }),
      ]}
      attachments={[]}
      detail={detail}
    />,
  );
  const head = document.querySelector(".timeline-head") as HTMLElement;
  // Speaker, then result and time as one group that wraps together.
  expect(head.children).toHaveLength(2);
  expect(head.children[0]?.classList).toContain("timeline-identity");
  const trail = head.children[1] as HTMLElement;
  expect(trail.children).toHaveLength(2);
  expect(trail.children[0]?.classList).toContain("timeline-conclusion");
  expect(trail.children[1]?.classList).toContain("timeline-when");
  expect(head.querySelector("time")?.title).toMatch(/^提交交付于 /);
});

test("C-962 only the signed-in member's own comments are marked", () => {
  const entries = [
    timelineEntry({ id: "mine", author: "human", member: me }),
    timelineEntry({ id: "theirs", author: "human", member: other }),
    timelineEntry({ id: "agent", author: "assignment:A-3" }),
    timelineEntry({
      id: "agent-member",
      author: "assignment:A-4",
      member: me,
    }),
    timelineEntry({
      id: "system",
      type: "status_change",
      author: "human",
      member: me,
    }),
  ];
  const marked = () =>
    entries
      .map((e) => e.id)
      .filter((id) =>
        document
          .getElementById(`entry-${id}`)
          ?.classList.contains(timelineOwnEntryClassName as string),
      );
  const { rerender } = render(
    <CurrentMemberProvider value="M-1">
      <Timeline
        projectId="p-1"
        cardId="C-1"
        entries={entries}
        attachments={[]}
      />
    </CurrentMemberProvider>,
  );
  expect(marked()).toEqual(["mine"]);
  // Unknown signed-in member: nothing is marked.
  rerender(
    <CurrentMemberProvider value={undefined}>
      <Timeline
        projectId="p-1"
        cardId="C-1"
        entries={entries}
        attachments={[]}
      />
    </CurrentMemberProvider>,
  );
  expect(marked()).toEqual([]);
  expect(ownComment(entries[0] as never, "M-1")).toBe(true);
  expect(ownComment(entries[0] as never, undefined)).toBe(false);
  expect(ownComment(entries[1] as never, "M-1")).toBe(false);
});

test("C-962 the signed-in member is read from /api/me; a failed or missing read marks nothing", async () => {
  const seen: string[] = [];
  const client = new HttpCardiganClient((async (path: string) => {
    seen.push(path);
    return new Response(JSON.stringify({ authenticated: true, member: me }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch);
  expect((await client.me()).member?.id).toBe("M-1");
  expect(seen).toEqual(["/api/me"]);

  const { rerender } = render(
    <Probe client={fakeClient({ me: async () => ({ member: me }) })} />,
  );
  await waitFor(() => expect(screen.getByText("M-1")).toBeTruthy());
  rerender(
    <Probe
      client={fakeClient({
        me: async () => {
          throw new Error("offline");
        },
      })}
    />,
  );
  await waitFor(() => expect(screen.getByText("none")).toBeTruthy());
  rerender(<Probe client={fakeClient()} />);
  expect(screen.getByText("none")).toBeTruthy();
});

test("C-962 layout: by the header's own width the speaker keeps one line and result+time wrap under the name; own comments use theme tokens", () => {
  // No viewport breakpoint: wrapping follows the header's width.
  expect(layoutCss).not.toContain("@media");
  expect(layoutCss).toContain("flex-wrap: wrap;");
  expect(layoutCss).toMatch(/\.actor \{\s*flex: 1 0 auto;/);
  expect(layoutCss).toMatch(/\.trail \{[^}]*flex: 0 1 auto;/);
  expect(layoutCss).toContain(
    "margin-inline-start: calc(var(--ui-avatar-compact) + var(--ui-space-2));",
  );
  expect(layoutCss).toContain("background: var(--ui-own-surface);");
  expect(layoutCss).toContain(
    "box-shadow: inset var(--ui-own-line-inset) 0 0 var(--ui-own-line);",
  );
  expect(themeCss).toContain("--ui-own-line: var(--accent);");
  expect(themeCss.replace(/\s+/g, " ")).toMatch(
    /--ui-own-surface: color-mix\( in srgb, var\(--accent\) \d+%, var\(--timeline-card\) \);/,
  );
});
