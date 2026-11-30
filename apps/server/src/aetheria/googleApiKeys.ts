import { classifyGoogleError, type ApiKeyExhaustion } from "./apiKeys.ts";

export interface ApiKeyModelListing {
  readonly id: string;
  readonly label?: string;
}

export type ApiKeyListModelsResult =
  | { readonly ok: true; readonly models: readonly ApiKeyModelListing[] }
  | { readonly ok: false; readonly rejected: boolean; readonly reason: string };

export type ApiKeyTestModelResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly status: number;
      readonly body: string;
      /** Present only when the provider's own error confirms a quota is exhausted. */
      readonly exhausted?: Omit<ApiKeyExhaustion, "provider" | "keyId" | "observedAt">;
    };

/** What one provider must answer for its API keys; the RPC knows no provider's wire format. */
export interface ApiKeyProviderAdapter {
  readonly provider: string;
  readonly label: string;
  readonly keyTypes: ReadonlyArray<{ readonly id: string; readonly label: string }>;
  readonly usageLink: string;
  listModels(secret: string, keyType: string): Promise<ApiKeyListModelsResult>;
  testModel(secret: string, keyType: string, model: string): Promise<ApiKeyTestModelResult>;
}

const MODELS_URL = "https://generativelanguage.googleapis.com/v1beta/models";
const MAX_PAGES = 10;
const LIST_TIMEOUT_MS = 15_000;
const TEST_TIMEOUT_MS = 30_000;
const REJECTED_STATUSES = new Set([400, 401, 403]);

interface GoogleModel {
  readonly name?: unknown;
  readonly displayName?: unknown;
  readonly supportedGenerationMethods?: unknown;
}

export interface GoogleApiKeyAdapterOptions {
  readonly fetch?: typeof fetch | undefined;
  readonly now?: (() => number) | undefined;
}

/**
 * Google AI Studio. The key travels only in the `x-goog-api-key` header, never in a URL, and no reason
 * returned here is built from the request, so a key cannot reach a response or a log through this adapter.
 */
export const makeGoogleApiKeyAdapter = (
  options: GoogleApiKeyAdapterOptions = {},
): ApiKeyProviderAdapter => {
  const send = options.fetch ?? fetch;
  const now = options.now ?? Date.now;

  const modelsOf = (body: unknown): { models: ApiKeyModelListing[]; next: string | undefined } => {
    const page = (body ?? {}) as { models?: unknown; nextPageToken?: unknown };
    const models: ApiKeyModelListing[] = [];
    for (const entry of Array.isArray(page.models) ? (page.models as GoogleModel[]) : []) {
      const methods = entry.supportedGenerationMethods;
      if (
        typeof entry.name !== "string" ||
        !Array.isArray(methods) ||
        !methods.includes("generateContent")
      ) {
        continue;
      }
      const label =
        typeof entry.displayName === "string" ? entry.displayName.trim().slice(0, 200) : "";
      models.push({
        id: entry.name.replace(/^models\//, ""),
        ...(label === "" ? {} : { label }),
      });
    }
    const next =
      typeof page.nextPageToken === "string" && page.nextPageToken !== ""
        ? page.nextPageToken
        : undefined;
    return { models, next };
  };

  return {
    provider: "google",
    label: "Google",
    keyTypes: [{ id: "ai-studio", label: "AI Studio" }],
    usageLink: "https://aistudio.google.com/rate-limit",

    async listModels(secret) {
      const models: ApiKeyModelListing[] = [];
      let pageToken: string | undefined;
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const url = `${MODELS_URL}?pageSize=1000${pageToken === undefined ? "" : `&pageToken=${encodeURIComponent(pageToken)}`}`;
        let status: number;
        let text: string;
        try {
          const response = await send(url, {
            headers: { "x-goog-api-key": secret },
            signal: AbortSignal.timeout(LIST_TIMEOUT_MS),
          });
          status = response.status;
          text = await response.text();
        } catch {
          return { ok: false, rejected: false, reason: "Google could not be reached." };
        }
        if (status < 200 || status >= 300) {
          return {
            ok: false,
            rejected: REJECTED_STATUSES.has(status),
            reason: classifyGoogleError(status, text, now()).reason,
          };
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          return {
            ok: false,
            rejected: false,
            reason: "Google sent a model list that could not be read.",
          };
        }
        const listed = modelsOf(parsed);
        models.push(...listed.models);
        if (listed.next === undefined) return { ok: true, models };
        pageToken = listed.next;
      }
      return { ok: true, models };
    },

    async testModel(secret, _keyType, model) {
      let status: number;
      let text: string;
      try {
        const response = await send(`${MODELS_URL}/${encodeURIComponent(model)}:generateContent`, {
          method: "POST",
          headers: { "x-goog-api-key": secret, "content-type": "application/json" },
          body: JSON.stringify({
            contents: [{ parts: [{ text: "Reply with OK." }] }],
            generationConfig: { maxOutputTokens: 8 },
          }),
          signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
        });
        status = response.status;
        text = await response.text();
      } catch (error) {
        const timedOut = error instanceof Error && error.name === "TimeoutError";
        return {
          ok: false,
          reason: timedOut
            ? `Google did not answer within ${TEST_TIMEOUT_MS / 1000} seconds.`
            : "Google could not be reached.",
          status: 0,
          body: "",
        };
      }
      if (status >= 200 && status < 300) return { ok: true };
      const { reason, exhausted } = classifyGoogleError(status, text, now());
      return {
        ok: false,
        reason,
        status,
        body: text,
        ...(exhausted === undefined ? {} : { exhausted }),
      };
    },
  };
};
