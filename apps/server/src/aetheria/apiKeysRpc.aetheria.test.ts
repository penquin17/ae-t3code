// @effect-diagnostics nodeBuiltinImport:off globalDateInEffect:off anyUnknownInErrorContext:off
import { AuthProvidersManageScope, WsRpcGroup } from "@t3tools/contracts";
import { AETHERIA_WS_METHODS } from "@t3tools/aetheria-contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { RPC_REQUIRED_SCOPES, requiredScopeForRpcMethod } from "../auth/RpcAuthorization.ts";
import { apiKeyExhaustions, appendApiKeyUsage, openApiKeys } from "./apiKeys.ts";
import { makeApiKeysRpc } from "./apiKeysRpc.ts";
import { makeGoogleApiKeyAdapter } from "./googleApiKeys.ts";
import { connectionActor } from "./humanControlRpc.ts";

const SECRET = "AIzaSyExampleSecretValue0123456789";
const OTHER_SECRET = "AIzaSyAnotherSecretValue9876543210";
const NOW = Date.parse("2026-11-14T10:00:00.000Z");
const actor = () =>
  connectionActor({ sessionId: "device-keys", scopes: [AuthProvidersManageScope] });
const tempRoot = () => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "aetheria-api-keys-rpc-"));

interface Call {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: string | undefined;
}
type Reply = { readonly status: number; readonly body: unknown } | "network-error";

const json = (body: unknown, status = 200): Reply => ({ status, body });
const quotaBody = (model: string) => ({
  error: {
    code: 429,
    message: "You exceeded your current quota.",
    status: "RESOURCE_EXHAUSTED",
    details: [
      {
        "@type": "type.googleapis.com/google.rpc.QuotaFailure",
        violations: [
          {
            quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier",
            quotaDimensions: { model },
          },
        ],
      },
      { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "34s" },
    ],
  },
});
// The shape of a live free-tier 429 (see `apiKeys.aetheria.test.ts`): the allowance is only in the message text.
const freeTierBody = (allowance: number, model: string) => {
  const metric = "generativelanguage.googleapis.com/generate_content_free_tier_requests";
  const daily =
    "Generate content requests per day limit exceeded on Free Tier. See https://aistudio.google.com/docs/rate-limits.";
  const perMinute =
    "Generate content requests per minute limit exceeded on Free Tier. See https://aistudio.google.com/docs/rate-limits.";
  return {
    error: {
      code: 429,
      message: `You exceeded your current quota. \n* Quota exceeded for metric: ${metric}, limit: ${allowance}, model: ${model}, description: ${daily}\n* Quota exceeded for metric: ${metric}, limit: ${allowance}, model: ${model}, description: ${perMinute}\nPlease retry in 22h40m26s.`,
      status: "RESOURCE_EXHAUSTED",
      details: [
        {
          "@type": "type.googleapis.com/google.rpc.QuotaFailure",
          violations: [
            {
              description: daily,
              quotaMetric: metric,
              quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier",
              quotaDimensions: { location: "global", model },
            },
            {
              description: perMinute,
              quotaMetric: metric,
              quotaId: "GenerateRequestsPerMinutePerProjectPerModel-FreeTier",
              quotaDimensions: { location: "global", model },
            },
          ],
        },
        { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "81626s" },
      ],
    },
  };
};
const modelsPage = (names: readonly string[], next?: string) =>
  json({
    models: names.map((name) => ({
      name: `models/${name}`,
      displayName: name.toUpperCase(),
      supportedGenerationMethods: name.startsWith("embed") ? ["embedContent"] : ["generateContent"],
    })),
    ...(next === undefined ? {} : { nextPageToken: next }),
  });

/** A scripted Google: each call takes the next reply for its kind (`list` or `test`); the last reply repeats. */
const scriptedFetch = (script: { list: Reply[]; test: Reply[] }) => {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({
      url,
      method: init?.method ?? "GET",
      headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>)),
      body: typeof init?.body === "string" ? init.body : undefined,
    });
    const queue = url.includes(":generateContent") ? script.test : script.list;
    const reply = queue.length > 1 ? queue.shift()! : queue[0]!;
    if (reply === "network-error") throw new Error(`connect failed for ${SECRET}`);
    return new Response(JSON.stringify(reply.body), { status: reply.status });
  }) as typeof fetch;
  return { calls, fetchImpl };
};

const withRpc = (
  script: { list: Reply[]; test: Reply[]; known?: readonly string[] },
  run: (context: {
    root: string;
    calls: Call[];
    rpc: ReturnType<typeof makeApiKeysRpc>;
  }) => Effect.Effect<void, unknown>,
) =>
  Effect.gen(function* () {
    const root = tempRoot();
    try {
      const { calls, fetchImpl } = scriptedFetch(script);
      const rpc = makeApiKeysRpc({
        stateRoot: root,
        now: () => NOW,
        adapters: [makeGoogleApiKeyAdapter({ fetch: fetchImpl, now: () => NOW })],
        // None by default, so the check that add and rotate start tests nothing unless a test names models.
        knownModels: () => script.known ?? [],
      });
      // Adding or rotating a key starts a background check; let it end before its folder goes.
      yield* run({ root, calls, rpc }).pipe(Effect.ensuring(rpc.awaitAccessChecks()));
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

const add = (
  rpc: ReturnType<typeof makeApiKeysRpc>,
  label: string,
  secret = SECRET,
  group?: string,
) =>
  Effect.gen(function* () {
    const result = yield* rpc.change(yield* actor(), {
      action: "add",
      provider: "google",
      keyType: "ai-studio",
      label,
      secret,
      ...(group === undefined ? {} : { group: { id: group, type: "project" } }),
    });
    return result.keyId!;
  });
const read = (rpc: ReturnType<typeof makeApiKeysRpc>) =>
  Effect.gen(function* () {
    return yield* rpc.read(yield* actor(), {});
  });

it.effect("lists a key's generateContent models across pages with the key in a header only", () =>
  Effect.gen(function* () {
    const { calls, fetchImpl } = scriptedFetch({
      list: [
        modelsPage(["gemini-2.5-flash", "embed-001"], "page two"),
        modelsPage(["gemini-2.5-pro"]),
      ],
      test: [json({})],
    });
    const adapter = makeGoogleApiKeyAdapter({ fetch: fetchImpl });
    const listed = yield* Effect.promise(() => adapter.listModels(SECRET, "ai-studio"));
    assert.deepEqual(listed, {
      ok: true,
      models: [
        { id: "gemini-2.5-flash", label: "GEMINI-2.5-FLASH" },
        { id: "gemini-2.5-pro", label: "GEMINI-2.5-PRO" },
      ],
    });
    assert.equal(calls.length, 2);
    assert.include(
      calls[0]!.url,
      "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000",
    );
    assert.include(calls[1]!.url, "pageToken=page%20two");
    for (const call of calls) {
      assert.equal(call.headers["x-goog-api-key"], SECRET);
      assert.notInclude(call.url, SECRET);
    }
  }),
);

it.effect(
  "separates a refused key from a Google outage, and a failed call never echoes the key",
  () =>
    Effect.gen(function* () {
      for (const [reply, rejected] of [
        [json({ error: { message: "API key not valid." } }, 400), true],
        [json({ error: { message: "denied" } }, 403), true],
        [json({ error: { message: "unavailable" } }, 503), false],
        ["network-error" as const, false],
      ] as const) {
        const { fetchImpl } = scriptedFetch({ list: [reply], test: [json({})] });
        const listed = yield* Effect.promise(() =>
          makeGoogleApiKeyAdapter({ fetch: fetchImpl }).listModels(SECRET, "ai-studio"),
        );
        assert.isFalse(listed.ok);
        if (!listed.ok) {
          assert.equal(listed.rejected, rejected);
          assert.notInclude(listed.reason, SECRET);
        }
      }

      // Live, 2026-11-28: slow models ran past the test's wait; say so rather than "could not be reached".
      const slow = (async () => {
        throw new DOMException("The operation timed out.", "TimeoutError");
      }) as unknown as typeof fetch;
      const timedOut = yield* Effect.promise(() =>
        makeGoogleApiKeyAdapter({ fetch: slow }).testModel(SECRET, "ai-studio", "gemini-3.6-flash"),
      );
      assert.isFalse(timedOut.ok);
      if (!timedOut.ok) assert.equal(timedOut.reason, "Google did not answer within 30 seconds.");
    }),
);

it("offers the Google AI Studio key type and a usage link", () => {
  const adapter = makeGoogleApiKeyAdapter();
  assert.deepEqual(adapter.keyTypes, [{ id: "ai-studio", label: "AI Studio" }]);
  assert.equal(adapter.usageLink, "https://aistudio.google.com/rate-limit");
});

it("registers the three API-key methods behind providers:manage", () => {
  for (const method of [
    AETHERIA_WS_METHODS.apiKeysRead,
    AETHERIA_WS_METHODS.apiKeysChange,
    AETHERIA_WS_METHODS.apiKeysChanges,
  ]) {
    assert.isTrue(WsRpcGroup.requests.has(method));
    assert.equal(
      RPC_REQUIRED_SCOPES[method as keyof typeof RPC_REQUIRED_SCOPES],
      AuthProvidersManageScope,
    );
    assert.equal(requiredScopeForRpcMethod(method), AuthProvidersManageScope);
  }
});

it.effect("refuses an actor without the scope, and every call when no state root is set", () =>
  Effect.gen(function* () {
    const unscoped = yield* connectionActor({ sessionId: "device-none", scopes: [] });
    const { calls, fetchImpl } = scriptedFetch({
      list: [modelsPage(["gemini-2.5-flash"])],
      test: [json({})],
    });
    const root = tempRoot();
    try {
      const rpc = makeApiKeysRpc({
        stateRoot: root,
        adapters: [makeGoogleApiKeyAdapter({ fetch: fetchImpl })],
      });
      const errors = [
        (yield* rpc.read(unscoped, {}).pipe(Effect.flip)).code,
        (yield* rpc
          .change(unscoped, {
            action: "add",
            provider: "google",
            keyType: "ai-studio",
            label: "Work",
            secret: SECRET,
          })
          .pipe(Effect.flip)).code,
        (yield* Stream.runHead(rpc.changes(unscoped, {})).pipe(Effect.flip)).code,
      ];
      assert.deepEqual(errors, [
        "API_KEYS_NOT_AUTHORIZED",
        "API_KEYS_NOT_AUTHORIZED",
        "API_KEYS_NOT_AUTHORIZED",
      ]);
      assert.equal(calls.length, 0);
      assert.deepEqual(NodeFS.readdirSync(root), []);
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }

    const unset = makeApiKeysRpc({ stateRoot: undefined });
    const scoped = yield* actor();
    assert.equal((yield* unset.read(scoped, {}).pipe(Effect.flip)).code, "API_KEYS_UNAVAILABLE");
    assert.equal(
      (yield* unset
        .change(scoped, {
          action: "select",
          provider: "google",
          id: "00000000-0000-4000-8000-000000000000",
        })
        .pipe(Effect.flip)).code,
      "API_KEYS_UNAVAILABLE",
    );
  }),
);

it.effect(
  "adds a checked key, lists its models, makes the first key active, and never puts the secret in a response",
  () =>
    withRpc(
      {
        list: [modelsPage(["gemini-2.5-flash", "gemini-2.5-pro"])],
        known: ["gemini-2.5-flash"],
        test: [json({})],
      },
      ({ root, rpc }) =>
        Effect.gen(function* () {
          const keyId = yield* add(rpc, "Work", SECRET, "project-1");
          const second = yield* add(rpc, "Home", OTHER_SECRET);
          appendApiKeyUsage(root, {
            at: "2026-11-14T09:00:00.000Z",
            provider: "google",
            keyId,
            model: "gemini-2.5-flash",
            input: 100,
            output: 20,
            cacheRead: 0,
            cacheWrite: 0,
            cost: 0.01,
          });
          const result = yield* read(rpc);
          assert.deepEqual(result.addable, [
            { id: "google", label: "Google", keyTypes: [{ id: "ai-studio", label: "AI Studio" }] },
          ]);
          const google = result.providers[0]!;
          assert.equal(google.id, "google");
          assert.equal(google.activeId, keyId);
          assert.deepEqual(
            google.keys.map((key) => key.id),
            [keyId, second],
          );
          const work = google.keys[0]!;
          assert.equal(work.type, "api_key");
          assert.equal(work.keyTypeLabel, "AI Studio");
          assert.deepEqual(work.group, { id: "project-1", type: "project" });
          assert.equal(work.usageLink, "https://aistudio.google.com/rate-limit");
          assert.deepEqual(
            work.models.map((model) => [model.id, model.inPi]),
            [
              ["gemini-2.5-flash", true],
              ["gemini-2.5-pro", false],
            ],
          );
          assert.equal(work.models[0]!.usage?.requests, 1);
          assert.isUndefined(work.models[1]!.usage);
          assert.deepEqual(work.usage, {
            requests: 1,
            inputTokens: 100,
            outputTokens: 20,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            estimatedCost: 0.01,
          });
          assert.isFalse("group" in google.keys[1]!);
          assert.isFalse("account" in google.keys[1]!);
          assert.notInclude(JSON.stringify(result), SECRET);
          assert.notInclude(JSON.stringify(result), OTHER_SECRET);
        }),
    ),
);

it.effect(
  "stores nothing when the provider refuses or cannot be reached, and rejects an unoffered provider or key type",
  () =>
    withRpc(
      {
        list: [json({ error: { message: "API key not valid." } }, 400), "network-error"],
        test: [json({})],
      },
      ({ root, rpc }) =>
        Effect.gen(function* () {
          const base = { action: "add", label: "Work", secret: SECRET } as const;
          const scoped = yield* actor();
          const rejected = yield* rpc
            .change(scoped, { ...base, provider: "google", keyType: "ai-studio" })
            .pipe(Effect.flip);
          const unreachable = yield* rpc
            .change(scoped, { ...base, provider: "google", keyType: "ai-studio" })
            .pipe(Effect.flip);
          const wrongType = yield* rpc
            .change(scoped, { ...base, provider: "google", keyType: "vertex" })
            .pipe(Effect.flip);
          const wrongProvider = yield* rpc
            .change(scoped, { ...base, provider: "mistral", keyType: "ai-studio" })
            .pipe(Effect.flip);
          assert.deepEqual(
            [rejected.code, unreachable.code, wrongType.code, wrongProvider.code],
            [
              "API_KEYS_KEY_REJECTED",
              "API_KEYS_UNAVAILABLE",
              "API_KEYS_INVALID",
              "API_KEYS_INVALID",
            ],
          );
          assert.deepEqual(NodeFS.readdirSync(root), []);
          assert.equal(
            (yield* rpc
              .change(scoped, {
                action: "select",
                provider: "google",
                id: "00000000-0000-4000-8000-000000000000",
              })
              .pipe(Effect.flip)).code,
            "API_KEYS_NOT_FOUND",
          );
        }),
    ),
);

it.effect("rotate checks the new secret first, then keeps id, label and test results", () =>
  withRpc(
    {
      list: [
        modelsPage(["gemini-2.5-flash"]),
        json({ error: { message: "API key not valid." } }, 400),
        modelsPage(["gemini-2.5-flash", "gemini-2.5-pro"]),
      ],
      test: [json({})],
    },
    ({ root, rpc }) =>
      Effect.gen(function* () {
        const scoped = yield* actor();
        const keyId = yield* add(rpc, "Work");
        yield* rpc.change(scoped, {
          action: "testModel",
          provider: "google",
          id: keyId,
          model: "gemini-2.5-flash",
        });
        const refused = yield* rpc
          .change(scoped, { action: "rotate", provider: "google", id: keyId, secret: OTHER_SECRET })
          .pipe(Effect.flip);
        assert.equal(refused.code, "API_KEYS_KEY_REJECTED");
        assert.equal(openApiKeys(root).readSecret("google", keyId), SECRET);

        yield* rpc.change(scoped, {
          action: "rotate",
          provider: "google",
          id: keyId,
          secret: OTHER_SECRET,
        });
        assert.equal(openApiKeys(root).readSecret("google", keyId), OTHER_SECRET);
        const key = (yield* read(rpc)).providers[0]!.keys[0]!;
        assert.equal(key.id, keyId);
        assert.equal(key.label, "Work");
        assert.deepEqual(
          key.models.map((model) => [model.id, model.tested?.ok]),
          [
            ["gemini-2.5-flash", true],
            ["gemini-2.5-pro", undefined],
          ],
        );
      }),
  ),
);

it.effect("a failed model refresh keeps the earlier models and shows why", () =>
  withRpc(
    {
      list: [modelsPage(["gemini-2.5-flash"]), json({ error: { message: "backend down" } }, 503)],
      test: [json({})],
    },
    ({ rpc }) =>
      Effect.gen(function* () {
        const scoped = yield* actor();
        const keyId = yield* add(rpc, "Work");
        yield* rpc.change(scoped, { action: "refreshModels", provider: "google", id: keyId });
        const key = (yield* read(rpc)).providers[0]!.keys[0]!;
        assert.deepEqual(
          key.models.map((model) => model.id),
          ["gemini-2.5-flash"],
        );
        assert.equal(key.modelsError, "backend down");
      }),
  ),
);

it.effect("tests only a listed model, records the outcome, and sends the fixed small request", () =>
  withRpc(
    {
      list: [modelsPage(["gemini-2.5-flash"])],
      test: [json({ error: { message: "Model is overloaded." } }, 503), json({ candidates: [] })],
    },
    ({ calls, rpc }) =>
      Effect.gen(function* () {
        const scoped = yield* actor();
        const keyId = yield* add(rpc, "Work");
        const unlisted = yield* rpc
          .change(scoped, { action: "testModel", provider: "google", id: keyId, model: "gemini-9" })
          .pipe(Effect.flip);
        assert.equal(unlisted.code, "API_KEYS_INVALID");
        assert.isFalse(calls.some((call) => call.url.includes(":generateContent")));

        const failed = yield* rpc.change(scoped, {
          action: "testModel",
          provider: "google",
          id: keyId,
          model: "gemini-2.5-flash",
        });
        assert.deepEqual(failed.tested, { ok: false, reason: "Model is overloaded." });
        const passed = yield* rpc.change(scoped, {
          action: "testModel",
          provider: "google",
          id: keyId,
          model: "gemini-2.5-flash",
        });
        assert.deepEqual(passed.tested, { ok: true });

        const test = calls.find((call) => call.url.includes(":generateContent"))!;
        assert.equal(test.method, "POST");
        assert.equal(
          test.url,
          "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
        );
        assert.deepEqual(JSON.parse(test.body!), {
          contents: [{ parts: [{ text: "Reply with OK." }] }],
          generationConfig: { maxOutputTokens: 8 },
        });
        assert.equal(test.headers["x-goog-api-key"], SECRET);
        const model = (yield* read(rpc)).providers[0]!.keys[0]!.models[0]!;
        assert.equal(model.tested?.ok, true);
        assert.isUndefined(model.tested?.reason);
      }),
  ),
);

it.effect(
  "records a confirmed quota on every key of the project, shows it as shared, and clearLimit forgets it",
  () =>
    withRpc(
      {
        list: [modelsPage(["gemini-2.5-pro"])],
        test: [json(quotaBody("gemini-2.5-pro"), 429)],
      },
      ({ root, rpc }) =>
        Effect.gen(function* () {
          const scoped = yield* actor();
          const a = yield* add(rpc, "A", SECRET, "project-1");
          const b = yield* add(rpc, "B", OTHER_SECRET, "project-1");
          const c = yield* add(rpc, "C", "AIzaSyThirdSecretValue5555555555");
          const outcome = yield* rpc.change(scoped, {
            action: "testModel",
            provider: "google",
            id: a,
            model: "gemini-2.5-pro",
          });
          assert.deepEqual(outcome.tested, {
            ok: false,
            reason: "You exceeded your current quota.",
          });
          assert.equal(apiKeyExhaustions(root, "google", a, NOW).length, 1);
          assert.equal(apiKeyExhaustions(root, "google", b, NOW).length, 1);
          assert.equal(apiKeyExhaustions(root, "google", c, NOW).length, 0);

          const keys = (yield* read(rpc)).providers[0]!.keys;
          assert.deepEqual(keys[1]!.limits, [
            {
              scope: "model",
              model: "gemini-2.5-pro",
              shared: true,
              notInTier: false,
              quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier",
              reason: "You exceeded your current quota.",
              observedAt: new Date(NOW).toISOString(),
              until: new Date(NOW + 34_000).toISOString(),
            },
          ]);
          assert.deepEqual(keys[2]!.limits, []);

          yield* rpc.change(scoped, {
            action: "clearLimit",
            provider: "google",
            id: a,
            model: "gemini-2.5-pro",
          });
          assert.equal(apiKeyExhaustions(root, "google", a, NOW).length, 0);
          assert.equal(apiKeyExhaustions(root, "google", b, NOW).length, 1);
        }),
    ),
);

it.effect(
  "checkAccess tests the newest Pi model of each family in turn, reports access and tier from Google's own errors, and a re-check lifts a stale limit",
  () =>
    withRpc(
      {
        list: [
          modelsPage([
            "gemini-3.6-flash",
            "gemini-3.8-flash",
            "gemini-4-argon",
            "gemini-2.5-pro",
            "gemini-9",
          ]),
        ],
        known: ["gemini-3.6-flash", "gemini-3.8-flash", "gemini-4-argon", "gemini-2.5-pro"],
        test: [
          // The check that adding the key starts: all three newest answer.
          json({ candidates: [] }),
          json({ candidates: [] }),
          json({ candidates: [] }),
          // The first explicit check: argon is not in the tier, pro is overloaded.
          json({ candidates: [] }),
          json(freeTierBody(0, "gemini-4-argon"), 429),
          json({ error: { message: "Model is overloaded." } }, 503),
          // The second: everything answers.
          json({ candidates: [] }),
        ],
      },
      ({ calls, rpc }) =>
        Effect.gen(function* () {
          const scoped = yield* actor();
          const keyId = yield* add(rpc, "Work");
          const missing = yield* rpc
            .change(scoped, {
              action: "checkAccess",
              provider: "google",
              id: "00000000-0000-4000-8000-000000000000",
            })
            .pipe(Effect.flip);
          assert.equal(missing.code, "API_KEYS_NOT_FOUND");

          // The check adding the key started passed pro: the 503 below is no confirmed limit, so it stays `available`.
          yield* rpc.awaitAccessChecks();
          const before = calls.length;
          // The check runs in the background: the reply comes at once, before any model is tested.
          const first = yield* rpc.change(scoped, {
            action: "checkAccess",
            provider: "google",
            id: keyId,
          });
          assert.deepEqual(first, {});
          yield* rpc.awaitAccessChecks();
          const { state, ...counts } = (yield* read(rpc)).providers[0]!.keys[0]!.accessCheck!;
          assert.equal(state, "done");
          assert.deepEqual(counts, {
            done: 3,
            total: 3,
            available: 1,
            notInTier: 1,
            limited: 0,
            failed: 1,
          });
          const tested = calls
            .slice(before)
            .filter((call) => call.url.includes(":generateContent"));
          assert.deepEqual(
            tested.map((call) => call.url.split("/models/")[1]),
            [
              "gemini-3.8-flash:generateContent",
              "gemini-4-argon:generateContent",
              "gemini-2.5-pro:generateContent",
            ],
          );

          let key = (yield* read(rpc)).providers[0]!.keys[0]!;
          assert.deepEqual(
            key.models.map((model) => [model.id, model.access]),
            [
              ["gemini-3.6-flash", "listed"],
              ["gemini-3.8-flash", "available"],
              ["gemini-4-argon", "not-in-tier"],
              ["gemini-2.5-pro", "available"],
              ["gemini-9", "listed"],
            ],
          );
          assert.equal(key.models[3]!.tested?.ok, true);
          // The overload is kept apart from the test result, so the panel can say why the check failed.
          assert.equal(key.models[3]!.checkError?.reason, "Model is overloaded.");
          assert.isUndefined(key.models[1]!.checkError);
          assert.equal(key.tier?.id, "free");
          assert.equal(key.tier?.label, "Free tier");
          assert.equal(key.tier?.quotaId, "GenerateRequestsPerDayPerProjectPerModel-FreeTier");
          const argon = key.models[2]!;
          assert.equal(argon.limits?.[0]?.allowance, 0);
          assert.isFalse(argon.limits!.some((limit) => "until" in limit));
          assert.isUndefined(key.models[1]!.limits);
          assert.isTrue(key.limits[0]!.notInTier);
          assert.isFalse("until" in key.limits[0]!);
          assert.equal(key.accessCheckedAt, new Date(NOW).toISOString());

          yield* rpc.change(scoped, { action: "checkAccess", provider: "google", id: keyId });
          yield* rpc.awaitAccessChecks();
          assert.equal((yield* read(rpc)).providers[0]!.keys[0]!.accessCheck?.available, 3);
          key = (yield* read(rpc)).providers[0]!.keys[0]!;
          assert.deepEqual(
            key.models.map((model) => model.access),
            ["listed", "available", "available", "available", "listed"],
          );
          assert.deepEqual(key.limits, []);
          assert.isUndefined(key.tier);
          assert.isUndefined(key.models[2]!.limits);
          // A settled re-check clears the earlier check error.
          assert.isUndefined(key.models[3]!.checkError);
        }),
    ),
);

it.effect(
  "adding a key checks only the newest model of each family in the background, and the key shows which are usable",
  () =>
    withRpc(
      {
        list: [
          modelsPage([
            "gemini-3.6-flash",
            "gemini-3.8-flash",
            "gemini-4-argon",
            "gemini-2.5-pro",
            "gemini-9",
          ]),
        ],
        known: ["gemini-3.6-flash", "gemini-3.8-flash", "gemini-4-argon", "gemini-2.5-pro"],
        test: [
          json({ candidates: [] }),
          json(freeTierBody(0, "gemini-4-argon"), 429),
          json({ candidates: [] }),
        ],
      },
      ({ calls, rpc }) =>
        Effect.gen(function* () {
          yield* add(rpc, "Work");
          // No checkAccess call: adding the key started the check.
          yield* rpc.awaitAccessChecks();
          assert.deepEqual(
            calls
              .filter((call) => call.url.includes(":generateContent"))
              .map((call) => call.url.split("/models/")[1]),
            [
              "gemini-3.8-flash:generateContent",
              "gemini-4-argon:generateContent",
              "gemini-2.5-pro:generateContent",
            ],
          );
          const key = (yield* read(rpc)).providers[0]!.keys[0]!;
          assert.equal(key.accessCheck?.state, "done");
          assert.deepEqual(
            key.models.map((model) => [
              model.id,
              model.usable,
              model.usableReason,
              model.olderThan,
            ]),
            [
              ["gemini-3.6-flash", false, "Older than GEMINI-3.8-FLASH.", "gemini-3.8-flash"],
              ["gemini-3.8-flash", true, undefined, undefined],
              ["gemini-4-argon", false, "Not in Free tier.", undefined],
              ["gemini-2.5-pro", true, undefined, undefined],
              ["gemini-9", false, "Pi cannot run this model.", undefined],
            ],
          );
        }),
    ),
);

it.effect(
  "rotating a key starts the check again, and an overloaded newest model is not usable",
  () =>
    withRpc(
      {
        list: [modelsPage(["gemini-3.8-flash"])],
        known: ["gemini-3.8-flash"],
        test: [json({ candidates: [] }), json({ error: { message: "Model is overloaded." } }, 503)],
      },
      ({ calls, rpc }) =>
        Effect.gen(function* () {
          const scoped = yield* actor();
          const keyId = yield* add(rpc, "Work");
          yield* rpc.awaitAccessChecks();
          assert.isTrue((yield* read(rpc)).providers[0]!.keys[0]!.models[0]!.usable);

          yield* rpc.change(scoped, {
            action: "rotate",
            provider: "google",
            id: keyId,
            secret: OTHER_SECRET,
          });
          yield* rpc.awaitAccessChecks();
          const tests = calls.filter((call) => call.url.includes(":generateContent"));
          assert.equal(tests.length, 2);
          assert.equal(tests[1]!.headers["x-goog-api-key"], OTHER_SECRET);
          const model = (yield* read(rpc)).providers[0]!.keys[0]!.models[0]!;
          assert.isFalse(model.usable);
          assert.equal(model.usableReason, "Model is overloaded.");
        }),
    ),
);

it.effect(
  "a used-up allowance is limited with a reset time, and testModel clears the old limit first",
  () =>
    withRpc(
      {
        list: [modelsPage(["gemini-2.5-flash"])],
        test: [json(freeTierBody(250, "gemini-2.5-flash"), 429), json({ candidates: [] })],
      },
      ({ rpc }) =>
        Effect.gen(function* () {
          const scoped = yield* actor();
          const keyId = yield* add(rpc, "Work");
          const test = {
            action: "testModel",
            provider: "google",
            id: keyId,
            model: "gemini-2.5-flash",
          } as const;
          yield* rpc.change(scoped, test);
          const limited = (yield* read(rpc)).providers[0]!.keys[0]!.models[0]!;
          assert.equal(limited.access, "limited");
          assert.equal(limited.limits?.[0]?.allowance, 250);
          assert.equal(limited.limits?.[0]?.until, new Date(NOW + 81_626_000).toISOString());

          yield* rpc.change(scoped, test);
          const key = (yield* read(rpc)).providers[0]!.keys[0]!;
          assert.equal(key.models[0]!.access, "available");
          assert.deepEqual(key.limits, []);
        }),
    ),
);

// Live, 2026-11-27: a test of the alias gemini-pro-latest was refused with a limit on gemini-3.1-pro.
it.effect(
  "a limit Google names by the resolved model is also filed under the alias that was asked for",
  () =>
    withRpc(
      {
        list: [modelsPage(["gemini-pro-latest"])],
        test: [json(freeTierBody(0, "gemini-3.1-pro"), 429)],
      },
      ({ rpc }) =>
        Effect.gen(function* () {
          const scoped = yield* actor();
          const keyId = yield* add(rpc, "Work");
          yield* rpc.change(scoped, {
            action: "testModel",
            provider: "google",
            id: keyId,
            model: "gemini-pro-latest",
          });
          const model = (yield* read(rpc)).providers[0]!.keys[0]!.models[0]!;
          assert.equal(model.access, "not-in-tier");
          assert.equal(model.limits?.[0]?.allowance, 0);
        }),
    ),
);

it.effect("a key with no recorded project shows its limit as not shared", () =>
  withRpc(
    { list: [modelsPage(["gemini-2.5-pro"])], test: [json(quotaBody("gemini-2.5-pro"), 429)] },
    ({ rpc }) =>
      Effect.gen(function* () {
        const scoped = yield* actor();
        const a = yield* add(rpc, "A");
        yield* rpc.change(scoped, {
          action: "testModel",
          provider: "google",
          id: a,
          model: "gemini-2.5-pro",
        });
        assert.isFalse((yield* read(rpc)).providers[0]!.keys[0]!.limits[0]!.shared);
      }),
  ),
);

it.effect(
  "removing the active key leaves none active, drops its limits and login file, and never switches",
  () =>
    withRpc(
      { list: [modelsPage(["gemini-2.5-pro"])], test: [json(quotaBody("gemini-2.5-pro"), 429)] },
      ({ root, rpc }) =>
        Effect.gen(function* () {
          const scoped = yield* actor();
          const a = yield* add(rpc, "A");
          const b = yield* add(rpc, "B", OTHER_SECRET);
          yield* rpc.change(scoped, {
            action: "testModel",
            provider: "google",
            id: a,
            model: "gemini-2.5-pro",
          });
          yield* rpc.change(scoped, { action: "remove", provider: "google", id: a });
          const provider = (yield* read(rpc)).providers[0]!;
          assert.isNull(provider.activeId);
          assert.deepEqual(
            provider.keys.map((key) => key.id),
            [b],
          );
          assert.deepEqual(apiKeyExhaustions(root, "google", a, NOW), []);
          assert.isFalse(NodeFS.existsSync(NodePath.join(root, "api-keys", "google", a)));

          yield* rpc.change(scoped, { action: "select", provider: "google", id: b });
          assert.equal((yield* read(rpc)).providers[0]!.activeId, b);
        }),
    ),
);

it.effect("renames, describes and clears references, and every change signals the stream", () =>
  withRpc({ list: [modelsPage(["gemini-2.5-pro"])], test: [json({})] }, ({ rpc }) =>
    Effect.gen(function* () {
      const scoped = yield* actor();
      const keyId = yield* add(rpc, "Work");
      const waiting = yield* Stream.runHead(rpc.changes(scoped, {})).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      yield* rpc.change(scoped, {
        action: "rename",
        provider: "google",
        id: keyId,
        label: "Renamed",
      });
      const event = yield* Fiber.join(waiting);
      assert.isTrue(event._tag === "Some" && event.value.version > 0);

      yield* rpc.change(scoped, {
        action: "describe",
        provider: "google",
        id: keyId,
        group: { id: "project-1" },
        account: { id: "acct", label: "Me" },
      });
      let key = (yield* read(rpc)).providers[0]!.keys[0]!;
      assert.equal(key.label, "Renamed");
      assert.deepEqual(key.group, { id: "project-1" });
      assert.deepEqual(key.account, { id: "acct", label: "Me" });

      yield* rpc.change(scoped, { action: "describe", provider: "google", id: keyId, group: null });
      key = (yield* read(rpc)).providers[0]!.keys[0]!;
      assert.isFalse("group" in key);
      assert.deepEqual(key.account, { id: "acct", label: "Me" });
    }),
  ),
);

// Live: the signal comes from a real file-system watch on what the Pi process writes.
it.live("a usage line the Pi process appends signals the change stream", () =>
  Effect.gen(function* () {
    const root = tempRoot();
    try {
      const rpc = makeApiKeysRpc({ stateRoot: root });
      const scoped = yield* actor();
      const waiting = yield* Stream.runHead(rpc.changes(scoped, {})).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      appendApiKeyUsage(root, {
        at: "2026-11-27T09:00:00.000Z",
        provider: "google",
        keyId: "00000000-0000-4000-8000-000000000000",
        model: "gemini-2.5-flash",
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
      });
      const event = yield* Fiber.join(waiting);
      assert.isTrue(event._tag === "Some");
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  }),
);
