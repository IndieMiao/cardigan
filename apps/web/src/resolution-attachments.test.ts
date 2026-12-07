import { expect, test, vi } from "vitest";
import { HttpCardiganClient } from "./api.js";

/** C-899: the client sends a supplement and files with completions and answers. */
function client() {
  const bodies: { url: string; body: unknown }[] = [];
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    bodies.push({ url, body: JSON.parse(String(init?.body ?? "null")) });
    return new Response("{}", {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
  return {
    http: new HttpCardiganClient(fetchImpl as unknown as typeof fetch),
    bodies,
  };
}

test("completeActionOption sends the supplement and files only when given", async () => {
  const { http, bodies } = client();
  await http.completeActionOption("p-1", "H-1", "restarted", "k-1");
  await http.completeActionOption("p-1", "H-1", "restarted", "k-2", {
    supplement: "  顺便清了缓存 ",
    attachments: ["attachment-1"],
  });
  await http.completeActionOption("p-1", "H-1", "restarted", "k-3", {
    supplement: "   ",
    attachments: [],
  });
  expect(bodies.map((b) => b.body)).toEqual([
    { option: "restarted" },
    {
      option: "restarted",
      supplement: "顺便清了缓存",
      attachments: ["attachment-1"],
    },
    { option: "restarted" },
  ]);
  expect(bodies[0]?.url).toBe("/api/projects/p-1/human-actions/H-1/complete");
});

test("completeAction and recordDecision send files only when given", async () => {
  const { http, bodies } = client();
  await http.completeAction("p-1", "H-1", "好了", "k-1");
  await http.completeAction("p-1", "H-1", "好了", "k-2", undefined, [
    "attachment-2",
  ]);
  await http.recordDecision("p-1", "Q-1", "go", "继续", "k-3");
  await http.recordDecision(
    "p-1",
    "Q-1",
    "go",
    "继续",
    "k-4",
    false,
    undefined,
    undefined,
    undefined,
    ["attachment-3"],
  );
  expect(bodies.map((b) => b.body)).toEqual([
    { text: "好了" },
    { text: "好了", attachments: ["attachment-2"] },
    { option: "go", raw_quote: "继续" },
    { option: "go", raw_quote: "继续", attachments: ["attachment-3"] },
  ]);
});
