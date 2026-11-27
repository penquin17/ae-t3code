// Subscription-account RPC contracts: account metadata stays separate from credentials. The Backend drives
// Pi's own sign-in and relays its link and questions; providers are whatever Pi can sign in to, not a fixed list.
import * as Schema from "effect/Schema";

import { UsageReading } from "./providersOperations.ts";

const Text = (max: number) => Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(max));

/** A Pi provider id, such as `anthropic` or `openai-codex`. */
export const SubscriptionAccountProvider = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9._-]{0,63}$/),
);
export type SubscriptionAccountProvider = typeof SubscriptionAccountProvider.Type;

/** `default` is Pi's own login file; every other account is a UUID with a private login file. */
export const SubscriptionAccountId = Schema.String.check(
  Schema.isPattern(/^(default|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/),
);
export type SubscriptionAccountId = typeof SubscriptionAccountId.Type;

export const SubscriptionAccountLabel = Schema.String.check(
  Schema.isPattern(/^[^\u0000-\u001f\u007f]{1,80}$/),
);
export type SubscriptionAccountLabel = typeof SubscriptionAccountLabel.Type;

/** One question Pi asks during sign-in. `code` is a pasted code or redirect URL; `select` answers with an option id. */
export const SubscriptionSignInPrompt = Schema.Struct({
  id: Text(64),
  kind: Schema.Literals(["text", "secret", "select", "code"]),
  message: Text(500),
  placeholder: Schema.optionalKey(Text(200)),
  options: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: Text(100),
        label: Text(200),
        description: Schema.optionalKey(Text(500)),
      }),
    ),
  ),
});
export type SubscriptionSignInPrompt = typeof SubscriptionSignInPrompt.Type;

/** A running or failed sign-in. A finished one is gone: its account reads `ready`. */
export const SubscriptionSignInView = Schema.Union([
  Schema.Struct({
    state: Schema.Literal("waiting"),
    url: Schema.optionalKey(Text(4096)),
    instructions: Schema.optionalKey(Text(500)),
    deviceCode: Schema.optionalKey(
      Schema.Struct({ userCode: Text(100), verificationUri: Text(4096) }),
    ),
    progress: Schema.optionalKey(Text(500)),
    prompt: Schema.optionalKey(SubscriptionSignInPrompt),
  }),
  Schema.Struct({ state: Schema.Literal("failed"), message: Text(500) }),
]);
export type SubscriptionSignInView = typeof SubscriptionSignInView.Type;

export const SubscriptionAccountView = Schema.Struct({
  id: SubscriptionAccountId,
  label: SubscriptionAccountLabel,
  ready: Schema.Boolean,
  signIn: Schema.optionalKey(SubscriptionSignInView),
  /** Only the active account's usage is read. */
  reading: Schema.optionalKey(UsageReading),
});
export type SubscriptionAccountView = typeof SubscriptionAccountView.Type;

export const SubscriptionProviderView = Schema.Struct({
  id: SubscriptionAccountProvider,
  label: Text(100),
  /** Whether Aetheria can read this provider's usage at all. */
  hasUsage: Schema.Boolean,
  activeId: Schema.NullOr(SubscriptionAccountId),
  accounts: Schema.Array(SubscriptionAccountView),
});
export type SubscriptionProviderView = typeof SubscriptionProviderView.Type;

/** `refreshUsage` asks for live usage; otherwise a recent reading may be reused. */
export const SubscriptionAccountsReadPayload = Schema.Struct({
  refreshUsage: Schema.optionalKey(Schema.Boolean),
});
export type SubscriptionAccountsReadPayload = typeof SubscriptionAccountsReadPayload.Type;

/** `providers` holds those with at least one account; `addable` every provider Pi can sign in to. */
export const SubscriptionAccountsReadResult = Schema.Struct({
  providers: Schema.Array(SubscriptionProviderView),
  addable: Schema.Array(
    Schema.Struct({
      id: SubscriptionAccountProvider,
      label: Text(100),
      /** A provider Aetheria's own routes, usage and search use. */
      recommended: Schema.optionalKey(Schema.Boolean),
    }),
  ),
});
export type SubscriptionAccountsReadResult = typeof SubscriptionAccountsReadResult.Type;

const AccountReference = {
  provider: SubscriptionAccountProvider,
  id: SubscriptionAccountId,
};

export const SubscriptionAccountsChangePayload = Schema.Union([
  /** Creates the account and starts its sign-in. */
  Schema.Struct({
    action: Schema.Literal("add"),
    provider: SubscriptionAccountProvider,
    label: SubscriptionAccountLabel,
  }),
  Schema.Struct({
    action: Schema.Literal("rename"),
    ...AccountReference,
    label: SubscriptionAccountLabel,
  }),
  Schema.Struct({ action: Schema.Literal("select"), ...AccountReference }),
  /** Deletes a private account's login file; the default account's file is never deleted. */
  Schema.Struct({
    action: Schema.Literal("remove"),
    ...AccountReference,
    replacement: Schema.optionalKey(SubscriptionAccountId),
  }),
  /** Starts, or restarts, sign-in for an existing account. */
  Schema.Struct({ action: Schema.Literal("signIn"), ...AccountReference }),
  Schema.Struct({
    action: Schema.Literal("answer"),
    ...AccountReference,
    promptId: Text(64),
    value: Schema.String.check(Schema.isMaxLength(4096)),
  }),
  Schema.Struct({ action: Schema.Literal("cancelSignIn"), ...AccountReference }),
]);
export type SubscriptionAccountsChangePayload = typeof SubscriptionAccountsChangePayload.Type;

/** `accountId` names the account an `add` created. */
export const SubscriptionAccountsChangeResult = Schema.Struct({
  accountId: Schema.optionalKey(SubscriptionAccountId),
});
export type SubscriptionAccountsChangeResult = typeof SubscriptionAccountsChangeResult.Type;

/** The change stream: each element asks the client to read again; it carries no account data. */
export const SubscriptionAccountsChangesPayload = Schema.Struct({});
export type SubscriptionAccountsChangesPayload = typeof SubscriptionAccountsChangesPayload.Type;
export const SubscriptionAccountsChangeEvent = Schema.Struct({
  version: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type SubscriptionAccountsChangeEvent = typeof SubscriptionAccountsChangeEvent.Type;

/** Coarse RPC failures reveal neither paths nor credentials. */
export class SubscriptionAccountsError extends Schema.TaggedError<SubscriptionAccountsError>()(
  "SubscriptionAccountsError",
  {
    code: Schema.Literals([
      "SUBSCRIPTION_ACCOUNTS_NOT_AUTHORIZED",
      "SUBSCRIPTION_ACCOUNTS_DEVICE_REVOKED",
      "SUBSCRIPTION_ACCOUNTS_INVALID",
      "SUBSCRIPTION_ACCOUNTS_NOT_FOUND",
      "SUBSCRIPTION_ACCOUNTS_NOT_READY",
      "SUBSCRIPTION_ACCOUNTS_UNAVAILABLE",
    ]),
  },
) {}
