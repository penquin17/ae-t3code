import type {
  ApiKeyHarnessUsage,
  ApiKeyLimitView,
  ApiKeyModelLimit,
  ApiKeyModelView,
  ApiKeyProviderView,
  ApiKeyView,
} from "@t3tools/aetheria-contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  addKeyChange,
  ACCESS_BADGES,
  apiKeysFailureText,
  checkSummary,
  describeKeyChange,
  groupModels,
  harnessUsageLine,
  keyLimitLines,
  limitText,
  modelLimitSummary,
  modelLimitText,
  modelTestState,
  referenceLines,
  removeKeyWarning,
  tierTooltip,
  usageHref,
} from "./apiKeys.logic";

const ID = "11111111-2222-3333-4444-555555555555";

const usage = (overrides: Partial<ApiKeyHarnessUsage> = {}): ApiKeyHarnessUsage => ({
  requests: 12,
  inputTokens: 1000,
  outputTokens: 500,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  ...overrides,
});

const limit = (overrides: Partial<ApiKeyLimitView> = {}): ApiKeyLimitView => ({
  scope: "key",
  shared: false,
  notInTier: false,
  reason: "Daily quota used up",
  observedAt: "2026-11-27T10:00:00Z",
  ...overrides,
});

const key = (overrides: Partial<ApiKeyView> = {}): ApiKeyView => ({
  id: ID,
  label: "Work",
  type: "api_key",
  keyType: "ai-studio",
  keyTypeLabel: "AI Studio",
  models: [],
  limits: [],
  ...overrides,
});

const model = (overrides: Partial<ApiKeyModelView> = {}): ApiKeyModelView => ({
  id: "gemini-2.5-pro",
  inPi: true,
  access: "listed",
  listedAt: "2026-11-27T10:00:00Z",
  ...overrides,
});

const untilTime = (iso: string) => `at ${iso.slice(11, 16)}`;

describe("harnessUsageLine", () => {
  it("is absent without usage, and omits the cost when no request carried a price", () => {
    expect(harnessUsageLine(undefined)).toBeNull();
    expect(harnessUsageLine(usage())).toBe("12 req · 1.5k tokens");
  });

  it("adds the estimated cost, small amounts to four places", () => {
    expect(harnessUsageLine(usage({ estimatedCost: 1.234 }))).toBe("12 req · 1.5k tokens · ~$1.23");
    expect(harnessUsageLine(usage({ estimatedCost: 0.0042, requests: 1 }))).toBe(
      "1 req · 1.5k tokens · ~$0.0042",
    );
  });

  it("counts every token kind and compacts millions", () => {
    expect(
      harnessUsageLine(
        usage({ inputTokens: 2_000_000, outputTokens: 100_000, cacheReadTokens: 400_000 }),
      ),
    ).toBe("12 req · 2.5M tokens");
  });
});

describe("keyLimitLines", () => {
  it("folds every model outside the tier into one line and keeps a used-up limit on its own", () => {
    const notInTier = (model: string) =>
      limit({ scope: "model", model, notInTier: true, observedAt: model });
    const lines = keyLimitLines(
      key({
        tier: { id: "free", label: "Free tier", observedAt: "t" },
        limits: [
          notInTier("gemini-4-argon"),
          notInTier("gemini-pro-latest"),
          notInTier("gemini-4-argon"),
          limit({ scope: "model", model: "gemini-2.5-flash", until: "2026-11-28T08:30:00Z" }),
        ],
      }),
      untilTime,
    );
    expect(lines.map((line) => line.text)).toEqual([
      "2 models not in Free tier",
      "Limit reached: gemini-2.5-flash · until at 08:30",
    ]);
    expect(lines[0]!.details).toEqual(["gemini-4-argon", "gemini-pro-latest"]);
    expect(keyLimitLines(key({ limits: [notInTier("gemini-4-argon")] }), untilTime)[0]!.text).toBe(
      "Not in this tier: gemini-4-argon",
    );
  });
});

describe("limitText", () => {
  it("labels shared and model limits and ends with the provider's time or 'until cleared'", () => {
    expect(limitText(limit({ until: "2026-11-28T08:30:00Z" }), untilTime)).toBe(
      "Limit reached · until at 08:30",
    );
    expect(limitText(limit({ shared: true, scope: "project" }), untilTime)).toBe(
      "Shared · Limit reached · until cleared",
    );
    expect(limitText(limit({ scope: "model", model: "gemini-2.5-pro" }), untilTime)).toBe(
      "Limit reached: gemini-2.5-pro · until cleared",
    );
  });

  it("falls back to the raw time when it cannot be formatted", () => {
    expect(limitText(limit({ until: "soon" }), () => "")).toBe("Limit reached · until soon");
  });

  it("names the tier for a model it does not include, with no time", () => {
    const notInTier = limit({ notInTier: true, scope: "model", model: "gemini-2.5-pro" });
    expect(limitText(notInTier, untilTime, "Free tier")).toBe("Not in Free tier: gemini-2.5-pro");
    expect(limitText(notInTier, untilTime)).toBe("Not in this tier: gemini-2.5-pro");
  });
});

describe("models", () => {
  it("lists Pi-known models first and keeps each group's order", () => {
    const grouped = groupModels([
      model({ id: "a", inPi: false }),
      model({ id: "b" }),
      model({ id: "c", inPi: false }),
      model({ id: "d" }),
    ]);
    expect(grouped.usable.map((item) => item.id)).toEqual(["b", "d"]);
    expect(grouped.notUsable.map((item) => item.id)).toEqual(["a", "c"]);
  });

  it("runs each group by access, keeping the provider's order within an access", () => {
    const grouped = groupModels([
      model({ id: "a", access: "not-in-tier" }),
      model({ id: "b", access: "limited" }),
      model({ id: "c" }),
      model({ id: "d", access: "available" }),
      model({ id: "e", access: "listed" }),
      model({ id: "f", access: "available" }),
      model({ id: "g", inPi: false, access: "available" }),
      model({ id: "h", inPi: false, access: "not-in-tier" }),
    ]);
    expect(grouped.usable.map((item) => item.id)).toEqual(["d", "f", "c", "e", "b", "a"]);
    expect(grouped.notUsable.map((item) => item.id)).toEqual(["g", "h"]);
  });

  it("badges every access", () => {
    expect(Object.entries(ACCESS_BADGES).map(([access, badge]) => [access, badge.label])).toEqual([
      ["available", "Available"],
      ["listed", "Listed"],
      ["limited", "Limit reached"],
      ["not-in-tier", "Not in tier"],
    ]);
  });

  it("keeps Listed apart from Tested; a failed test is its own state", () => {
    expect(modelTestState(model())).toBe("untested");
    expect(modelTestState(model({ tested: { at: "t", ok: true } }))).toBe("passed");
    expect(modelTestState(model({ tested: { at: "t", ok: false, reason: "quota" } }))).toBe(
      "failed",
    );
  });
});

describe("modelLimitText", () => {
  const modelLimit = (overrides: Partial<ApiKeyModelLimit> = {}): ApiKeyModelLimit => ({
    observedAt: "2026-11-27T10:00:00Z",
    ...overrides,
  });

  it("says what the tier allows, and when a used-up allowance resets", () => {
    expect(
      modelLimitText(modelLimit({ allowance: 0, unit: "requests", window: "day" }), untilTime),
    ).toBe("0 requests/day");
    expect(
      modelLimitText(
        modelLimit({
          allowance: 250,
          unit: "requests",
          window: "day",
          until: "2026-11-28T08:30:00Z",
        }),
        untilTime,
      ),
    ).toBe("250 requests/day · resets at 08:30");
  });

  it("leaves out what Google did not give", () => {
    expect(modelLimitText(modelLimit({ unit: "input-tokens", window: "minute" }), untilTime)).toBe(
      "input tokens/minute",
    );
    expect(
      modelLimitText(modelLimit({ allowance: 1_000_000, unit: "input-tokens" }), untilTime),
    ).toBe("1M input tokens");
    expect(modelLimitText(modelLimit(), untilTime)).toBe("limit");
    expect(modelLimitText(modelLimit({ until: "soon" }), () => "")).toBe("limit · resets soon");
  });

  it("puts requests per day on the row and the rest of an excluded model's limits in the tooltip", () => {
    // The four limits Google reported for gemini-4-argon on a free-tier key, in its own order (2026-11-27).
    const argon = model({
      access: "not-in-tier",
      limits: [
        modelLimit({ allowance: 0, unit: "input-tokens", window: "day" }),
        modelLimit({ allowance: 0, unit: "input-tokens", window: "minute" }),
        modelLimit({ allowance: 0, unit: "requests", window: "minute" }),
        modelLimit({ allowance: 0, unit: "requests", window: "day" }),
      ],
    });
    const summary = modelLimitSummary(argon, [], untilTime)!;
    expect(summary.line).toBe("0 requests/day");
    expect(summary.details).toEqual([
      "0 requests/minute",
      "0 input tokens/day",
      "0 input tokens/minute",
    ]);
    expect(modelLimitSummary(model(), [], untilTime)).toBeNull();
  });
});

describe("checkSummary", () => {
  const done = (counts: {
    available: number;
    notInTier: number;
    limited: number;
    failed: number;
  }) => ({ state: "done", done: 0, total: 0, ...counts }) as const;
  it("lists the outcomes that happened and omits zero parts", () => {
    expect(checkSummary(done({ available: 3, notInTier: 41, limited: 0, failed: 1 }))).toBe(
      "3 available · 41 not in tier · 1 failed",
    );
    expect(checkSummary(done({ available: 0, notInTier: 0, limited: 2, failed: 0 }))).toBe(
      "2 limited",
    );
    expect(checkSummary(done({ available: 0, notInTier: 0, limited: 0, failed: 0 }))).toBe(
      "No models checked",
    );
  });
  it("shows progress while the check runs", () => {
    expect(
      checkSummary({
        state: "running",
        done: 4,
        total: 22,
        available: 2,
        notInTier: 2,
        limited: 0,
        failed: 0,
      }),
    ).toBe("Checking 4 of 22 · 2 available · 2 not in tier");
  });
});

describe("tierTooltip", () => {
  it("names the source, and the quota id when there is one", () => {
    const tier = { id: "free", label: "Free tier", observedAt: "t" };
    expect(tierTooltip(tier, "Google")).toBe("From Google's quota errors");
    expect(tierTooltip({ ...tier, quotaId: "GenerateRequestsPerDay-FreeTier" }, "Google")).toBe(
      "From Google's quota errors · GenerateRequestsPerDay-FreeTier",
    );
  });
});

describe("usageHref", () => {
  it("opens only https links", () => {
    expect(usageHref("https://aistudio.google.com/usage")).toBe(
      "https://aistudio.google.com/usage",
    );
    expect(usageHref("javascript:alert(1)")).toBeNull();
    expect(usageHref("http://example.com")).toBeNull();
    expect(usageHref("not a url")).toBeNull();
    expect(usageHref(undefined)).toBeNull();
  });
});

describe("referenceLines", () => {
  it("shows only the references that exist", () => {
    expect(referenceLines(key())).toEqual([]);
    expect(
      referenceLines(
        key({ group: { id: "proj-1", type: "project" }, account: { id: "a1", label: "Ann" } }),
      ),
    ).toEqual(["Project: proj-1", "Account: Ann"]);
  });
});

describe("addKeyChange", () => {
  const draft = {
    provider: "google",
    keyType: "ai-studio",
    label: " Work ",
    secret: " AIza-secret-value \n",
    projectId: "",
  };

  it("trims the label and secret and records no group for a blank project id", () => {
    expect(addKeyChange(draft)).toEqual({
      action: "add",
      provider: "google",
      keyType: "ai-studio",
      label: "Work",
      secret: "AIza-secret-value",
    });
  });

  it("records a typed project id as the project group", () => {
    expect(addKeyChange({ ...draft, projectId: " my-project " })?.group).toEqual({
      id: "my-project",
      type: "project",
    });
  });

  it("refuses what the server would refuse", () => {
    expect(addKeyChange({ ...draft, secret: "short" })).toBeNull();
    expect(addKeyChange({ ...draft, secret: "has a space inside" })).toBeNull();
    expect(addKeyChange({ ...draft, label: "  " })).toBeNull();
    expect(addKeyChange({ ...draft, keyType: "" })).toBeNull();
  });
});

describe("describeKeyChange", () => {
  const blank = { id: "", label: "" };

  it("sends nothing when no field differs", () => {
    expect(describeKeyChange("google", key(), { group: blank, account: blank })).toBeNull();
    const withGroup = key({ group: { id: "p", label: "Proj", type: "project" } });
    expect(
      describeKeyChange("google", withGroup, {
        group: { id: "p", label: "Proj" },
        account: blank,
      }),
    ).toBeNull();
  });

  it("sets a new project group, clears an emptied one, and keeps an untouched field out", () => {
    expect(
      describeKeyChange("google", key(), { group: { id: " p ", label: "" }, account: blank }),
    ).toEqual({
      action: "describe",
      provider: "google",
      id: ID,
      group: { id: "p", type: "project" },
    });
    const withBoth = key({ group: { id: "p", type: "project" }, account: { id: "a" } });
    expect(
      describeKeyChange("google", withBoth, { group: blank, account: { id: "a", label: "" } }),
    ).toEqual({
      action: "describe",
      provider: "google",
      id: ID,
      group: null,
    });
  });
});

describe("apiKeysFailureText", () => {
  it("names the provider that refused a key and never anything else from the failure", () => {
    expect(apiKeysFailureText("API_KEYS_KEY_REJECTED", "Google")).toBe(
      "Google refused this key. Check it and try again.",
    );
    expect(apiKeysFailureText("API_KEYS_KEY_REJECTED")).toBe(
      "The provider refused this key. Check it and try again.",
    );
    expect(apiKeysFailureText("something else")).toContain("Refresh");
  });
});

describe("removeKeyWarning", () => {
  it("warns only when the removed key is the provider's active one", () => {
    const other = key({ id: "99999999-2222-3333-4444-555555555555" });
    const provider: ApiKeyProviderView = {
      id: "google",
      label: "Google",
      activeId: ID,
      keys: [key(), other],
    };
    expect(removeKeyWarning(provider, key())).toBe(
      "No key will be active for Google until you choose one.",
    );
    expect(removeKeyWarning(provider, other)).toBeNull();
  });
});
