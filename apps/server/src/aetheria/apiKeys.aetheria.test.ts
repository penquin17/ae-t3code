// @effect-diagnostics nodeBuiltinImport:off globalDate:off
import { assert, it } from "@effect/vitest";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  apiKeyExhaustions,
  appendApiKeyUsage,
  blockingApiKeyExhaustion,
  apiKeyModelAccess,
  apiKeyModelUses,
  apiKeyTierEvidence,
  newestOfFamilies,
  classifyGoogleError,
  clearApiKeyExhaustion,
  openApiKeys,
  readApiKeyUsage,
  recordApiKeyExhaustion,
  usageKey,
} from "./apiKeys.ts";

const withRoot = (run: (root: string) => void) => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "aetheria-api-keys-"));
  try {
    run(root);
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
};
const SECRET = "AIzaSyExampleSecretValue0123456789";
const listedAt = "2026-11-14T10:00:00.000Z";

it("keeps the registry across reopen, activates the first key, and never switches on remove", () =>
  withRoot((root) => {
    const first = openApiKeys(root).add("google", {
      label: "Work",
      keyType: "ai-studio",
      secret: SECRET,
      group: { id: "project-1", type: "project" },
      models: [{ id: "gemini-2.5-flash", label: "Gemini 2.5 Flash", listedAt }],
      modelsCheckedAt: listedAt,
    });
    const store = openApiKeys(root);
    const second = store.add("google", {
      label: "Home",
      keyType: "ai-studio",
      secret: `${SECRET}2`,
    });
    assert.equal(store.snapshot().providers.google?.active, first.id);
    assert.deepEqual(store.get("google", first.id).models, [
      { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash", listedAt },
    ]);
    assert.deepEqual(store.get("google", first.id).group, { id: "project-1", type: "project" });

    store.select("google", second.id);
    store.remove("google", second.id);
    const afterRemove = store.snapshot().providers.google;
    assert.isNull(afterRemove?.active);
    assert.deepEqual(
      afterRemove?.keys.map((key) => key.id),
      [first.id],
    );
    assert.isFalse(NodeFS.existsSync(NodePath.join(root, "api-keys", "google", second.id)));

    store.remove("google", first.id);
    assert.isUndefined(store.snapshot().providers.google);
  }));

it("writes the key as a Pi login file with mode 0600 and keeps no secret in the registry", () =>
  withRoot((root) => {
    const store = openApiKeys(root);
    const key = store.add("google", { label: "Work", keyType: "ai-studio", secret: SECRET });
    const file = NodePath.join(root, "api-keys", "google", key.id, "auth.json");
    assert.deepEqual(JSON.parse(NodeFS.readFileSync(file, "utf8")), {
      google: { type: "api_key", key: SECRET },
    });
    assert.equal(NodeFS.statSync(file).mode & 0o777, 0o600);
    assert.equal(NodeFS.statSync(NodePath.join(root, "api-keys.json")).mode & 0o777, 0o600);
    assert.notInclude(NodeFS.readFileSync(NodePath.join(root, "api-keys.json"), "utf8"), SECRET);
    assert.equal(store.readSecret("google", key.id), SECRET);
  }));

it("rotate replaces the secret and keeps the id, label and models", () =>
  withRoot((root) => {
    const store = openApiKeys(root);
    const key = store.add("google", {
      label: "Work",
      keyType: "ai-studio",
      secret: SECRET,
      models: [{ id: "gemini-2.5-pro", listedAt }],
    });
    store.rotate("google", key.id, `${SECRET}-new`);
    assert.equal(store.readSecret("google", key.id), `${SECRET}-new`);
    const kept = store.get("google", key.id);
    assert.equal(kept.id, key.id);
    assert.equal(kept.label, "Work");
    assert.deepEqual(kept.models, [{ id: "gemini-2.5-pro", listedAt }]);
  }));

it("keeps a model's test result across a model refresh and records a refresh failure without dropping models", () =>
  withRoot((root) => {
    const store = openApiKeys(root);
    const key = store.add("google", {
      label: "Work",
      keyType: "ai-studio",
      secret: SECRET,
      models: [{ id: "gemini-2.5-pro", listedAt }],
    });
    store.recordTest("google", key.id, "gemini-2.5-pro", { ok: true });
    store.setModels("google", key.id, { error: "offline" });
    const failed = store.get("google", key.id);
    assert.equal(failed.modelsError, "offline");
    assert.equal(failed.models.length, 1);
    store.setModels("google", key.id, { models: [{ id: "gemini-2.5-pro", listedAt }] });
    const refreshed = store.get("google", key.id);
    assert.isUndefined(refreshed.modelsError);
    assert.isTrue(refreshed.models[0]?.tested?.ok);
  }));

it("totals harness usage by key and by key and model, skipping a line that does not parse", () =>
  withRoot((root) => {
    const entry = {
      at: listedAt,
      provider: "google",
      keyId: "k1",
      input: 10,
      output: 5,
      cacheRead: 2,
      cacheWrite: 1,
    };
    appendApiKeyUsage(root, { ...entry, model: "a", cost: 0.5 });
    appendApiKeyUsage(root, { ...entry, model: "a", cost: 0.25 });
    appendApiKeyUsage(root, { ...entry, model: "b" });
    NodeFS.appendFileSync(NodePath.join(root, "api-key-usage.jsonl"), "not json\n");
    const { byKey, byModel } = readApiKeyUsage(root);
    assert.deepEqual(byKey.get(usageKey("google", "k1")), {
      requests: 3,
      inputTokens: 30,
      outputTokens: 15,
      cacheReadTokens: 6,
      cacheWriteTokens: 3,
      estimatedCost: 0.75,
    });
    assert.equal(byModel.get(usageKey("google", "k1", "a"))?.requests, 2);
    assert.isUndefined(byModel.get(usageKey("google", "k1", "b"))?.estimatedCost);
    assert.isUndefined(byModel.get(usageKey("google", "k1", "c")));
  }));

it("expires a limit at its retry time, scopes a model limit to its model, and clears on request", () =>
  withRoot((root) => {
    const base = {
      provider: "google",
      keyId: "k1",
      observedAt: listedAt,
      reason: "quota",
    } as const;
    const t0 = Date.parse(listedAt);
    recordApiKeyExhaustion(
      root,
      { ...base, scope: "model", model: "a", until: new Date(t0 + 60_000).toISOString() },
      t0,
    );
    recordApiKeyExhaustion(root, { ...base, scope: "project" }, t0);
    assert.equal(apiKeyExhaustions(root, "google", "k1", t0).length, 2);
    assert.equal(apiKeyExhaustions(root, "google", "k1", t0 + 61_000).length, 1);
    assert.equal(
      blockingApiKeyExhaustion(root, "google", "k1", "z", t0 + 61_000)?.scope,
      "project",
    );

    clearApiKeyExhaustion(root, "google", "k1", "a");
    assert.deepEqual(
      apiKeyExhaustions(root, "google", "k1", t0).map((entry) => entry.scope),
      ["project"],
    );
    clearApiKeyExhaustion(root, "google", "k1");
    assert.deepEqual(apiKeyExhaustions(root, "google", "k1", t0), []);
  }));

it("classifies a Gemini 429 QuotaFailure as an exhaustion and anything else as a reason only", () => {
  const body = JSON.stringify({
    error: {
      code: 429,
      message: "You exceeded your current quota, please check your plan and billing details.",
      status: "RESOURCE_EXHAUSTED",
      details: [
        {
          "@type": "type.googleapis.com/google.rpc.QuotaFailure",
          violations: [
            {
              quotaMetric: "generativelanguage.googleapis.com/generate_content_free_tier_requests",
              quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier",
              quotaDimensions: { location: "global", model: "gemini-2.5-pro" },
              quotaValue: "0",
            },
          ],
        },
        { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "34s" },
      ],
    },
  });
  const at = Date.parse(listedAt);
  const quota = classifyGoogleError(429, body, at);
  assert.deepEqual(quota.exhausted, {
    scope: "model",
    model: "gemini-2.5-pro",
    quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier",
    reason: "You exceeded your current quota, please check your plan and billing details.",
    until: new Date(at + 34_000).toISOString(),
    limits: [
      {
        quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier",
        metric: "generativelanguage.googleapis.com/generate_content_free_tier_requests",
        unit: "requests",
        window: "day",
      },
    ],
  });

  // As Pi surfaced a live 429 (2026-11-27): Google's body is a string inside an outer error.
  const nested = classifyGoogleError(
    429,
    JSON.stringify({
      error: {
        message: JSON.stringify(JSON.parse(body), null, 2),
        code: 429,
        status: "Too Many Requests",
      },
    }),
    at,
  );
  assert.deepEqual(nested.exhausted, quota.exhausted);

  const badKey = classifyGoogleError(
    400,
    JSON.stringify({
      error: { code: 400, message: "API key not valid. Please pass a valid API key." },
    }),
    at,
  );
  assert.equal(badKey.reason, "API key not valid. Please pass a valid API key.");
  assert.isUndefined(badKey.exhausted);
  assert.isUndefined(classifyGoogleError(500, "<html>oops</html>", at).exhausted);
  assert.equal(classifyGoogleError(500, "<html>oops</html>", at).reason, "HTTP 500");
});

// The shape of the live Argon 429 on a free-tier key (2026-11-27), trimmed to two of its four violations.
const quotaBody = (allowance: number, model: string) => {
  const metric = "generativelanguage.googleapis.com/generate_content_free_tier_requests";
  const daily =
    "Generate content requests per day limit exceeded on Free Tier. See https://aistudio.google.com/docs/rate-limits.";
  const perMinute =
    "Generate content requests per minute limit exceeded on Free Tier. See https://aistudio.google.com/docs/rate-limits.";
  return JSON.stringify({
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
  });
};

it("an allowance of 0 means not in the tier and never expires; one above 0 is a limit with a reset", () => {
  const at = Date.parse(listedAt);
  const argon = classifyGoogleError(429, quotaBody(0, "gemini-4-argon"), at).exhausted!;
  assert.isTrue(argon.notInTier);
  assert.isUndefined(argon.until);
  assert.deepEqual(
    argon.limits?.map((limit) => [limit.allowance, limit.unit, limit.window]),
    [
      [0, "requests", "day"],
      [0, "requests", "minute"],
    ],
  );

  const flash = classifyGoogleError(429, quotaBody(250, "gemini-2.5-flash"), at).exhausted!;
  assert.isUndefined(flash.notInTier);
  assert.equal(flash.until, new Date(at + 81_626_000).toISOString());
  assert.equal(flash.limits?.[0]?.allowance, 250);

  const recorded = (entry: typeof argon) => ({
    ...entry,
    provider: "google",
    keyId: "k",
    observedAt: listedAt,
  });
  assert.deepEqual(apiKeyTierEvidence([recorded(argon)]), {
    id: "free",
    quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier",
    observedAt: listedAt,
  });
  assert.equal(
    apiKeyModelAccess({ model: "gemini-4-argon", exhaustions: [recorded(argon)] }),
    "not-in-tier",
  );
  assert.equal(
    apiKeyModelAccess({ model: "gemini-2.5-flash", exhaustions: [recorded(flash)] }),
    "limited",
  );
  assert.equal(
    apiKeyModelAccess({
      model: "gemini-2.5-flash",
      exhaustions: [recorded(argon)],
      testedOk: true,
    }),
    "available",
  );
  assert.equal(
    apiKeyModelAccess({ model: "gemini-2.5-pro", exhaustions: [], usedRequests: 0 }),
    "listed",
  );
});

// The Pi-usable models Google listed for a free-tier AI Studio key (2026-11-28).
const LIVE_IDS = [
  "gemini-2.5-flash",
  "gemini-2.5-pro",
  "gemma-4-26b-a4b-it",
  "gemma-4-31b-it",
  "gemini-flash-latest",
  "gemini-flash-lite-latest",
  "gemini-2.5-flash-lite",
  "gemini-3-flash-preview",
  "gemini-3.1-pro-preview",
  "gemini-3.1-pro-preview-customtools",
  "gemini-3.1-flash-lite-preview",
  "gemini-3.1-flash-lite",
  "gemini-3.5-flash",
  "gemini-3.5-flash-lite",
  "gemini-3.6-flash",
  "gemini-3.7-flash",
  "gemini-3.8-flash",
  "gemini-2.5-computer-use-preview-10-2025",
  "deep-research-preview-04-2026",
];

it("offers the newest model of each family; aliases belong to none", () => {
  const newest = newestOfFamilies(LIVE_IDS);
  assert.equal(newest.get("gemini-3.6-flash"), "gemini-3.8-flash");
  assert.equal(newest.get("gemini-3-flash-preview"), "gemini-3.8-flash");
  // A release beats the preview of the same version; these match the -latest aliases as served live.
  assert.equal(newest.get("gemini-3.1-flash-lite"), "gemini-3.5-flash-lite");
  assert.equal(newest.get("gemini-2.5-pro"), "gemini-3.1-pro-preview");
  assert.equal(newest.get("gemma-4-31b-it"), "gemma-4-31b-it");
  assert.equal(
    newest.get("gemini-2.5-computer-use-preview-10-2025"),
    "gemini-2.5-computer-use-preview-10-2025",
  );
  // An alias stands for the newest of the family it names, as Google served them live (2026-11-28).
  assert.equal(newest.get("gemini-flash-latest"), "gemini-3.8-flash");
  assert.equal(newest.get("gemini-flash-lite-latest"), "gemini-3.5-flash-lite");
  assert.deepEqual([...new Set(newest.values())].sort(), [
    "deep-research-preview-04-2026",
    "gemini-2.5-computer-use-preview-10-2025",
    "gemini-3.1-pro-preview",
    "gemini-3.1-pro-preview-customtools",
    "gemini-3.5-flash-lite",
    "gemini-3.8-flash",
    "gemma-4-26b-a4b-it",
    "gemma-4-31b-it",
  ]);
});

it("a family's newest is usable only once it answered; older versions and failures are not", () => {
  const at = (minute: number) => `2026-11-28T10:${String(minute).padStart(2, "0")}:00.000Z`;
  const model = (id: string, extra: object = {}) => ({ id, listedAt: at(0), ...extra });
  const key = {
    id: "k",
    label: "Key",
    keyType: "ai-studio",
    createdAt: at(0),
    models: [
      model("gemini-3.6-flash", { tested: { at: at(1), ok: true } }),
      model("gemini-3.8-flash", { tested: { at: at(1), ok: true } }),
      model("gemini-3.5-flash-lite", {
        tested: { at: at(1), ok: true },
        checkError: { at: at(2), reason: "This model is currently experiencing high demand." },
      }),
      model("gemini-3.1-pro-preview"),
      model("gemma-4-31b-it"),
      model("gemini-flash-latest"),
      model("gemini-9-unknown"),
    ],
  };
  const uses = apiKeyModelUses({
    key,
    exhaustions: [
      {
        provider: "google",
        keyId: "k",
        scope: "model",
        model: "gemini-3.1-pro-preview",
        notInTier: true,
        reason: "r",
        observedAt: at(3),
      },
    ],
    candidates: new Set(
      key.models.map((entry) => entry.id).filter((id) => id !== "gemini-9-unknown"),
    ),
    tierLabel: "Free tier",
  });
  assert.deepEqual(uses.get("gemini-3.8-flash"), { usable: true });
  assert.deepEqual(uses.get("gemini-3.6-flash"), {
    usable: false,
    reason: "Older than gemini-3.8-flash.",
    olderThan: "gemini-3.8-flash",
  });
  assert.deepEqual(uses.get("gemini-3.5-flash-lite"), {
    usable: false,
    reason: "This model is currently experiencing high demand.",
  });
  assert.deepEqual(uses.get("gemini-3.1-pro-preview"), {
    usable: false,
    reason: "Not in Free tier.",
  });
  assert.deepEqual(uses.get("gemma-4-31b-it"), { usable: false, reason: "Not checked yet." });
  assert.deepEqual(uses.get("gemini-flash-latest"), {
    usable: false,
    reason: "An alias for gemini-3.8-flash.",
    olderThan: "gemini-3.8-flash",
  });
  assert.isUndefined(uses.get("gemini-9-unknown"));
});
