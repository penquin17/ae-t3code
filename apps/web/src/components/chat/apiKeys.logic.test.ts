import type {
  ApiKeyHarnessUsage,
  ApiKeyLimitView,
  ApiKeyModelView,
  ApiKeyProviderView,
  ApiKeyView,
} from "@t3tools/aetheria-contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  addKeyChange,
  apiKeysFailureText,
  checkSummary,
  describeKeyChange,
  harnessUsageLine,
  hiddenSummary,
  keyLimitLines,
  limitText,
  modelGroups,
  offeredModelsSignature,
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
  usable: true,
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

describe("modelGroups", () => {
  const models = [
    model({ id: "flash-2", label: "Flash 2", usable: false, olderThan: "flash-3" }),
    model({ id: "flash-3", label: "Flash 3" }),
    model({ id: "embed", inPi: false, usable: false }),
    model({ id: "pro-3", usable: false, usableReason: "Not in Free tier" }),
    model({ id: "pro-2", usable: false, olderThan: "pro-3" }),
    model({ id: "lite-3", usable: false, usableReason: "Not checked yet" }),
    model({ id: "tts", inPi: false, usable: false, olderThan: "tts-2" }),
    model({ id: "live" }),
  ];

  it("keeps the provider's order inside usable, not usable and each hidden group", () => {
    const grouped = modelGroups(models);
    expect(grouped.usable.map((item) => item.id)).toEqual(["flash-3", "live"]);
    expect(grouped.notUsable.map((item) => item.id)).toEqual(["pro-3", "lite-3"]);
    expect(grouped.hidden.notInPi.map((item) => item.id)).toEqual(["embed"]);
  });

  it("hides an older version with the label of the newest, or its id when the newest is not listed", () => {
    const { hidden } = modelGroups(models);
    expect(hidden.older.map(({ model: older, newest }) => [older.id, newest])).toEqual([
      ["flash-2", "Flash 3"],
      ["pro-2", "pro-3"],
      ["tts", "tts-2"],
    ]);
  });
});

describe("hiddenSummary", () => {
  const hidden = (olderCount: number, notInPiCount: number) => {
    const ids = (count: number, prefix: string) =>
      Array.from({ length: count }, (_, index) => `${prefix}-${index}`);
    return {
      older: ids(olderCount, "old").map((id) => ({ model: model({ id }), newest: "New" })),
      notInPi: ids(notInPiCount, "x").map((id) => model({ id, label: id.toUpperCase() })),
    };
  };

  it("counts each part, leaves out a zero part, and is absent when nothing is hidden", () => {
    expect(hiddenSummary(hidden(2, 1))?.line).toBe(
      "2 older versions and 1 model Pi can't run aren't offered",
    );
    expect(hiddenSummary(hidden(3, 0))?.line).toBe("3 older versions aren't offered");
    expect(hiddenSummary(hidden(0, 2))?.line).toBe("2 models Pi can't run aren't offered");
    expect(hiddenSummary(hidden(1, 0))?.line).toBe("1 older version isn't offered");
    expect(hiddenSummary(hidden(0, 0))).toBeNull();
  });

  it("lists older versions as `label → newest label`, then the models Pi can't run", () => {
    expect(hiddenSummary(hidden(1, 1))?.details).toEqual(["old-0 → New", "X-0"]);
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

describe("offeredModelsSignature", () => {
  it("changes only when the active key or its usable models change", () => {
    const read = (activeId: string | null, usable: readonly string[]) => ({
      addable: [],
      providers: [
        {
          id: "google",
          label: "Google",
          activeId,
          keys: [
            key({
              models: ["gemini-3.8-flash", "gemini-3.6-flash"].map((id) =>
                model({ id, usable: usable.includes(id) }),
              ),
            }),
          ],
        },
      ],
    });
    const before = offeredModelsSignature(read(ID, []));
    expect(offeredModelsSignature(read(ID, []))).toBe(before);
    expect(offeredModelsSignature(read(ID, ["gemini-3.8-flash"]))).not.toBe(before);
    expect(offeredModelsSignature(read(null, ["gemini-3.8-flash"]))).not.toBe(
      offeredModelsSignature(read(ID, ["gemini-3.8-flash"])),
    );
  });
});
