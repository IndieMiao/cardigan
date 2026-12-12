// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { FullIdProvider, ProjectCodeProvider } from "../full-id.js";
import { timelineEntry } from "../testing/fixtures.js";
import { Timeline } from "./Timeline.js";
import { COPY_FEEDBACK_MS, TimelineIcon } from "./TimelineHeader.js";

let writeText: ReturnType<typeof vi.fn>;
beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText },
    configurable: true,
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const comment = (card: string, n: number) =>
  timelineEntry({
    id: `${card}#${n}`,
    card_id: card,
    event_seq: n,
    type: "comment",
    body: "看过了。",
  });
const system = (card: string, n: number) =>
  timelineEntry({
    id: `${card}#${n}`,
    card_id: card,
    event_seq: n,
    type: "system",
    event_type: "work_item_assigned",
    author: "system",
    body: "work_item_assigned",
  });

test.each([
  ["SEN", "sensen", "C-697", 76, 75, "SEN-C-697#76", "SEN-C-697#75"],
  ["CDG", "cardigan", "C-970", 3, 2, "CDG-C-970#3", "CDG-C-970#2"],
] as const)(
  "C-975 %s: a comment's and a system event's icon copy the full number with the project code",
  async (code, projectId, card, own, event, commentRef, eventRef) => {
    render(
      <ProjectCodeProvider code={code}>
        <Timeline
          projectId={projectId}
          cardId={card}
          entries={[comment(card, own), system(card, event)]}
          attachments={[]}
        />
      </ProjectCodeProvider>,
    );
    const copyComment = screen.getByRole("button", {
      name: `复制引用 ${commentRef}`,
    });
    const copyEvent = screen.getByRole("button", {
      name: `复制引用 ${eventRef}`,
    });
    // The type icon itself is the button; its look stays the icon's.
    for (const button of [copyComment, copyEvent]) {
      expect(button.classList.contains("timeline-icon")).toBe(true);
      expect(button.getAttribute("type")).toBe("button");
      expect(button.closest("[aria-hidden=true]")).toBeNull();
      expect(button.tabIndex).toBe(0);
    }
    expect(copyComment.getAttribute("data-icon")).toBe("comment");
    expect(copyEvent.getAttribute("data-icon")).toBe("system");
    fireEvent.click(copyComment);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(commentRef));
    fireEvent.click(copyEvent);
    await waitFor(() => expect(writeText).toHaveBeenLastCalledWith(eventRef));
    await waitFor(() =>
      expect(screen.getAllByRole("status").map((e) => e.textContent)).toEqual([
        "已复制",
        "已复制",
      ]),
    );
  },
);

test("C-975: hovering or focusing the icon names what it copies", async () => {
  render(
    <ProjectCodeProvider code="SEN">
      <TimelineIcon entry={comment("C-697", 76)} />
    </ProjectCodeProvider>,
  );
  const button = screen.getByRole("button", { name: "复制引用 SEN-C-697#76" });
  act(() => button.focus());
  await waitFor(() =>
    expect(screen.getByRole("tooltip").textContent).toBe(
      "复制引用 SEN-C-697#76",
    ),
  );
});

test("C-975: “已复制” is brief; no live region before the first click", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  render(
    <ProjectCodeProvider code="CDG">
      <TimelineIcon entry={comment("C-970", 3)} />
    </ProjectCodeProvider>,
  );
  expect(document.querySelector(".request-feedback")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "复制引用 CDG-C-970#3" }));
  await waitFor(() =>
    expect(screen.getByRole("status").textContent).toBe("已复制"),
  );
  act(() => {
    vi.advanceTimersByTime(COPY_FEEDBACK_MS.copied);
  });
  expect(screen.getByRole("status").textContent).toBe("");
});

test("C-975: a failed copy says so and leaves the number selectable in the hint", async () => {
  writeText.mockRejectedValueOnce(new Error("denied"));
  render(
    <ProjectCodeProvider code="SEN">
      <TimelineIcon entry={comment("C-697", 76)} />
    </ProjectCodeProvider>,
  );
  fireEvent.click(
    screen.getByRole("button", { name: "复制引用 SEN-C-697#76" }),
  );
  await waitFor(() =>
    expect(screen.getByRole("alert").textContent).toBe(
      "复制失败，请从提示中选取完整编号",
    ),
  );
});

test("C-975: without a project code the short number is copied; Needs You's code also qualifies", async () => {
  const { unmount } = render(<TimelineIcon entry={comment("C-1", 2)} />);
  expect(screen.getByRole("button", { name: "复制引用 C-1#2" })).toBeTruthy();
  unmount();
  render(
    <FullIdProvider code="SEN">
      <TimelineIcon entry={comment("C-1", 2)} />
    </FullIdProvider>,
  );
  expect(
    screen.getByRole("button", { name: "复制引用 SEN-C-1#2" }),
  ).toBeTruthy();
});
