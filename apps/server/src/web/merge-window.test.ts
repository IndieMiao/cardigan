import { afterEach, beforeEach, expect, test } from "vitest";
import { call, type WebHarness, webHarness } from "../../test-support/web.js";
import { project_id, seedWebProject } from "../../test-support/web-data.js";

// C-875: closing a card that never had a merge window failed with
// "Provided value cannot be bound to SQLite parameter 5".
let h: WebHarness, cookie: string;
const path = `/api/projects/${project_id}/cards/C-2/merge-window`;
const post = (open: boolean, key: string) =>
  call(h.port, path, {
    cookie,
    method: "POST",
    body: JSON.stringify({ open, reason: "人在卡片详情设置" }),
    headers: {
      origin: h.server.url,
      "content-type": "application/json",
      "idempotency-key": key,
    },
  });
const windowEvents = () =>
  h.store.uow
    .read((tx) => tx.events.listAfter(project_id, "C-2", 0))
    .filter((e) => e.type === "merge_window_changed")
    .map((e) => (e.payload as { open: boolean }).open);

beforeEach(async () => {
  h = await webHarness({ password: "merge-window-test-password" });
  seedWebProject(h.store, h.dataDir);
  cookie = await h.login("merge-window-test-password");
});
afterEach(async () => h?.close());

test("the human closes a card without a window, then opens and closes one", async () => {
  for (let i = 0; i < 2; i++) {
    const none = await post(false, "close-none");
    expect(none.status, none.body).toBe(200);
    expect(JSON.parse(none.body)).toBeNull();
  }
  expect(windowEvents()).toEqual([]);
  const opened = await post(true, "open");
  expect(opened.status, opened.body).toBe(200);
  expect(JSON.parse(opened.body)).toMatchObject({ card_id: "C-2", open: true });
  const closed = await post(false, "close");
  expect(closed.status, closed.body).toBe(200);
  expect(JSON.parse(closed.body)).toMatchObject({ open: false });
  const again = await post(false, "close-again");
  expect(again.status, again.body).toBe(200);
  expect(JSON.parse(again.body)).toMatchObject({ open: false });
  expect(windowEvents()).toEqual([true, false]);
});
