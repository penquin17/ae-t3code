// @effect-diagnostics nodeBuiltinImport:off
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
import * as Schema from "effect/Schema";

export type SubscriptionProvider = SubscriptionAccountProvider;
const Account = Schema.Struct({ id: AccountId, provider: Provider, label: Label });
const Store = Schema.Struct({
  accounts: Schema.Array(Account),
  active: Schema.Struct({
    anthropic: Schema.NullOr(AccountId),
    "openai-codex": Schema.NullOr(AccountId),
  }),
});
const decodeStore = Schema.decodeUnknownSync(Schema.fromJsonString(Store));
const decodeLabel = Schema.decodeUnknownSync(Label);
const providers = ["anthropic", "openai-codex"] as const;

type State = typeof Store.Type;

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
  const directoryOf = (account: typeof Account.Type) =>
    account.id === "default"
      ? defaultAgentDir
      : NodePath.join(stateRoot, "subscription-accounts", account.provider, account.id);
  function read(): State {
    let contents: string;
    try {
      contents = NodeFS.readFileSync(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return {
        accounts: providers.map((provider) => ({ id: "default", provider, label: "Default" })),
        active: { anthropic: "default", "openai-codex": "default" },
      };
    }
    const state = decodeStore(contents);
    if (
      new Set(state.accounts.map((account) => `${account.provider}:${account.id}`)).size !==
        state.accounts.length ||
      providers.some(
        (provider) =>
          state.active[provider] !== null &&
          !state.accounts.some(
            (account) => account.provider === provider && account.id === state.active[provider],
          ),
      )
    ) {
      throw new Error("Invalid subscription account registry");
    }
    return state;
  }

  function save(state: State) {
    NodeFS.mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
    const temp = `${file}.${NodeCrypto.randomUUID()}.tmp`;
    try {
      NodeFS.writeFileSync(temp, JSON.stringify(state), { mode: 0o600, flag: "wx" });
      NodeFS.renameSync(temp, file);
    } finally {
      NodeFS.rmSync(temp, { force: true });
    }
  }

  const find = (state: State, provider: SubscriptionProvider, id: string | null) =>
    state.accounts.find((account) => account.provider === provider && account.id === id);
  const requireAccount = (state: State, provider: SubscriptionProvider, id: string) => {
    const account = find(state, provider, id);
    if (!account) throw new Error("Unknown subscription account");
    return account;
  };

  return {
    list: () => read().accounts,
    active(provider: SubscriptionProvider) {
      const state = read();
      return find(state, provider, state.active[provider]);
    },
    credentialDirectory(provider: SubscriptionProvider, id: string) {
      return directoryOf(requireAccount(read(), provider, id));
    },
    activeCredentialDirectories(): Readonly<Record<SubscriptionProvider, string | undefined>> {
      const state = read();
      const activeDirectory = (provider: SubscriptionProvider) => {
        const account = find(state, provider, state.active[provider]);
        return account === undefined ? undefined : directoryOf(account);
      };
      return {
        anthropic: activeDirectory("anthropic"),
        "openai-codex": activeDirectory("openai-codex"),
      };
    },
    add(provider: SubscriptionProvider, label: string) {
      const state = read();
      const account = { id: NodeCrypto.randomUUID(), provider, label: decodeLabel(label.trim()) };
      NodeFS.mkdirSync(directoryOf(account)!, { recursive: true, mode: 0o700 });
      save({ ...state, accounts: [...state.accounts, account] });
      return account;
    },
    select(provider: SubscriptionProvider, id: string) {
      const state = read();
      requireAccount(state, provider, id);
      save({ ...state, active: { ...state.active, [provider]: id } });
    },
    rename(provider: SubscriptionProvider, id: string, label: string) {
      const state = read();
      const target = requireAccount(state, provider, id);
      const renamed = { ...target, label: decodeLabel(label.trim()) };
      save({
        ...state,
        accounts: state.accounts.map((account) => (account === target ? renamed : account)),
      });
    },
    remove(provider: SubscriptionProvider, id: string, replacement?: string) {
      const state = read();
      const target = requireAccount(state, provider, id);
      const accounts = state.accounts.filter((account) => account !== target);
      if (state.active[provider] !== id) {
        save({ ...state, accounts });
        return;
      }
      if (
        replacement !== undefined
          ? !find({ ...state, accounts }, provider, replacement)
          : accounts.some((account) => account.provider === provider)
      ) {
        throw new Error(
          "Select a replacement subscription account before removing the active account",
        );
      }
      save({ accounts, active: { ...state.active, [provider]: replacement ?? null } });
    },
  };
}
