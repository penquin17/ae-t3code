// @effect-diagnostics nodeBuiltinImport:off preferSchemaTaggedError:off
import {
  SubscriptionAccountsError,
  type SubscriptionSignInView,
} from "@t3tools/aetheria-contracts";
import type { AuthEvent, AuthPrompt } from "@earendil-works/pi-ai";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as NodeCrypto from "node:crypto";

import type { SubscriptionProvider } from "./subscriptionAccounts.ts";

type PromptView = NonNullable<Extract<SubscriptionSignInView, { state: "waiting" }>["prompt"]>;
type SignInView = SubscriptionSignInView;

export interface SignInInteraction {
  readonly signal: AbortSignal;
  prompt(prompt: AuthPrompt): Promise<string>;
  notify(event: AuthEvent): void;
}

export interface SignInTarget {
  readonly accountId: string;
  readonly provider: SubscriptionProvider;
  readonly agentDir: string;
}

interface PendingPrompt {
  readonly id: string;
  readonly resolve: (value: string) => void;
  readonly reject: (reason: SubscriptionAccountsError) => void;
  readonly signals: ReadonlyArray<AbortSignal>;
  readonly abortListener: () => void;
}

interface Session {
  view: SignInView;
  fiber?: Fiber.Fiber<void, never>;
  pending?: PendingPrompt;
}

const signInError = () => new SubscriptionAccountsError({ code: "SUBSCRIPTION_ACCOUNTS_INVALID" });
const isSubscriptionAccountsError = Schema.is(SubscriptionAccountsError);
const keyOf = (provider: string, accountId: string) => `${provider}\u0000${accountId}`;
const failedMessage = "Sign-in failed. Try again.";
const timedOutMessage = "Sign-in timed out";

class SignInFailed extends Data.TaggedError("SignInFailed")<{ readonly reason: string }> {}

/** Pi's own words for a failed login, first line only, with URL queries and long tokens removed so no code or secret is shown. */
export const failureReason = (error: unknown): string => {
  const raw = error instanceof Error ? error.message : "";
  const line = (raw.split("\n")[0] ?? "")
    .replace(/(https?:\/\/[^\s?#]+)[?#]\S*/g, "$1")
    .replace(/[A-Za-z0-9_\-+=]{32,}/g, "…")
    .trim()
    .slice(0, 200);
  return line === "" ? failedMessage : `Sign-in failed: ${line}`;
};

const promptViewOf = (id: string, prompt: AuthPrompt): PromptView => ({
  id,
  kind: prompt.type === "manual_code" ? "code" : prompt.type,
  message: prompt.message,
  ...(prompt.type === "select"
    ? {
        options: prompt.options.map(({ id: optionId, label, description }) => ({
          id: optionId,
          label,
          ...(description === undefined ? {} : { description }),
        })),
      }
    : prompt.placeholder === undefined
      ? {}
      : { placeholder: prompt.placeholder }),
});

const viewFromEvent = (current: SignInView, event: AuthEvent): SignInView => {
  if (current.state !== "waiting") return current;
  switch (event.type) {
    case "auth_url":
      return {
        ...current,
        url: event.url,
        ...(event.instructions === undefined ? {} : { instructions: event.instructions }),
      };
    case "device_code":
      return {
        ...current,
        deviceCode: { userCode: event.userCode, verificationUri: event.verificationUri },
      };
    case "progress":
    case "info":
      return { ...current, progress: event.message };
  }
};

/** Owns the server's in-memory sign-in attempts; login itself is an injected Pi API adapter. */
export const makeSubscriptionSignIn = (options: {
  readonly login: (target: SignInTarget, interaction: SignInInteraction) => Promise<unknown>;
  readonly onChange: () => void;
}) => {
  const sessions = new Map<string, Session>();

  const removePromptListeners = (pending: PendingPrompt) => {
    for (const signal of pending.signals)
      signal.removeEventListener("abort", pending.abortListener);
  };
  const stopPending = (pending: PendingPrompt | undefined) => {
    if (pending === undefined) return;
    removePromptListeners(pending);
    pending.reject(signInError());
  };
  const setSession = (key: string, session: Session | undefined) => {
    if (session === undefined) sessions.delete(key);
    else sessions.set(key, session);
    options.onChange();
  };

  const start = Effect.fn("SubscriptionSignIn.start")(function* (
    target: SignInTarget,
  ): Effect.fn.Return<void> {
    const key = keyOf(target.provider, target.accountId);
    const previous = sessions.get(key);
    if (previous !== undefined) {
      stopPending(previous.pending);
      if (previous.fiber !== undefined) yield* Fiber.interrupt(previous.fiber);
    }

    const session: Session = { view: { state: "waiting" } };
    const current = () => sessions.get(key) === session;
    const update = (view: SignInView) => {
      if (!current()) return;
      session.view = view;
      setSession(key, session);
    };
    const interactionFor = (signal: AbortSignal): SignInInteraction => ({
      signal,
      prompt: (prompt) =>
        new Promise<string>((resolve, reject) => {
          const signals =
            prompt.signal === undefined || prompt.signal === signal
              ? [signal]
              : [signal, prompt.signal];
          if (signals.some((candidate) => candidate.aborted)) {
            reject(signInError());
            return;
          }
          const id = NodeCrypto.randomUUID();
          const abortListener = () => {
            if (session.pending?.id !== id) return;
            removePromptListeners(session.pending);
            delete session.pending;
            if (session.view.state === "waiting") {
              const { prompt: _prompt, ...view } = session.view;
              session.view = view;
            }
            options.onChange();
            reject(signInError());
          };
          const pending: PendingPrompt = { id, resolve, reject, signals, abortListener };
          const view =
            session.view.state === "waiting"
              ? { ...session.view, prompt: promptViewOf(id, prompt) }
              : session.view;
          session.pending = pending;
          session.view = view;
          for (const candidate of signals)
            candidate.addEventListener("abort", abortListener, { once: true });
          setSession(key, session);
        }),
      notify: (event) => update(viewFromEvent(session.view, event)),
    });

    let failure = failedMessage;
    const attempt = Effect.tryPromise({
      try: (signal) => options.login(target, interactionFor(signal)),
      catch: (error) => new SignInFailed({ reason: failureReason(error) }),
    }).pipe(
      Effect.as("success" as const),
      Effect.catch((error) => {
        failure = error.reason;
        return Effect.logWarning("subscription sign-in failed", {
          provider: target.provider,
          reason: failure,
        }).pipe(Effect.as("failure" as const));
      }),
    );
    const timedOut = Effect.sleep(Duration.minutes(15)).pipe(Effect.as("timeout" as const));
    const running = Effect.race(attempt, timedOut).pipe(
      Effect.flatMap((result) =>
        Effect.sync(() => {
          if (!current() || session.view.state !== "waiting") return;
          if (result === "success") {
            stopPending(session.pending);
            setSession(key, undefined);
            return;
          }
          stopPending(session.pending);
          update({
            state: "failed",
            message: result === "timeout" ? timedOutMessage : failure,
          });
        }),
      ),
    );

    setSession(key, session);
    const fiber = yield* Effect.forkDetach(running);
    if (current()) session.fiber = fiber;
  });

  const answer = (input: {
    readonly provider: SubscriptionProvider;
    readonly accountId: string;
    readonly promptId: string;
    readonly value: string;
  }) =>
    Effect.try({
      try: () => {
        const session = sessions.get(keyOf(input.provider, input.accountId));
        if (
          session === undefined ||
          session.view.state !== "waiting" ||
          session.pending?.id !== input.promptId
        ) {
          throw signInError();
        }
        const pending = session.pending;
        removePromptListeners(pending);
        delete session.pending;
        const { prompt: _prompt, ...view } = session.view;
        session.view = view;
        pending.resolve(input.value);
        setSession(keyOf(input.provider, input.accountId), session);
      },
      catch: (error) => (isSubscriptionAccountsError(error) ? error : signInError()),
    });

  const cancel = Effect.fn("SubscriptionSignIn.cancel")(function* (
    provider: SubscriptionProvider,
    accountId: string,
  ): Effect.fn.Return<void> {
    const key = keyOf(provider, accountId);
    const session = sessions.get(key);
    if (session === undefined) return;
    stopPending(session.pending);
    if (session.fiber !== undefined) yield* Fiber.interrupt(session.fiber);
    setSession(key, undefined);
  });

  return {
    start,
    answer,
    cancel,
    view: (provider: SubscriptionProvider, accountId: string) =>
      sessions.get(keyOf(provider, accountId))?.view,
  };
};
