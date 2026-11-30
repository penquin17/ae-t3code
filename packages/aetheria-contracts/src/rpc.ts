// AETHERIA — the namespaced RPC group T3's WsRpcGroup joins (IP-3): read-only `composition.status` plus the M06 XC-18 methods, scoped by T3 (IP-20),
// served by Aetheria handlers (IP-22), with the actor always from the connection, never a payload; T3's `RpcScopeAuthorization` supplies the auth error.
// This file must not import `@t3tools/contracts`: that package joins this group, so an import back would be a package cycle.
import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";

import {
  ClientChildrenCancelTreePayload,
  ClientChildrenCancelTreeResult,
  ClientChildrenClosePayload,
  ClientChildrenCloseResult,
  ClientChildrenInterruptPayload,
  ClientChildrenInterruptResult,
  ClientChildrenListPayload,
  ClientChildrenListResult,
  ClientChildrenReportPayload,
  ClientChildrenReportResult,
} from "./childrenControlOperations.ts";
import { AetheriaCompositionStatus } from "./compositionStatus.ts";
import {
  ClientDeliverablesListPayload,
  ClientDeliverablesListResult,
  ClientOfferedPathsPayload,
  ClientOfferedPathsResult,
} from "./deliverablesOperations.ts";
import {
  GoalChangeEvent,
  GoalChangesPayload,
  GoalClearPayload,
  GoalClearResult,
  GoalPausePayload,
  GoalPauseResult,
  GoalProposePayload,
  GoalProposeResult,
  GoalRearmPayload,
  GoalRearmResult,
  GoalSnapshotPayload,
  GoalSnapshotResult,
  WorkflowCancelPayload,
  WorkflowCancelResult,
  WorkflowRunsPayload,
  WorkflowRunsResult,
} from "./goalsWorkflows.ts";
import {
  GroupsApplyPayload,
  GroupsApplyResult,
  GroupsReadPayload,
  GroupsReadResult,
} from "./groupsOperations.ts";
import { AetheriaInspectRpcGroup, INSPECT_CLIENT_METHODS } from "./inspectClient.ts";
import {
  AuthorizationGrantPayload,
  AuthorizationGrantResult,
  InteractionActionResult,
  InteractionsAnswerPayload,
  InteractionsCancelPayload,
  InteractionsChangeEvent,
  InteractionsChangesPayload,
  InteractionsClosePayload,
  InteractionsHoldPayload,
  InteractionsSnapshotPayload,
  InteractionsSnapshotResult,
  PlanDecidePayload,
  PlanModeGetPayload,
  PlanModeGetResult,
  PlanModeSetPayload,
  PlanModeSetResult,
  TasksGetPayload,
  TasksGetResult,
} from "./interactionOperations.ts";
import {
  ClientJobsKillPayload,
  ClientJobsKillResult,
  ClientJobsListPayload,
  ClientJobsListResult,
  ClientJobsOutboxListPayload,
  ClientJobsOutboxListResult,
  ClientJobsOutputPayload,
  ClientJobsOutputResult,
} from "./jobsOperations.ts";
import {
  RegionsReadPayload,
  RegionsReadResult,
  RegionsReportPayload,
  RegionsReportResult,
} from "./regionsOperations.ts";
import { ClientUsageReadPayload, ClientUsageReadResult } from "./usageOperations.ts";
import {
  SubscriptionAccountsChangeEvent,
  SubscriptionAccountsChangePayload,
  SubscriptionAccountsChangeResult,
  SubscriptionAccountsChangesPayload,
  SubscriptionAccountsError,
  SubscriptionAccountsReadPayload,
  SubscriptionAccountsReadResult,
} from "./subscriptionAccountOperations.ts";

export * from "./subscriptionAccountOperations.ts";
import {
  ApiKeysChangeEvent,
  ApiKeysChangePayload,
  ApiKeysChangeResult,
  ApiKeysChangesPayload,
  ApiKeysError,
  ApiKeysReadPayload,
  ApiKeysReadResult,
} from "./apiKeyOperations.ts";

export * from "./apiKeyOperations.ts";

export const AETHERIA_WS_METHODS = {
  compositionStatus: "aetheria.composition.status",
  interactionsSnapshot: "aetheria.interactions.snapshot",
  interactionsChanges: "aetheria.interactions.changes",
  planModeGet: "aetheria.planMode.get",
  tasksGet: "aetheria.tasks.get",
  interactionsAnswer: "aetheria.interactions.answer",
  interactionsCancel: "aetheria.interactions.cancel",
  interactionsHold: "aetheria.interactions.hold",
  interactionsClose: "aetheria.interactions.close",
  planDecide: "aetheria.plan.decide",
  planModeSet: "aetheria.planMode.set",
  authorizationGrant: "aetheria.authorization.grant",
  // M10 step 3 (R1): the user's tree Stop and per-child controls. `list` is a read; the other three need `orchestration:operate`.
  childrenCancelTree: "aetheria.children.cancelTree",
  childrenList: "aetheria.children.list",
  childrenInterrupt: "aetheria.children.interrupt",
  childrenClose: "aetheria.children.close",
  // M10 step 10: the stored report of one child (a read, `orchestration:read`).
  childrenReport: "aetheria.children.report",
  // M10 step 7 (D3): the session-group store. `read` is a read; `apply` (the five-operation union) needs `orchestration:operate`.
  groupsRead: "aetheria.groups.read",
  groupsApply: "aetheria.groups.apply",
  // M10 step 14 (D7, D11): a root's deliverable cards and its offered edit paths. Both are reads (`orchestration:read`); bytes come only from the download route, which needs `filesystem:read`.
  deliverablesList: "aetheria.deliverables.list",
  deliverablesOfferedPaths: "aetheria.deliverables.offeredPaths",
  // M10 step 18 (D14, XC-15/16): a root's jobs, one job's output at explicit offsets, its completion-outbox rows (reads, `orchestration:read`) and the user's kill (`orchestration:operate`).
  jobsList: "aetheria.jobs.list",
  jobsOutput: "aetheria.jobs.output",
  jobsOutboxList: "aetheria.jobs.outbox.list",
  jobsKill: "aetheria.jobs.kill",
  // M10 step 18 (D14, XC-11): the providers' usage and the route availability of a root's children (a read, `orchestration:read`).
  usageRead: "aetheria.usage.read",
  // Subscription accounts: read, change, and the change stream all use the providers-manage scope.
  subscriptionAccountsRead: "aetheria.subscriptionAccounts.read",
  subscriptionAccountsChange: "aetheria.subscriptionAccounts.change",
  subscriptionAccountsChanges: "aetheria.subscriptionAccounts.changes",
  // API keys: read, change, and the change stream all use the providers-manage scope.
  apiKeysRead: "aetheria.apiKeys.read",
  apiKeysChange: "aetheria.apiKeys.change",
  apiKeysChanges: "aetheria.apiKeys.changes",
  // M10 step 23 (D17, XC-19): the declared region registry. `report` replaces this client's mounted-region set; `read` returns this connection's own stored client. Both are `orchestration:read`: they change only the caller's own record.
  regionsReport: "aetheria.regions.report",
  regionsRead: "aetheria.regions.read",
  // M07 step 17 (D24, XC-23): a root's goal. `snapshot` and `changes` (a root/version-only push) are reads (`orchestration:read`); propose, pause, clear and the client-only rearm need `orchestration:operate`.
  goalSnapshot: "aetheria.goal.snapshot",
  goalChanges: "aetheria.goal.changes",
  goalPropose: "aetheria.goal.propose",
  goalPause: "aetheria.goal.pause",
  goalClear: "aetheria.goal.clear",
  goalRearm: "aetheria.goal.rearm",
  // M07 step 17 (D24, XC-23): a root's workflow runs (a read) and the user's cancel (`orchestration:operate`). Answers unavailable until the workflow Backend lands.
  workflowRuns: "aetheria.workflow.runs",
  workflowCancel: "aetheria.workflow.cancel",
  // M11 step 19 (C5, C6): the live page inspection carrier. `requests` streams the Backend's one query to the page viewing the thread; `reply` is the page's answer. Both `orchestration:read`; the browser gets no inspection authority.
  inspectRequests: INSPECT_CLIENT_METHODS.requests,
  inspectReply: INSPECT_CLIENT_METHODS.reply,
} as const;

/** The Backend is not attached or has not produced a status; the caller sees this instead of an invented value. */
export class AetheriaStatusUnavailableError extends Schema.TaggedError<AetheriaStatusUnavailableError>()(
  "AetheriaStatusUnavailableError",
  { message: Schema.String },
) {}

export const AetheriaCompositionStatusRpc = Rpc.make(AETHERIA_WS_METHODS.compositionStatus, {
  payload: Schema.Struct({}),
  success: AetheriaCompositionStatus,
  error: AetheriaStatusUnavailableError,
});

// Reads (`orchestration:read`). A failure is a coded value in the reply, never an empty success.
const AetheriaInteractionsSnapshotRpc = Rpc.make(AETHERIA_WS_METHODS.interactionsSnapshot, {
  payload: InteractionsSnapshotPayload,
  success: InteractionsSnapshotResult,
});
const AetheriaPlanModeGetRpc = Rpc.make(AETHERIA_WS_METHODS.planModeGet, {
  payload: PlanModeGetPayload,
  success: PlanModeGetResult,
});
const AetheriaTasksGetRpc = Rpc.make(AETHERIA_WS_METHODS.tasksGet, {
  payload: TasksGetPayload,
  success: TasksGetResult,
});

// The change stream (`orchestration:read`): each element prompts a fresh snapshot; it carries no record.
const AetheriaInteractionsChangesRpc = Rpc.make(AETHERIA_WS_METHODS.interactionsChanges, {
  payload: InteractionsChangesPayload,
  success: InteractionsChangeEvent,
  stream: true,
});

// The seven human actions (`orchestration:operate`), each replying with the updated record or a code.
const AetheriaInteractionsAnswerRpc = Rpc.make(AETHERIA_WS_METHODS.interactionsAnswer, {
  payload: InteractionsAnswerPayload,
  success: InteractionActionResult,
});
const AetheriaInteractionsCancelRpc = Rpc.make(AETHERIA_WS_METHODS.interactionsCancel, {
  payload: InteractionsCancelPayload,
  success: InteractionActionResult,
});
const AetheriaInteractionsHoldRpc = Rpc.make(AETHERIA_WS_METHODS.interactionsHold, {
  payload: InteractionsHoldPayload,
  success: InteractionActionResult,
});
const AetheriaInteractionsCloseRpc = Rpc.make(AETHERIA_WS_METHODS.interactionsClose, {
  payload: InteractionsClosePayload,
  success: InteractionActionResult,
});
const AetheriaPlanDecideRpc = Rpc.make(AETHERIA_WS_METHODS.planDecide, {
  payload: PlanDecidePayload,
  success: InteractionActionResult,
});
const AetheriaPlanModeSetRpc = Rpc.make(AETHERIA_WS_METHODS.planModeSet, {
  payload: PlanModeSetPayload,
  success: PlanModeSetResult,
});
const AetheriaAuthorizationGrantRpc = Rpc.make(AETHERIA_WS_METHODS.authorizationGrant, {
  payload: AuthorizationGrantPayload,
  success: AuthorizationGrantResult,
});

/**
 * The XC-18 methods as their own group. `AetheriaRpcGroup` merges it (M06 step 6), so T3's one join point (IP-3) carries both and T3's
 * exhaustive scope table, instrumentation map and handler map have a row for each method, the actor always coming from the connection.
 */
export const AetheriaInteractionRpcGroup = RpcGroup.make(
  AetheriaInteractionsSnapshotRpc,
  AetheriaInteractionsChangesRpc,
  AetheriaPlanModeGetRpc,
  AetheriaTasksGetRpc,
  AetheriaInteractionsAnswerRpc,
  AetheriaInteractionsCancelRpc,
  AetheriaInteractionsHoldRpc,
  AetheriaInteractionsCloseRpc,
  AetheriaPlanDecideRpc,
  AetheriaPlanModeSetRpc,
  AetheriaAuthorizationGrantRpc,
);

// The user's children controls (M10 step 3). Payloads name threads only; a failure is a coded value in the reply, never an empty success.
const AetheriaChildrenCancelTreeRpc = Rpc.make(AETHERIA_WS_METHODS.childrenCancelTree, {
  payload: ClientChildrenCancelTreePayload,
  success: ClientChildrenCancelTreeResult,
});
const AetheriaChildrenListRpc = Rpc.make(AETHERIA_WS_METHODS.childrenList, {
  payload: ClientChildrenListPayload,
  success: ClientChildrenListResult,
});
const AetheriaChildrenInterruptRpc = Rpc.make(AETHERIA_WS_METHODS.childrenInterrupt, {
  payload: ClientChildrenInterruptPayload,
  success: ClientChildrenInterruptResult,
});
const AetheriaChildrenCloseRpc = Rpc.make(AETHERIA_WS_METHODS.childrenClose, {
  payload: ClientChildrenClosePayload,
  success: ClientChildrenCloseResult,
});

const AetheriaChildrenReportRpc = Rpc.make(AETHERIA_WS_METHODS.childrenReport, {
  payload: ClientChildrenReportPayload,
  success: ClientChildrenReportResult,
});

export const AetheriaChildrenRpcGroup = RpcGroup.make(
  AetheriaChildrenCancelTreeRpc,
  AetheriaChildrenListRpc,
  AetheriaChildrenInterruptRpc,
  AetheriaChildrenCloseRpc,
  AetheriaChildrenReportRpc,
);

// The session-group store (M10 step 7). Payloads name sessions and a name only; a failure is a coded value in the reply, never an empty success.
const AetheriaGroupsReadRpc = Rpc.make(AETHERIA_WS_METHODS.groupsRead, {
  payload: GroupsReadPayload,
  success: GroupsReadResult,
});
const AetheriaGroupsApplyRpc = Rpc.make(AETHERIA_WS_METHODS.groupsApply, {
  payload: GroupsApplyPayload,
  success: GroupsApplyResult,
});

export const AetheriaGroupsRpcGroup = RpcGroup.make(AetheriaGroupsReadRpc, AetheriaGroupsApplyRpc);

// The deliverable cards and offered edit paths (M10 step 14). Payloads name a thread only; a failure is a coded value in the reply, never an empty success.
const AetheriaDeliverablesListRpc = Rpc.make(AETHERIA_WS_METHODS.deliverablesList, {
  payload: ClientDeliverablesListPayload,
  success: ClientDeliverablesListResult,
});
const AetheriaDeliverablesOfferedPathsRpc = Rpc.make(AETHERIA_WS_METHODS.deliverablesOfferedPaths, {
  payload: ClientOfferedPathsPayload,
  success: ClientOfferedPathsResult,
});

const AetheriaDeliverablesRpcGroup = RpcGroup.make(
  AetheriaDeliverablesListRpc,
  AetheriaDeliverablesOfferedPathsRpc,
);

// The jobs controls and the usage read (M10 step 18). Payloads name a root thread (and a job, and offsets) only; a failure is a coded value in the reply, never an empty success.
const AetheriaJobsListRpc = Rpc.make(AETHERIA_WS_METHODS.jobsList, {
  payload: ClientJobsListPayload,
  success: ClientJobsListResult,
});
const AetheriaJobsOutputRpc = Rpc.make(AETHERIA_WS_METHODS.jobsOutput, {
  payload: ClientJobsOutputPayload,
  success: ClientJobsOutputResult,
});
const AetheriaJobsOutboxListRpc = Rpc.make(AETHERIA_WS_METHODS.jobsOutboxList, {
  payload: ClientJobsOutboxListPayload,
  success: ClientJobsOutboxListResult,
});
const AetheriaJobsKillRpc = Rpc.make(AETHERIA_WS_METHODS.jobsKill, {
  payload: ClientJobsKillPayload,
  success: ClientJobsKillResult,
});
const AetheriaUsageReadRpc = Rpc.make(AETHERIA_WS_METHODS.usageRead, {
  payload: ClientUsageReadPayload,
  success: ClientUsageReadResult,
});

const AetheriaJobsRpcGroup = RpcGroup.make(
  AetheriaJobsListRpc,
  AetheriaJobsOutputRpc,
  AetheriaJobsOutboxListRpc,
  AetheriaJobsKillRpc,
);
const AetheriaUsageRpcGroup = RpcGroup.make(AetheriaUsageReadRpc);

// The declared region registry (M10 step 23). Payloads carry a client id, a sequence and the declared regions only; the principal comes from the connection and the viewed thread from T3's own subscription. A failure is a coded value in the reply.
// Strict at the wire: the contract says a strict decode refuses a principal, session, viewing or value field. A schema cannot carry that (Effect 4.1 reads no parse-options annotation on a schema), and the server decodes a payload
// with the options its Rpc carries, whose default drops an unknown key and accepts the rest (M10 slice-2 `regions-round-trip`). So both Rpcs name `onExcessProperty: "error"`: an unknown key at any depth is refused before
// the handler runs. The read's payload is an empty struct, which Effect passes through whole even under this option, so its own check (regionsOperations.ts) refuses any key: the read is exact-empty at the wire too (review 2, F5).
const STRICT_WIRE = { onExcessProperty: "error" } as const;
const AetheriaSubscriptionAccountsReadRpc = Rpc.make(AETHERIA_WS_METHODS.subscriptionAccountsRead, {
  payload: SubscriptionAccountsReadPayload,
  success: SubscriptionAccountsReadResult,
  error: SubscriptionAccountsError,
}).annotate(Rpc.ParseOptions, STRICT_WIRE);
const AetheriaSubscriptionAccountsChangeRpc = Rpc.make(
  AETHERIA_WS_METHODS.subscriptionAccountsChange,
  {
    payload: SubscriptionAccountsChangePayload,
    success: SubscriptionAccountsChangeResult,
    error: SubscriptionAccountsError,
  },
).annotate(Rpc.ParseOptions, STRICT_WIRE);
const AetheriaSubscriptionAccountsChangesRpc = Rpc.make(
  AETHERIA_WS_METHODS.subscriptionAccountsChanges,
  {
    payload: SubscriptionAccountsChangesPayload,
    success: SubscriptionAccountsChangeEvent,
    error: SubscriptionAccountsError,
    stream: true,
  },
).annotate(Rpc.ParseOptions, STRICT_WIRE);
const AetheriaSubscriptionAccountsRpcGroup = RpcGroup.make(
  AetheriaSubscriptionAccountsReadRpc,
  AetheriaSubscriptionAccountsChangeRpc,
  AetheriaSubscriptionAccountsChangesRpc,
);
const AetheriaApiKeysReadRpc = Rpc.make(AETHERIA_WS_METHODS.apiKeysRead, {
  payload: ApiKeysReadPayload,
  success: ApiKeysReadResult,
  error: ApiKeysError,
}).annotate(Rpc.ParseOptions, STRICT_WIRE);
const AetheriaApiKeysChangeRpc = Rpc.make(AETHERIA_WS_METHODS.apiKeysChange, {
  payload: ApiKeysChangePayload,
  success: ApiKeysChangeResult,
  error: ApiKeysError,
}).annotate(Rpc.ParseOptions, STRICT_WIRE);
const AetheriaApiKeysChangesRpc = Rpc.make(AETHERIA_WS_METHODS.apiKeysChanges, {
  payload: ApiKeysChangesPayload,
  success: ApiKeysChangeEvent,
  error: ApiKeysError,
  stream: true,
}).annotate(Rpc.ParseOptions, STRICT_WIRE);
const AetheriaApiKeysRpcGroup = RpcGroup.make(
  AetheriaApiKeysReadRpc,
  AetheriaApiKeysChangeRpc,
  AetheriaApiKeysChangesRpc,
);

const AetheriaRegionsReportRpc = Rpc.make(AETHERIA_WS_METHODS.regionsReport, {
  payload: RegionsReportPayload,
  success: RegionsReportResult,
}).annotate(Rpc.ParseOptions, STRICT_WIRE);
const AetheriaRegionsReadRpc = Rpc.make(AETHERIA_WS_METHODS.regionsRead, {
  payload: RegionsReadPayload,
  success: RegionsReadResult,
}).annotate(Rpc.ParseOptions, STRICT_WIRE);
export const AetheriaRegionsRpcGroup = RpcGroup.make(
  AetheriaRegionsReportRpc,
  AetheriaRegionsReadRpc,
);

// The goal strip and the workflow runs (M07 step 17, XC-23). Payloads name a root session and the goal reference only; the actor comes from the connection. A failure is a coded value in the reply, never an empty success.
// Strict at the wire (see STRICT_WIRE): a payload that names an actor, caller, scope, authority or an origin id outside `goal.rearm` is refused before the handler runs, not silently trimmed.
const AetheriaGoalSnapshotRpc = Rpc.make(AETHERIA_WS_METHODS.goalSnapshot, {
  payload: GoalSnapshotPayload,
  success: GoalSnapshotResult,
}).annotate(Rpc.ParseOptions, STRICT_WIRE);
const AetheriaGoalChangesRpc = Rpc.make(AETHERIA_WS_METHODS.goalChanges, {
  payload: GoalChangesPayload,
  success: GoalChangeEvent,
  stream: true,
}).annotate(Rpc.ParseOptions, STRICT_WIRE);
const AetheriaGoalProposeRpc = Rpc.make(AETHERIA_WS_METHODS.goalPropose, {
  payload: GoalProposePayload,
  success: GoalProposeResult,
}).annotate(Rpc.ParseOptions, STRICT_WIRE);
const AetheriaGoalPauseRpc = Rpc.make(AETHERIA_WS_METHODS.goalPause, {
  payload: GoalPausePayload,
  success: GoalPauseResult,
}).annotate(Rpc.ParseOptions, STRICT_WIRE);
const AetheriaGoalClearRpc = Rpc.make(AETHERIA_WS_METHODS.goalClear, {
  payload: GoalClearPayload,
  success: GoalClearResult,
}).annotate(Rpc.ParseOptions, STRICT_WIRE);
const AetheriaGoalRearmRpc = Rpc.make(AETHERIA_WS_METHODS.goalRearm, {
  payload: GoalRearmPayload,
  success: GoalRearmResult,
}).annotate(Rpc.ParseOptions, STRICT_WIRE);
const AetheriaWorkflowRunsRpc = Rpc.make(AETHERIA_WS_METHODS.workflowRuns, {
  payload: WorkflowRunsPayload,
  success: WorkflowRunsResult,
}).annotate(Rpc.ParseOptions, STRICT_WIRE);
const AetheriaWorkflowCancelRpc = Rpc.make(AETHERIA_WS_METHODS.workflowCancel, {
  payload: WorkflowCancelPayload,
  success: WorkflowCancelResult,
}).annotate(Rpc.ParseOptions, STRICT_WIRE);
const AetheriaGoalsRpcGroup = RpcGroup.make(
  AetheriaGoalSnapshotRpc,
  AetheriaGoalChangesRpc,
  AetheriaGoalProposeRpc,
  AetheriaGoalPauseRpc,
  AetheriaGoalClearRpc,
  AetheriaGoalRearmRpc,
  AetheriaWorkflowRunsRpc,
  AetheriaWorkflowCancelRpc,
);

export const AetheriaRpcGroup = RpcGroup.make(AetheriaCompositionStatusRpc)
  .merge(AetheriaInteractionRpcGroup)
  .merge(AetheriaChildrenRpcGroup)
  .merge(AetheriaGroupsRpcGroup)
  .merge(AetheriaDeliverablesRpcGroup)
  .merge(AetheriaJobsRpcGroup)
  .merge(AetheriaUsageRpcGroup)
  .merge(AetheriaSubscriptionAccountsRpcGroup)
  .merge(AetheriaApiKeysRpcGroup)
  .merge(AetheriaRegionsRpcGroup)
  .merge(AetheriaGoalsRpcGroup)
  .merge(AetheriaInspectRpcGroup);
