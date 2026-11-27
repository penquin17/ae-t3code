// @effect-diagnostics nodeBuiltinImport:off
import { AuthProvidersManageScope, WsRpcGroup } from "@t3tools/contracts";
import { AETHERIA_WS_METHODS } from "@t3tools/aetheria-contracts";
import { assert, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  SubscriptionAccountsChangePayload,
  SubscriptionAccountsChangeResult,
  SubscriptionAccountsReadPayload,
  SubscriptionAccountsReadResult,
} from "@t3tools/aetheria-contracts";
import * as Schema from "effect/Schema";

import { RPC_REQUIRED_SCOPES, requiredScopeForRpcMethod } from "../auth/RpcAuthorization.ts";
import { connectionActor } from "./humanControlRpc.ts";
import { makeSubscriptionAccountsRpc } from "./subscriptionAccountsRpc.ts";
import { openSubscriptionAccounts } from "./subscriptionAccounts.ts";
import { failureReason } from "./subscriptionSignIn.ts";

const AT = "2026-11-14T10:00:00Z";
const readingFor = (provider: "anthropic" | "openai-codex") => ({
  provider,
  observedAt: AT,
  fetchedAt: AT,
  status: "ok" as const,
  stale: false as const,
  lastGoodAt: AT,
  windows: [],
});
const accountActor = () =>
  connectionActor({ sessionId: "device-account", scopes: [AuthProvidersManageScope] });
const tempRoot = (prefix: string) => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));

it("contracts expose grouped accounts, server-driven sign-in, and an empty changes payload", () => {
  const strict = { onExcessProperty: "error" } as const;
  const decodeReadPayload = Schema.decodeUnknownSync(SubscriptionAccountsReadPayload, strict);
  const decodeReadResult = Schema.decodeUnknownSync(SubscriptionAccountsReadResult, strict);
  const decodeChangePayload = Schema.decodeUnknownSync(SubscriptionAccountsChangePayload, strict);
  const decodeChangeResult = Schema.decodeUnknownSync(SubscriptionAccountsChangeResult, strict);

  assert.deepEqual(decodeReadPayload({}), {});
  assert.deepEqual(decodeReadResult({ providers: [], addable: [] }), {
    providers: [],
    addable: [],
  });
  assert.throws(() => decodeReadPayload({ unexpected: true }));
  assert.throws(() => decodeReadResult({ accounts: [] }));
  assert.deepEqual(decodeChangePayload({ action: "add", provider: "anthropic", label: "Work" }), {
    action: "add",
    provider: "anthropic",
    label: "Work",
  });
  assert.deepEqual(decodeChangeResult({ accountId: "123e4567-e89b-12d3-a456-426614174000" }), {
    accountId: "123e4567-e89b-12d3-a456-426614174000",
  });
  assert.throws(() => decodeChangeResult({ signInCommand: "pi auth login" }));
});

it.effect("protects account reads, changes, and their stream with providers:manage", () =>
  Effect.gen(function* () {
    const methods = [
      AETHERIA_WS_METHODS.subscriptionAccountsRead,
      AETHERIA_WS_METHODS.subscriptionAccountsChange,
      AETHERIA_WS_METHODS.subscriptionAccountsChanges,
    ];
    for (const method of methods) {
      assert.isTrue(WsRpcGroup.requests.has(method));
      assert.equal(
        RPC_REQUIRED_SCOPES[method as keyof typeof RPC_REQUIRED_SCOPES],
        AuthProvidersManageScope,
      );
      assert.equal(requiredScopeForRpcMethod(method), AuthProvidersManageScope);
    }

    const root = tempRoot("aetheria-account-auth-");
    try {
      let profileReads = 0;
      const rpc = makeSubscriptionAccountsRpc({
        stateRoot: root,
        profileReader: {
          readProfile: async () => {
            profileReads += 1;
            return { ready: true };
          },
        },
      });
      const actor = yield* connectionActor({ sessionId: "device-no-scope", scopes: [] });
      const readError = yield* rpc.read(actor, {}).pipe(Effect.flip);
      const changeError = yield* rpc
        .change(actor, {
          action: "add",
          provider: "anthropic",
          label: "Work",
        })
        .pipe(Effect.flip);
      const streamError = yield* Stream.runHead(rpc.changes(actor, {})).pipe(Effect.flip);
      assert.deepEqual(
        [readError.code, changeError.code, streamError.code],
        [
          "SUBSCRIPTION_ACCOUNTS_NOT_AUTHORIZED",
          "SUBSCRIPTION_ACCOUNTS_NOT_AUTHORIZED",
          "SUBSCRIPTION_ACCOUNTS_NOT_AUTHORIZED",
        ],
      );
      assert.equal(profileReads, 0);
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  }),
);

it("migrates v1 records without invented creation dates and reports generic active directories", () => {
  const root = tempRoot("aetheria-account-migration-");
  try {
    const accountId = "123e4567-e89b-12d3-a456-426614174000";
    NodeFS.writeFileSync(
      NodePath.join(root, "subscription-accounts.json"),
      JSON.stringify({
        accounts: [{ id: accountId, provider: "anthropic", label: "Legacy" }],
        active: { anthropic: accountId, "openai-codex": null },
      }),
    );
    const defaultAgentDir = NodePath.join(root, "pi-agent");
    const migrated = openSubscriptionAccounts(root, defaultAgentDir);
    assert.deepEqual(migrated.active("anthropic"), {
      id: accountId,
      label: "Legacy",
      provider: "anthropic",
    });
    assert.isUndefined(migrated.active("anthropic")?.createdAt);
    assert.deepEqual(migrated.activeCredentialDirectories(), {
      anthropic: NodePath.join(root, "subscription-accounts", "anthropic", accountId),
      "openai-codex": undefined,
    });

    const freshRoot = NodePath.join(root, "fresh");
    const fresh = openSubscriptionAccounts(freshRoot, defaultAgentDir);
    assert.deepEqual(fresh.activeCredentialDirectories(), {});
    const inactive = fresh.add("custom-provider", "Inactive");
    assert.match(inactive.createdAt ?? "", /^\d{4}-\d\d-\d\dT.*Z$/);
    assert.deepEqual(fresh.activeCredentialDirectories(), { "custom-provider": undefined });
    fresh.select("custom-provider", inactive.id);
    assert.deepEqual(fresh.activeCredentialDirectories(), {
      "custom-provider": NodePath.join(
        freshRoot,
        "subscription-accounts",
        "custom-provider",
        inactive.id,
      ),
    });
    assert.isTrue(fresh.materializeDefault("openai-codex"));
    assert.isUndefined(fresh.active("openai-codex")?.createdAt);
    assert.deepEqual(fresh.activeCredentialDirectories(), {
      "custom-provider": NodePath.join(
        freshRoot,
        "subscription-accounts",
        "custom-provider",
        inactive.id,
      ),
      "openai-codex": defaultAgentDir,
    });
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

it.effect("caches active usage reads and Remove deletes the private account directory", () =>
  Effect.gen(function* () {
    const root = tempRoot("aetheria-account-usage-");
    try {
      const store = openSubscriptionAccounts(root);
      const account = store.add("anthropic", "Work");
      const genericAccount = store.add("custom-oauth", "Other");
      store.select("anthropic", account.id);
      const directory = store.credentialDirectory("anthropic", account.id)!;
      NodeFS.writeFileSync(NodePath.join(directory, "auth.json"), "test credential");
      let now = 0;
      const usageReads: Array<boolean | undefined> = [];
      const rpc = makeSubscriptionAccountsRpc({
        stateRoot: root,
        now: () => now,
        profileReader: {
          listProviders: async () => [
            { id: "anthropic", label: "Anthropic" },
            { id: "custom-oauth", label: "Custom OAuth" },
          ],
          readProfile: async ({ includeUsage }) => {
            usageReads.push(includeUsage);
            return {
              ready: true,
              ...(includeUsage === true ? { reading: readingFor("anthropic") } : {}),
            };
          },
        },
      });
      const actor = yield* accountActor();
      const first = yield* rpc.read(actor, {});
      const cached = yield* rpc.read(actor, {});
      assert.deepEqual(first.providers[0]?.accounts[0]?.reading, readingFor("anthropic"));
      assert.deepEqual(cached.providers[0]?.accounts[0]?.reading, readingFor("anthropic"));
      assert.deepEqual(first.addable, [
        { id: "anthropic", label: "Anthropic", recommended: true },
        { id: "custom-oauth", label: "Custom OAuth" },
      ]);
      assert.equal(
        first.providers
          .find((provider) => provider.id === "custom-oauth")
          ?.accounts.find((candidate) => candidate.id === genericAccount.id)?.ready,
        true,
      );
      assert.deepEqual(usageReads, [true, false, false, false]);
      now = 60_000;
      yield* rpc.read(actor, {});
      yield* rpc.read(actor, { refreshUsage: true });
      assert.deepEqual(usageReads, [true, false, false, false, true, false, true, false]);

      yield* rpc.change(actor, { action: "remove", provider: "anthropic", id: account.id });
      assert.isFalse(NodeFS.existsSync(directory));
      assert.isUndefined(store.active("anthropic"));
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  }),
);

it.effect("relays Pi prompts to the panel and times out without wall-clock waiting", () =>
  Effect.gen(function* () {
    const root = tempRoot("aetheria-account-signin-");
    try {
      const store = openSubscriptionAccounts(root);
      const pendingAccount = store.add("openai-codex", "Pending");
      let promptReady!: () => void;
      const promptStarted = new Promise<void>((resolve) => {
        promptReady = resolve;
      });
      let timeoutStarted!: () => void;
      const timeoutFlowStarted = new Promise<void>((resolve) => {
        timeoutStarted = resolve;
      });
      let answerReceived!: (value: string) => void;
      const received = new Promise<string>((resolve) => {
        answerReceived = resolve;
      });
      const rpc = makeSubscriptionAccountsRpc({
        stateRoot: root,
        profileReader: {
          listProviders: async () => [
            { id: "anthropic", label: "Anthropic" },
            { id: "openai-codex", label: "OpenAI Codex" },
          ],
          readProfile: async () => ({ ready: false }),
        },
        startSignIn: async ({ provider, interaction }) => {
          if (provider === "anthropic") {
            const response = interaction.prompt({ type: "text", message: "Paste the code" });
            promptReady();
            answerReceived(await response);
            return;
          }
          timeoutStarted();
          return new Promise<never>(() => {});
        },
      });
      const actor = yield* accountActor();
      const created = yield* rpc.change(actor, {
        action: "add",
        provider: "anthropic",
        label: "Panel",
      });
      const accountId = created.accountId;
      assert.isString(accountId);
      yield* Effect.promise(() => promptStarted);
      const beforeAnswer = yield* rpc.read(actor, {});
      const prompt = beforeAnswer.providers
        .find((provider) => provider.id === "anthropic")
        ?.accounts.find((candidate) => candidate.id === accountId)?.signIn;
      assert.equal(prompt?.state, "waiting");
      if (prompt?.state !== "waiting" || prompt.prompt === undefined || accountId === undefined)
        return;
      assert.deepEqual(prompt.prompt, {
        id: prompt.prompt?.id,
        kind: "text",
        message: "Paste the code",
      });
      yield* rpc.change(actor, {
        action: "answer",
        provider: "anthropic",
        id: accountId,
        promptId: prompt.prompt.id,
        value: "one-time-code",
      });
      assert.equal(yield* Effect.promise(() => received), "one-time-code");

      yield* rpc.change(actor, {
        action: "signIn",
        provider: "openai-codex",
        id: pendingAccount.id,
      });
      yield* Effect.promise(() => timeoutFlowStarted);
      yield* TestClock.adjust(Duration.minutes(15));
      const afterTimeout = yield* rpc.read(actor, {});
      const failed = afterTimeout.providers
        .find((provider) => provider.id === "openai-codex")
        ?.accounts.find((candidate) => candidate.id === pendingAccount.id)?.signIn;
      assert.deepEqual(failed, { state: "failed", message: "Sign-in timed out" });
      yield* rpc.change(actor, {
        action: "cancelSignIn",
        provider: "openai-codex",
        id: pendingAccount.id,
      });
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  }),
);

it("names why sign-in failed without leaking codes, tokens or URL queries", () => {
  assert.equal(
    failureReason(
      new Error(
        "Token exchange failed: 400 invalid_grant at https://console.anthropic.com/v1/oauth/token?code=abc&state=xyz\nstack",
      ),
    ),
    "Sign-in failed: Token exchange failed: 400 invalid_grant at https://console.anthropic.com/v1/oauth/token",
  );
  assert.equal(
    failureReason(new Error("bad code sk-ant-oat01-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")),
    "Sign-in failed: bad code …",
  );
  assert.equal(failureReason("not an error"), "Sign-in failed. Try again.");
});

it.effect("does not keep a failed usage read, so the next read tries again", () =>
  Effect.gen(function* () {
    const root = tempRoot("aetheria-account-usage-retry-");
    try {
      const store = openSubscriptionAccounts(root);
      const account = store.add("anthropic", "Work");
      store.select("anthropic", account.id);
      const directory = store.credentialDirectory("anthropic", account.id)!;
      NodeFS.writeFileSync(NodePath.join(directory, "auth.json"), "test credential");
      const failed = {
        provider: "anthropic",
        observedAt: AT,
        fetchedAt: AT,
        status: "unavailable" as const,
        stale: false as const,
        lastGoodAt: null,
        failure: "timeout" as const,
        windows: [] as [],
      };
      const answers = [failed, readingFor("anthropic")];
      let usageReads = 0;
      const rpc = makeSubscriptionAccountsRpc({
        stateRoot: root,
        now: () => 0,
        profileReader: {
          listProviders: async () => [{ id: "anthropic", label: "Anthropic" }],
          readProfile: async ({ includeUsage }) => {
            if (includeUsage !== true) return { ready: true };
            usageReads += 1;
            return { ready: true, reading: answers.shift()! };
          },
        },
      });
      const actor = yield* accountActor();
      const first = yield* rpc.read(actor, {});
      const second = yield* rpc.read(actor, {});
      assert.equal(first.providers[0]?.accounts[0]?.reading?.status, "unavailable");
      assert.equal(second.providers[0]?.accounts[0]?.reading?.status, "ok");
      assert.equal(usageReads, 2);
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  }),
);
