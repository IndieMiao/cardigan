import { parseLaunchConfig, resolveProfile } from "@cardigan/roles";
import { expect, test, vi } from "vitest";
import { probeUpstreamModel } from "./launch-model-probe.js";

// C-821: the recovery probe of a model service outage, against a mocked endpoint only.
const key = "fixture-outage-credential-7q";
const body = "No available accounts: fixture-response-body-secret";
const target = (
  api = "anthropic-messages",
  extra: Record<string, unknown> = {},
) =>
  resolveProfile(
    parseLaunchConfig({
      providers: {
        relay: {
          api,
          base_url: "https://relay.example.invalid",
          secret_env: {
            [api === "anthropic-messages" ? "ANTHROPIC_AUTH_TOKEN" : "API_KEY"]:
              "K",
          },
          ...extra,
        },
      },
      profiles: {
        high: {
          harness: api === "anthropic-messages" ? "claude-code" : "pi",
          provider: "relay",
          model: "claude-opus",
        },
      },
    }),
    "high",
  );

test("sends one minimal model request with the profile's own credential", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({ content: [{ type: "text", text: "H" }] }),
    );
  expect(
    await probeUpstreamModel(target(), { K: key }, undefined, { fetch }),
  ).toEqual({ ok: true });
  expect(fetch).toHaveBeenCalledOnce();
  const [url, init] = fetch.mock.calls[0] as [string, RequestInit];
  expect(url).toBe("https://relay.example.invalid/v1/messages");
  expect(init).toMatchObject({ method: "POST", redirect: "error" });
  expect(JSON.parse(String(init.body))).toEqual({
    model: "claude-opus",
    messages: [{ role: "user", content: "Hi" }],
    max_tokens: 1,
  });
  expect((init.headers as Record<string, string>).authorization).toBe(
    `Bearer ${key}`,
  );
});

test.each([
  [
    "503 No available accounts",
    () => new Response(body, { status: 503 }),
    { ok: false, failure: "http_status", status: 503 },
  ],
  [
    "429",
    () => new Response(body, { status: 429 }),
    { ok: false, failure: "http_status", status: 429 },
  ],
  [
    "an error object",
    () => Response.json({ content: [], error: { message: body } }),
    { ok: false, failure: "invalid_response" },
  ],
  [
    "a body that is not JSON",
    () => new Response(body, { status: 200 }),
    { ok: false, failure: "invalid_response" },
  ],
])("reports %s as a status or class only", async (_name, reply, expected) => {
  const fetch = vi.fn().mockResolvedValueOnce(reply());
  const result = await probeUpstreamModel(target(), { K: key }, undefined, {
    fetch,
  });
  expect(result).toEqual(expected);
  // Neither the credential nor any part of the response leaves the probe.
  expect(JSON.stringify(result)).not.toContain(key);
  expect(JSON.stringify(result)).not.toContain("fixture-response-body-secret");
});

test("network failures and timeouts are classified without their messages", async () => {
  const failing = vi
    .fn()
    .mockRejectedValueOnce(new TypeError(`fetch failed for ${key}`));
  expect(
    await probeUpstreamModel(target(), { K: key }, undefined, {
      fetch: failing,
    }),
  ).toEqual({ ok: false, failure: "connection_error" });
  const slow = vi
    .fn()
    .mockRejectedValueOnce(
      Object.assign(new Error(key), { name: "TimeoutError" }),
    );
  expect(
    await probeUpstreamModel(target(), { K: key }, undefined, { fetch: slow }),
  ).toEqual({ ok: false, failure: "timeout" });
});

test("without an explicit endpoint, model or credential nothing is sent", async () => {
  const fetch = vi.fn();
  expect(await probeUpstreamModel(target(), {}, undefined, { fetch })).toEqual({
    ok: false,
    failure: "not_configured",
  });
  expect(
    await probeUpstreamModel(
      target("anthropic-messages", {
        base_url: "http://relay.example.invalid",
      }),
      { K: key },
      undefined,
      { fetch },
    ),
  ).toEqual({ ok: false, failure: "not_configured" });
  expect(fetch).not.toHaveBeenCalled();
});

test("OpenAI-compatible endpoints use their own minimal request", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ choices: [{ index: 0 }] }));
  expect(
    await probeUpstreamModel(
      target("openai-completions"),
      { K: key },
      undefined,
      {
        fetch,
      },
    ),
  ).toEqual({ ok: true });
  expect(fetch.mock.calls[0]?.[0]).toBe(
    "https://relay.example.invalid/v1/chat/completions",
  );
});

/**
 * C-1014 field case (GS66 launch.yaml, 12-14): claude-bp-of names its relay
 * only in `env` and its token in `secret_env`, with the model alias mapped
 * by `ANTHROPIC_DEFAULT_OPUS_MODEL`; sensenjoy is a Codex route written in
 * the profile's `config`. Both probed `not_configured` and never recovered.
 */
const gs66 = parseLaunchConfig({
  providers: {
    "claude-bp-of": {
      harness: "claude-code",
      env: {
        ANTHROPIC_BASE_URL: "https://bp.example.invalid/api",
        ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus-5-5[1m]",
        ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-5-5",
      },
      secret_env: { ANTHROPIC_AUTH_TOKEN: "BP_OF_TOKEN" },
    },
    sensenjoy: {
      harness: "codex",
      secret_env: { SENSENJOY_API_KEY: "SENSENJOY_KEY" },
    },
  },
  profiles: {
    "claude-bp-of-opus": {
      harness: "claude-code",
      provider: "claude-bp-of",
      model: "opus",
    },
    "claude-bp-of-opus-1m": {
      harness: "claude-code",
      provider: "claude-bp-of",
      model: "opus[1m]",
    },
    "claude-bp-of-haiku": {
      harness: "claude-code",
      provider: "claude-bp-of",
      model: "haiku",
    },
    "codex-sensenjoy": {
      harness: "codex",
      provider: "sensenjoy",
      model: "gpt-6-astra",
      config: {
        model_provider: "sensenjoy",
        "model_providers.sensenjoy.name": "Sensenjoy",
        "model_providers.sensenjoy.base_url":
          "https://sensenjoy.example.invalid/v1",
        "model_providers.sensenjoy.wire_api": "responses",
        "model_providers.sensenjoy.env_key": "SENSENJOY_API_KEY",
        model_reasoning_effort: "xhigh",
      },
    },
    "codex-chat": {
      harness: "codex",
      provider: "sensenjoy",
      model: "gpt-6-astra",
      config: {
        model_provider: '"sensenjoy"',
        "model_providers.sensenjoy.base_url":
          "https://sensenjoy.example.invalid/v1",
        "model_providers.sensenjoy.wire_api": "chat",
        "model_providers.sensenjoy.env_key": "SENSENJOY_API_KEY",
      },
    },
    "codex-login": {
      harness: "codex",
      provider: "sensenjoy",
      model: "gpt-6-astra",
      config: {
        model_provider: "sensenjoy",
        "model_providers.sensenjoy.base_url":
          "https://sensenjoy.example.invalid/v1",
        "model_providers.sensenjoy.requires_openai_auth": true,
      },
    },
    "codex-host-env": {
      harness: "codex",
      provider: "sensenjoy",
      model: "gpt-6-astra",
      config: {
        model_provider: "sensenjoy",
        "model_providers.sensenjoy.base_url":
          "https://sensenjoy.example.invalid/v1",
        "model_providers.sensenjoy.env_key": "HOST_ONLY_KEY",
      },
    },
    "codex-external": { harness: "codex", model: "gpt-6-astra" },
    "claude-login": { harness: "claude-code", model: "opus" },
  },
});
const secrets = { BP_OF_TOKEN: key, SENSENJOY_KEY: `${key}-codex` };

test("C-1014: claude-bp-of is probed at its env endpoint with the mapped model and its token", async () => {
  for (const profile of ["claude-bp-of-opus", "claude-bp-of-opus-1m"]) {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ content: [{ type: "text" }] }));
    expect(
      await probeUpstreamModel(
        resolveProfile(gs66, profile),
        secrets,
        undefined,
        { fetch },
      ),
    ).toEqual({ ok: true });
    const [url, init] = fetch.mock.calls[0] as [string, RequestInit];
    // Claude Code sends to ANTHROPIC_BASE_URL + /v1/messages.
    expect(url).toBe("https://bp.example.invalid/api/v1/messages");
    expect(JSON.parse(String(init.body))).toEqual({
      model: "claude-opus-5-5",
      messages: [{ role: "user", content: "Hi" }],
      max_tokens: 1,
    });
    const headers = init.headers as Record<string, string>;
    expect(headers.authorization).toBe(`Bearer ${key}`);
    expect(headers["anthropic-version"]).toBe("2023-06-01");
    expect(headers["x-api-key"]).toBeUndefined();
  }
  // A failing relay is a status, never not_configured, and never its body.
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response(body, { status: 503 }));
  const failed = await probeUpstreamModel(
    resolveProfile(gs66, "claude-bp-of-opus"),
    secrets,
    undefined,
    { fetch },
  );
  expect(failed).toEqual({ ok: false, failure: "http_status", status: 503 });
  expect(JSON.stringify(failed)).not.toMatch(/fixture-response|fixture-outage/);
});

test("C-1014: the codex sensenjoy route is probed from model_provider, wire_api and env_key", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ output: [{ type: "message" }] }))
    .mockResolvedValueOnce(Response.json({ choices: [{ index: 0 }] }));
  expect(
    await probeUpstreamModel(
      resolveProfile(gs66, "codex-sensenjoy"),
      secrets,
      undefined,
      { fetch },
    ),
  ).toEqual({ ok: true });
  const [url, init] = fetch.mock.calls[0] as [string, RequestInit];
  expect(url).toBe("https://sensenjoy.example.invalid/v1/responses");
  expect(JSON.parse(String(init.body))).toEqual({
    model: "gpt-6-astra",
    input: "Hi",
    max_output_tokens: 16,
  });
  expect((init.headers as Record<string, string>).authorization).toBe(
    `Bearer ${key}-codex`,
  );
  expect(
    await probeUpstreamModel(
      resolveProfile(gs66, "codex-chat"),
      secrets,
      undefined,
      { fetch },
    ),
  ).toEqual({ ok: true });
  expect(fetch.mock.calls[1]?.[0]).toBe(
    "https://sensenjoy.example.invalid/v1/chat/completions",
  );
});

test.each([
  ["an alias without a mapping", "claude-bp-of-haiku"],
  ["Claude Code's own login", "claude-login"],
  ["Codex login", "codex-login"],
  ["a key outside secrets.env", "codex-host-env"],
  ["an external Codex profile", "codex-external"],
])(
  "C-1014: %s stays not_configured and sends nothing",
  async (_name, profile) => {
    const fetch = vi.fn();
    expect(
      await probeUpstreamModel(
        resolveProfile(gs66, profile),
        secrets,
        undefined,
        { fetch },
      ),
    ).toEqual({ ok: false, failure: "not_configured" });
    expect(fetch).not.toHaveBeenCalled();
  },
);

test("C-1014: a derived endpoint with a credential still requires HTTPS", async () => {
  const config = parseLaunchConfig({
    providers: {
      plain: {
        harness: "claude-code",
        env: { ANTHROPIC_BASE_URL: "http://plain.example.invalid" },
        secret_env: { ANTHROPIC_AUTH_TOKEN: "BP_OF_TOKEN" },
      },
    },
    profiles: {
      p: { harness: "claude-code", provider: "plain", model: "claude-x" },
    },
  });
  const fetch = vi.fn();
  expect(
    await probeUpstreamModel(resolveProfile(config, "p"), secrets, undefined, {
      fetch,
    }),
  ).toEqual({ ok: false, failure: "not_configured" });
  expect(fetch).not.toHaveBeenCalled();
});
