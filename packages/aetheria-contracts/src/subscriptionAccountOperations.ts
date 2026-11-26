// Subscription-account RPC contracts: account metadata stays separate from credentials; Pi owns the interactive sign-in flow.
import * as Schema from "effect/Schema";

import { UsageReading } from "./providersOperations.ts";

export const SubscriptionAccountProvider = Schema.Literals(["anthropic", "openai-codex"]);
export type SubscriptionAccountProvider = typeof SubscriptionAccountProvider.Type;

export const SubscriptionAccountId = Schema.String.check(
  Schema.isPattern(/^(default|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/),
);
export type SubscriptionAccountId = typeof SubscriptionAccountId.Type;

export const SubscriptionAccountLabel = Schema.String.check(
  Schema.isPattern(/^[^\u0000-\u001f\u007f]{1,80}$/),
);
export type SubscriptionAccountLabel = typeof SubscriptionAccountLabel.Type;

export const SubscriptionAccountView = Schema.Struct({
  id: SubscriptionAccountId,
  provider: SubscriptionAccountProvider,
  label: SubscriptionAccountLabel,
  active: Schema.Boolean,
  ready: Schema.Boolean,
  reading: Schema.optionalKey(UsageReading),
});
export type SubscriptionAccountView = typeof SubscriptionAccountView.Type;

/** The exact-empty request for the account-panel snapshot. */
export const SubscriptionAccountsReadPayload = Schema.Struct({}).check(
  Schema.makeFilter<object>(
    (payload) => Reflect.ownKeys(payload).length === 0 || "the read takes no field",
  ),
);
export type SubscriptionAccountsReadPayload = typeof SubscriptionAccountsReadPayload.Type;

/** The successful account-panel response is direct; an unavailable read is an RPC error. */
export const SubscriptionAccountsReadResult = Schema.Struct({
  accounts: Schema.Array(SubscriptionAccountView),
});
export type SubscriptionAccountsReadResult = typeof SubscriptionAccountsReadResult.Type;

const AccountReference = {
  provider: SubscriptionAccountProvider,
  id: SubscriptionAccountId,
};

export const SubscriptionAccountsChangePayload = Schema.Union([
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
  Schema.Struct({
    action: Schema.Literal("remove"),
    ...AccountReference,
    replacement: Schema.optionalKey(SubscriptionAccountId),
  }),
]);
export type SubscriptionAccountsChangePayload = typeof SubscriptionAccountsChangePayload.Type;

/** `signInCommand` is returned only after Add reserves a private profile directory. */
export const SubscriptionAccountsChangeResult = Schema.Struct({
  signInCommand: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
});
export type SubscriptionAccountsChangeResult = typeof SubscriptionAccountsChangeResult.Type;

/** Coarse RPC failures reveal neither paths nor account existence. */
export class SubscriptionAccountsError extends Schema.TaggedError<SubscriptionAccountsError>()(
  "SubscriptionAccountsError",
  {
    code: Schema.Literals([
      "SUBSCRIPTION_ACCOUNTS_NOT_AUTHORIZED",
      "SUBSCRIPTION_ACCOUNTS_DEVICE_REVOKED",
      "SUBSCRIPTION_ACCOUNTS_INVALID",
      "SUBSCRIPTION_ACCOUNTS_NOT_READY",
      "SUBSCRIPTION_ACCOUNTS_UNAVAILABLE",
    ]),
  },
) {}
