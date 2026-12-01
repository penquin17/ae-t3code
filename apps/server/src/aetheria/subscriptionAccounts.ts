// @effect-diagnostics nodeBuiltinImport:off extendsNativeError:off
// The single Backend owner serializes mutations by keeping each metadata read-modify-replace synchronous.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import {
  SubscriptionAccountId as AccountId,
  SubscriptionAccountLabel as Label,
  SubscriptionAccountProvider as Provider,
  type SubscriptionAccountProvider,
} from "@t3tools/aetheria-contracts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

export type SubscriptionProvider = SubscriptionAccountProvider;

const StoredAccount = Schema.Struct({
  id: AccountId,
  label: Label,
  createdAt: Schema.optionalKey(Schema.String),
});
const ProviderState = Schema.Struct({
  active: Schema.NullOr(AccountId),
  accounts: Schema.Array(StoredAccount),
});
const StoreV2 = Schema.Struct({
  version: Schema.Literal(2),
  providers: Schema.Record(Provider, ProviderState),
});
const LegacyProvider = Schema.Literals(["anthropic", "openai-codex"]);
const LegacyAccount = Schema.Struct({
  id: AccountId,
  provider: LegacyProvider,
  label: Label,
});
const StoreV1 = Schema.Struct({
  accounts: Schema.Array(LegacyAccount),
  active: Schema.Struct({
    anthropic: Schema.NullOr(AccountId),
    "openai-codex": Schema.NullOr(AccountId),
  }),
});

type Stored = typeof StoredAccount.Type;
type ProviderEntry = typeof ProviderState.Type;
type State = { readonly version: 2; readonly providers: Record<string, ProviderEntry> };
type ListedAccount = Stored & { readonly provider: SubscriptionProvider };

export class SubscriptionAccountNotFoundError extends Error {
  constructor() {
    super("Subscription account not found");
    this.name = "SubscriptionAccountNotFoundError";
  }
}

export class SubscriptionAccountInvalidError extends Error {
  constructor(message = "Invalid subscription account operation") {
    super(message);
    this.name = "SubscriptionAccountInvalidError";
  }
}

const decodeV2 = Schema.decodeUnknownSync(StoreV2);
const decodeV1 = Schema.decodeUnknownSync(StoreV1);
const decodeLabel = Schema.decodeUnknownSync(Label);
const decodeAccountId = Schema.decodeUnknownSync(AccountId);
const decodeProvider = Schema.decodeUnknownSync(Provider);
const emptyState = (): State => ({ version: 2, providers: {} });

function stateFromV1(legacy: typeof StoreV1.Type): State {
  const providers: Record<string, { active: string | null; accounts: Stored[] }> = {
    anthropic: { active: legacy.active.anthropic, accounts: [] },
    "openai-codex": { active: legacy.active["openai-codex"], accounts: [] },
  };
  for (const account of legacy.accounts) {
    providers[account.provider]!.accounts.push({ id: account.id, label: account.label });
  }
  for (const provider of ["anthropic", "openai-codex"] as const) {
    const entry = providers[provider]!;
    if (entry.active !== null && !entry.accounts.some((account) => account.id === entry.active)) {
      throw new Error("Invalid subscription account registry");
    }
  }
  return { version: 2, providers };
}

function validateState(state: State): State {
  for (const [provider, entry] of Object.entries(state.providers)) {
    decodeProvider(provider);
    const ids = new Set(entry.accounts.map((account) => account.id));
    if (ids.size !== entry.accounts.length || (entry.active !== null && !ids.has(entry.active))) {
      throw new Error("Invalid subscription account registry");
    }
  }
  return state;
}

export function openSubscriptionAccounts(stateRoot: string, defaultAgentDir?: string) {
  if (
    [stateRoot, defaultAgentDir].some(
      (path) =>
        path !== undefined && (!NodePath.isAbsolute(path) || NodePath.normalize(path) !== path),
    )
  ) {
    throw new Error("Subscription account roots must be absolute, normalized paths");
  }
  const file = NodePath.join(stateRoot, "subscription-accounts.json");
  const directoryOf = (provider: SubscriptionProvider, accountId: string) =>
    accountId === "default"
      ? defaultAgentDir
      : NodePath.join(stateRoot, "subscription-accounts", provider, accountId);

  function read(): State {
    let contents: string;
    try {
      contents = NodeFS.readFileSync(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return emptyState();
    }
    const parsed: unknown = JSON.parse(contents);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "version" in parsed &&
      parsed.version === 2
    ) {
      return validateState(decodeV2(parsed));
    }
    return validateState(stateFromV1(decodeV1(parsed)));
  }

  function save(state: State) {
    NodeFS.mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
    const temp = `${file}.${NodeCrypto.randomUUID()}.tmp`;
    try {
      NodeFS.writeFileSync(temp, JSON.stringify({ version: 2, providers: state.providers }), {
        mode: 0o600,
        flag: "wx",
      });
      NodeFS.renameSync(temp, file);
    } finally {
      NodeFS.rmSync(temp, { force: true });
    }
  }

  const listed = (provider: SubscriptionProvider, account: Stored): ListedAccount => ({
    ...account,
    provider,
  });
  const entryOf = (state: State, provider: SubscriptionProvider) => state.providers[provider];
  const find = (state: State, provider: SubscriptionProvider, id: string) =>
    entryOf(state, provider)?.accounts.find((account) => account.id === id);
  const requireAccount = (state: State, provider: SubscriptionProvider, id: string) => {
    const account = find(state, provider, id);
    if (account === undefined) throw new SubscriptionAccountNotFoundError();
    return account;
  };
  const providerState = (
    state: State,
    provider: SubscriptionProvider,
    entry: ProviderEntry | undefined,
  ): State => {
    const providers = { ...state.providers };
    if (entry === undefined) delete providers[provider];
    else providers[provider] = entry;
    return { version: 2, providers };
  };

  return {
    /** One consistent registry view for an account-panel read. */
    snapshot: () => read(),
    list: () => {
      const state = read();
      return Object.entries(state.providers).flatMap(([provider, entry]) =>
        entry.accounts.map((account) => listed(decodeProvider(provider), account)),
      );
    },
    active(provider: SubscriptionProvider) {
      const state = read();
      const entry = entryOf(state, provider);
      if (entry?.active === null || entry === undefined) return undefined;
      const account = find(state, provider, entry.active);
      return account === undefined ? undefined : listed(decodeProvider(provider), account);
    },
    hasProvider(provider: SubscriptionProvider) {
      return entryOf(read(), provider) !== undefined;
    },
    credentialDirectory(provider: SubscriptionProvider, id: string) {
      requireAccount(read(), provider, id);
      return directoryOf(provider, id);
    },
    credentialDirectoryFromSnapshot(snapshot: State, provider: SubscriptionProvider, id: string) {
      requireAccount(snapshot, provider, id);
      return directoryOf(provider, id);
    },
    directoryFor(provider: SubscriptionProvider, id: string) {
      decodeProvider(provider);
      decodeAccountId(id);
      return directoryOf(provider, id);
    },
    activeCredentialDirectories(): Readonly<Record<string, string | undefined>> {
      const state = read();
      return Object.fromEntries(
        Object.entries(state.providers).map(([provider, entry]) => [
          provider,
          entry.active === null ? undefined : directoryOf(provider, entry.active),
        ]),
      );
    },
    materializeDefault(provider: SubscriptionProvider) {
      decodeProvider(provider);
      const state = read();
      if (entryOf(state, provider) !== undefined) return false;
      save(
        providerState(state, provider, {
          active: "default",
          accounts: [{ id: "default", label: "Default" }],
        }),
      );
      return true;
    },
    add(provider: SubscriptionProvider, label: string) {
      decodeProvider(provider);
      const state = read();
      const existing = entryOf(state, provider);
      const account: Stored = {
        id: decodeAccountId(NodeCrypto.randomUUID()),
        label: decodeLabel(label.trim()),
        createdAt: DateTime.formatIso(DateTime.nowUnsafe()),
      };
      const directory = directoryOf(provider, account.id)!;
      NodeFS.mkdirSync(directory, { recursive: true, mode: 0o700 });
      try {
        save(
          providerState(state, provider, {
            active: existing?.active ?? null,
            accounts: [...(existing?.accounts ?? []), account],
          }),
        );
      } catch (error) {
        NodeFS.rmSync(directory, { recursive: true, force: true });
        throw error;
      }
      return listed(provider, account);
    },
    select(provider: SubscriptionProvider, id: string) {
      decodeProvider(provider);
      const state = read();
      const existing = entryOf(state, provider);
      if (existing === undefined && id !== "default") throw new SubscriptionAccountNotFoundError();
      const accounts = existing?.accounts ?? [{ id: "default", label: "Default" }];
      if (!accounts.some((account) => account.id === id))
        throw new SubscriptionAccountNotFoundError();
      save(providerState(state, provider, { active: id, accounts }));
    },
    rename(provider: SubscriptionProvider, id: string, label: string) {
      decodeProvider(provider);
      const state = read();
      const existing = entryOf(state, provider);
      if (existing === undefined && id !== "default") throw new SubscriptionAccountNotFoundError();
      const accounts = existing?.accounts ?? [{ id: "default", label: "Default" }];
      const target = accounts.find((account) => account.id === id);
      if (target === undefined) throw new SubscriptionAccountNotFoundError();
      const renamed = { ...target, label: decodeLabel(label.trim()) };
      save(
        providerState(state, provider, {
          active: existing?.active ?? (id === "default" ? "default" : null),
          accounts: accounts.map((account) => (account === target ? renamed : account)),
        }),
      );
    },
    remove(provider: SubscriptionProvider, id: string, replacement?: string) {
      decodeProvider(provider);
      if (id === "default") throw new SubscriptionAccountInvalidError();
      const state = read();
      const existing = entryOf(state, provider);
      const target = requireAccount(state, provider, id);
      const active = existing!.active;
      const accounts = existing!.accounts.filter((account) => account !== target);
      if (active === id && accounts.length > 0) {
        if (replacement === undefined) {
          throw new SubscriptionAccountInvalidError(
            "Select a replacement subscription account before removing the active account",
          );
        }
        if (replacement === id || !accounts.some((account) => account.id === replacement)) {
          throw new SubscriptionAccountInvalidError();
        }
      } else if (replacement !== undefined) {
        throw new SubscriptionAccountInvalidError();
      }
      const nextActive = active === id ? (replacement ?? null) : active;
      save(
        providerState(
          state,
          provider,
          accounts.length === 0 ? undefined : { active: nextActive, accounts },
        ),
      );
      const directory = directoryOf(provider, id);
      if (directory !== undefined) NodeFS.rmSync(directory, { recursive: true, force: true });
    },
  };
}
