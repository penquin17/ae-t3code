// @effect-diagnostics nodeBuiltinImport:off
import { AuthProvidersManageScope, WsRpcGroup } from "@t3tools/contracts";
import { AETHERIA_WS_METHODS } from "@t3tools/aetheria-contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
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
import * as HostProcess from "@t3tools/shared/HostProcess";

import { RPC_REQUIRED_SCOPES, requiredScopeForRpcMethod } from "../auth/RpcAuthorization.ts";
import { connectionActor } from "./humanControlRpc.ts";
import { makeSubscriptionAccountsRpc } from "./subscriptionAccountsRpc.ts";
import { openSubscriptionAccounts } from "./subscriptionAccounts.ts";

const AT = "2026-11-14T10:00:00Z";
const windowsHost = HostProcess.Platform.defaultValue() === "win32";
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

it("contracts carry ready explicitly and keep the success values direct", () => {
  const strict = { onExcessProperty: "error" } as const;
  const decodeReadPayload = Schema.decodeUnknownSync(
    SubscriptionAccountsReadPayload as never,
    strict,
  );
  const decodeReadResult = Schema.decodeUnknownSync(
    SubscriptionAccountsReadResult as never,
    strict,
  );
  const decodeChangePayload = Schema.decodeUnknownSync(
    SubscriptionAccountsChangePayload as never,
    strict,
  );
  const decodeChangeResult = Schema.decodeUnknownSync(
    SubscriptionAccountsChangeResult as never,
    strict,
  );

  assert.deepEqual(decodeReadPayload({}), {});
  assert.deepEqual(decodeReadResult({ accounts: [] }), { accounts: [] });
  assert.throws(() => decodeReadPayload({ accountOnly: true }));
  assert.throws(() =>
    decodeReadResult({
      accounts: [{ id: "default", provider: "anthropic", label: "Default", active: true }],
    }),
  );
  assert.deepEqual(decodeChangePayload({ action: "add", provider: "anthropic", label: "Work" }), {
    action: "add",
    provider: "anthropic",
    label: "Work",
  });
  assert.throws(() =>
    decodeChangePayload({ action: "select", provider: "anthropic", id: "default", extra: true }),
  );
  assert.deepEqual(
    decodeChangeResult({
      signInCommand: "PI_CODING_AGENT_DIR='/private' pi auth login anthropic",
    }),
    { signInCommand: "PI_CODING_AGENT_DIR='/private' pi auth login anthropic" },
  );
});

it.effect("joins T3's group and checks the providers-manage scope before either handler runs", () =>
  Effect.gen(function* () {
    const methods = [
      AETHERIA_WS_METHODS.subscriptionAccountsRead,
      AETHERIA_WS_METHODS.subscriptionAccountsChange,
    ];
    for (const method of methods) {
      assert.isTrue(WsRpcGroup.requests.has(method));
      assert.equal(
        RPC_REQUIRED_SCOPES[method as keyof typeof RPC_REQUIRED_SCOPES],
        AuthProvidersManageScope,
      );
      assert.equal(requiredScopeForRpcMethod(method), AuthProvidersManageScope);
    }

    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "aetheria-account-auth-"));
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
        .change(actor, { action: "add", provider: "anthropic", label: "Work" })
        .pipe(Effect.flip);
      assert.deepEqual(
        [readError.code, changeError.code],
        ["SUBSCRIPTION_ACCOUNTS_NOT_AUTHORIZED", "SUBSCRIPTION_ACCOUNTS_NOT_AUTHORIZED"],
      );
      assert.equal(profileReads, 0);
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  }),
);

it.effect(
  "reads active usage only, returns Pi sign-in commands, and refuses selecting an unready profile",
  () =>
    Effect.gen(function* () {
      const root = NodeFS.mkdtempSync(
        NodePath.join(NodeOS.tmpdir(), "aetheria-account-rpc-'quoted-"),
      );
      try {
        const defaultAgentDir = NodePath.join(root, "legacy-pi-agent");
        const registry = openSubscriptionAccounts(root, defaultAgentDir);
        const inactive = registry.add("anthropic", "Work");
        const reads: Array<{
          provider: string;
          agentDir: string;
          includeUsage: boolean | undefined;
        }> = [];
        const rpc = makeSubscriptionAccountsRpc({
          stateRoot: root,
          defaultAgentDir,
          profileReader: {
            readProfile: async ({ provider, agentDir, includeUsage }) => {
              reads.push({ provider, agentDir, includeUsage });
              return {
                ready: true,
                ...(includeUsage === true ? { reading: readingFor(provider) } : {}),
              };
            },
          },
        });
        const actor = yield* accountActor();
        const snapshot = yield* rpc.read(actor, {});
        assert.deepEqual(snapshot, {
          accounts: [
            {
              id: "default",
              provider: "anthropic",
              label: "Default",
              active: true,
              ready: true,
              reading: readingFor("anthropic"),
            },
            {
              id: "default",
              provider: "openai-codex",
              label: "Default",
              active: true,
              ready: true,
              reading: readingFor("openai-codex"),
            },
            { ...inactive, active: false, ready: true },
          ],
        });
        assert.deepEqual(
          reads.map((read) => read.includeUsage),
          [true, true, false],
        );
        const renamed = yield* rpc.change(actor, {
          action: "rename",
          provider: "anthropic",
          id: inactive.id,
          label: "Studio",
        });
        assert.deepEqual(renamed, {});
        const selected = yield* rpc.change(actor, {
          action: "select",
          provider: "anthropic",
          id: inactive.id,
        });
        assert.deepEqual(selected, {});
        assert.equal(openSubscriptionAccounts(root).active("anthropic")?.id, inactive.id);

        const selfReplacement = yield* rpc
          .change(actor, {
            action: "remove",
            provider: "anthropic",
            id: inactive.id,
            replacement: inactive.id,
          })
          .pipe(Effect.flip);
        assert.equal(selfReplacement.code, "SUBSCRIPTION_ACCOUNTS_INVALID");
        const missingReplacement = yield* rpc
          .change(actor, { action: "remove", provider: "anthropic", id: inactive.id })
          .pipe(Effect.flip);
        assert.equal(missingReplacement.code, "SUBSCRIPTION_ACCOUNTS_INVALID");
        const removed = yield* rpc.change(actor, {
          action: "remove",
          provider: "anthropic",
          id: inactive.id,
          replacement: "default",
        });
        assert.deepEqual(removed, {});
        assert.equal(openSubscriptionAccounts(root).active("anthropic")?.id, "default");
        assert.equal(
          openSubscriptionAccounts(root)
            .list()
            .some((account) => account.id === inactive.id),
          false,
        );
        assert.equal(
          AETHERIA_WS_METHODS.subscriptionAccountsRead,
          "aetheria.subscriptionAccounts.read",
        );
        assert.equal(
          AETHERIA_WS_METHODS.subscriptionAccountsChange,
          "aetheria.subscriptionAccounts.change",
        );

        const pendingRpc = makeSubscriptionAccountsRpc({
          stateRoot: root,
          defaultAgentDir,
          profileReader: { readProfile: async () => ({ ready: false }) },
        });
        const added = yield* pendingRpc.change(actor, {
          action: "add",
          provider: "openai-codex",
          label: "Second",
        });
        assert.match(added.signInCommand!, /pi auth login openai-codex/);
        assert.include(added.signInCommand!, windowsHost ? "''" : "'\"'\"'");
        assert.notInclude(added.signInCommand!, "auth.json");

        const launches: Array<{ agentDir: string; provider: string }> = [];
        const automatic = makeSubscriptionAccountsRpc({
          stateRoot: root,
          defaultAgentDir,
          startSignIn: async (input) => {
            launches.push(input);
            return true;
          },
        });
        const started = yield* automatic.change(actor, {
          action: "add",
          provider: "anthropic",
          label: "Browser sign-in",
        });
        assert.deepEqual(started, {});
        const browserAccount = openSubscriptionAccounts(root)
          .list()
          .find((entry) => entry.label === "Browser sign-in")!;
        assert.deepEqual(launches, [
          {
            provider: "anthropic",
            agentDir: openSubscriptionAccounts(root).credentialDirectory(
              "anthropic",
              browserAccount.id,
            ),
          },
        ]);
        assert.equal(openSubscriptionAccounts(root).active("anthropic")?.id, "default");
        const pending = openSubscriptionAccounts(root)
          .list()
          .find((account) => account.label === "Second")!;
        const selectionError = yield* pendingRpc
          .change(actor, {
            action: "select",
            provider: pending.provider,
            id: pending.id,
          })
          .pipe(Effect.flip);
        assert.equal(selectionError.code, "SUBSCRIPTION_ACCOUNTS_NOT_READY");
        assert.equal(openSubscriptionAccounts(root).active("openai-codex")?.id, "default");
      } finally {
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    }),
);

it("persists independent active accounts without copying the default login", () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "aetheria-accounts-"));
  try {
    const accounts = openSubscriptionAccounts(root);
    const work = accounts.add("anthropic", "Work");
    const other = accounts.add("openai-codex", "Other");
    const workDirectory = accounts.credentialDirectory("anthropic", work.id)!;
    if (!windowsHost) {
      assert.equal(NodeFS.statSync(workDirectory).mode & 0o777, 0o700);
    }
    assert.equal(accounts.active("anthropic")?.id, "default");
    accounts.select("anthropic", work.id);
    assert.equal(accounts.active("openai-codex")?.id, "default");
    assert.throws(() => accounts.select("anthropic", other.id), /Unknown subscription account/);
    accounts.rename("anthropic", work.id, "Studio");
    assert.throws(() => accounts.remove("anthropic", work.id), /replacement/);
    const reopened = openSubscriptionAccounts(root);
    assert.deepEqual(reopened.active("anthropic"), { ...work, label: "Studio" });
    assert.equal(reopened.active("openai-codex")?.id, "default");
    assert.notInclude(
      NodeFS.readFileSync(NodePath.join(root, "subscription-accounts.json"), "utf8"),
      "auth.json",
    );
    reopened.remove("anthropic", work.id, "default");
    assert.equal(reopened.active("anthropic")?.id, "default");
    assert.equal(reopened.list().length, 3);
    reopened.remove("openai-codex", other.id);
    assert.throws(() => reopened.remove("openai-codex", "default", work.id), /replacement/);
    reopened.remove("openai-codex", "default");
    assert.isUndefined(openSubscriptionAccounts(root).active("openai-codex"));
    assert.equal(openSubscriptionAccounts(root).active("anthropic")?.id, "default");
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

it("resolves both active credential directories from one registry snapshot", () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "aetheria-account-paths-"));
  try {
    const legacy = NodePath.join(root, "pi-agent");
    const registry = openSubscriptionAccounts(root, legacy);
    const first = registry.add("anthropic", "Work");
    const second = registry.add("openai-codex", "Lab");
    const firstDir = NodePath.join(root, "subscription-accounts", "anthropic", first.id);
    const secondDir = NodePath.join(root, "subscription-accounts", "openai-codex", second.id);
    assert.deepEqual(registry.activeCredentialDirectories(), {
      anthropic: legacy,
      "openai-codex": legacy,
    });
    assert.equal(registry.credentialDirectory("anthropic", first.id), firstDir);
    assert.throws(
      () => registry.credentialDirectory("anthropic", second.id),
      /Unknown subscription account/,
    );
    assert.throws(
      () => registry.credentialDirectory("anthropic", "../pi-agent"),
      /Unknown subscription account/,
    );
    registry.select("anthropic", first.id);
    const pinned = registry.activeCredentialDirectories();
    registry.select("openai-codex", second.id);
    assert.deepEqual(pinned, { anthropic: firstDir, "openai-codex": legacy });
    assert.deepEqual(registry.activeCredentialDirectories(), {
      anthropic: firstDir,
      "openai-codex": secondDir,
    });
    registry.remove("openai-codex", "default");
    registry.remove("openai-codex", second.id);
    assert.isUndefined(registry.activeCredentialDirectories()["openai-codex"]);
    assert.isUndefined(openSubscriptionAccounts(root).credentialDirectory("anthropic", "default"));
    assert.throws(() => openSubscriptionAccounts(root, "relative"), /absolute/);
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});
