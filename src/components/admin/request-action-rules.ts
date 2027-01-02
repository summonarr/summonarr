// The request queue row's actions (request-actions.tsx): which controls a
// status gets, what a decision's answer leaves on screen, and the shapes of the
// answers it reads. Pure, no "use client", so the unit suite drives it
// (tests/request-action-rules.test.mts).
import { v } from "@/lib/validate";

export const REQUEST_STATUSES = ["PENDING", "APPROVED", "DECLINED", "AVAILABLE"] as const;
export type RequestStatus = (typeof REQUEST_STATUSES)[number];

/** The MediaType enum: Radarr for MOVIE, Sonarr for TV. */
export type RequestMediaType = "MOVIE" | "TV";

/**
 * The status as one the row knows how to act on, or null. The row is handed
 * the stored string; a status it doesn't know (a typo, a status added later)
 * must never fall through to the Approve/Decline buttons.
 */
export function parseRequestStatus(status: string): RequestStatus | null {
  return (REQUEST_STATUSES as readonly string[]).includes(status) ? (status as RequestStatus) : null;
}

/** A single request's PATCH answer: the row, plus what the Radarr/Sonarr push did. */
export const DecisionAnswer = v.object({
  arrError: v.optional(v.nullable(v.string())),
  arrPushOutcomeUnknown: v.optional(v.boolean()),
});

/** Search and Re-push answer the row with `arrError` set when the arr refused. */
export const ArrActionAnswer = v.object({ arrError: v.optional(v.nullable(v.string())) });

/** The approve-with-profile picker's list for one instance. */
export const QualityProfilesAnswer = v.object({
  qualityProfiles: v.array(v.object({ id: v.int(), name: v.string() })),
  defaultId: v.nullable(v.int()),
});

/**
 * What a decision's 200 leaves on screen: the push failure to show, and
 * whether the optimistic status stands.
 *
 * - No push failure: it stands (the refresh confirms it).
 * - A single request whose push FAILED was rolled back to PENDING server-side;
 *   its stored status never changes, so an optimistic APPROVED would mask the
 *   real PENDING row (Approve/Decline hidden, a Re-push the route refuses). It
 *   is dropped. A push that got NO answer leaves the request APPROVED — the
 *   arr may have the title — so it stands.
 * - A group (the batch route) names its definite failures in `failed`; each is
 *   PENDING again, and a group shows its lowest status, so the row is PENDING
 *   for the members left. It is dropped, and the batch route only ever claims
 *   PENDING rows, so a Decline from there never touches the approved members.
 */
export function decisionOutcome(answer: {
  arrError?: string | null;
  /** The single route's `arrPushOutcomeUnknown`; a group's answer has no such flag. */
  pushOutcomeUnknown?: boolean;
}): { arrError: string | null; keepOptimistic: boolean } {
  const arrError = answer.arrError ? answer.arrError : null;
  return { arrError, keepOptimistic: arrError === null || answer.pushOutcomeUnknown === true };
}

/** What a decision left to say, for the list to keep when the row itself goes. */
export interface DecisionMessage {
  /**
   * - `push-failed`: approved, the push failed, rolled back to PENDING.
   * - `push-unknown`: approved, the push got no answer; stays APPROVED.
   * - `no-answer`: the decision itself got none; it may have gone through.
   * - `refused`: the route said no; nothing moved.
   */
  result: "push-failed" | "push-unknown" | "no-answer" | "refused";
  /** The line the row shows; null when it shows none. */
  text: string | null;
  /** A group's requests whose push got no answer; the row names none of them. */
  outcomeUnknownIds: readonly string[];
}

/**
 * Whether the row (and the message under its buttons) may leave the list with
 * this result: under a status filter it only stays while it still matches.
 * After no answer the status isn't known, so any filter may drop it.
 */
export function messageLeavesWithRow(statusFilter: string | undefined, result: DecisionMessage["result"]): boolean {
  if (!statusFilter || result === "refused") return false;
  if (result === "no-answer") return true;
  return statusFilter !== (result === "push-failed" ? "PENDING" : "APPROVED");
}

/** `arrError` from a refusal's body (Search and Re-push answer one on a 4xx too), else null. */
export function arrErrorOf(body: unknown): string | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const value = (body as { arrError?: unknown }).arrError;
  return typeof value === "string" && value ? value : null;
}

/** The fields of a group's request that the row's actions are aimed with. */
export interface ActionTarget {
  requestId: string;
  status: string;
  /** "" = the default instance. */
  arrInstance: string;
  adminNote: string | null;
}

/**
 * The requests a title's row can aim its actions at: one per distinct
 * (status, instance) among the group's requests, the representative first.
 *
 * The row shows ONE set of controls. They used to act only on the
 * representative — the first request whose status is the group's aggregate —
 * so a second APPROVED request on another instance (HD and 4K both approved,
 * the 4K push failed) could not be re-pushed or inspected, and a DECLINED one
 * beside an APPROVED one could only be reached through the status filter.
 * Requests that share status AND instance are one target: Why?, Search,
 * Re-push and Pick release act on the title on that instance, whoever asked.
 */
export function actionTargets<T extends ActionTarget>(requesters: readonly T[], aggregateStatus: string): T[] {
  const representative = requesters.find((r) => r.status === aggregateStatus) ?? requesters[0];
  if (!representative) return [];
  const seen = new Set<string>();
  const out: T[] = [];
  for (const r of [representative, ...requesters]) {
    const key = `${r.status}|${r.arrInstance}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out;
}

/**
 * The target the admin picked, while the group still offers it; otherwise the
 * representative (the first). A pick outlives a list refresh only by its
 * request id — once that request left the group or stopped being a distinct
 * target, the row is back on its default. Undefined only for an empty list.
 */
export function chosenActionTarget<T extends ActionTarget>(targets: readonly T[], chosenId: string | null): T | undefined {
  return targets.find((r) => r.requestId === chosenId) ?? targets[0];
}

/**
 * The React key the row mounts its actions under: the picked request's id
 * while that pick is in effect, else one shared key for "the representative".
 *
 * The actions' own call state — the request in flight, the Radarr/Sonarr
 * answer, the optimistic status — must outlive a change of representative,
 * because the admin's own approve causes one: approving the pending request of
 * a title that also has an approved one makes the approved one the
 * representative on the next refresh, and a key that followed the request
 * would remount mid-approve, abort the call and drop a failed push's message.
 * A pick is by request id, so its key follows the request. What must NOT
 * outlive the aimed request (an open delete confirm, a reply draft, the
 * decline form) is keyed by the request inside the actions themselves.
 */
export function actionsMountKey<T extends ActionTarget>(targets: readonly T[], chosenId: string | null): string {
  return chosenId !== null && targets.some((r) => r.requestId === chosenId) ? chosenId : "representative";
}

/**
 * The requests a decision or reply on the row goes to as a GROUP, or null when
 * it goes to the aimed request alone.
 *
 * The group is the title's PENDING requests, and it is only the row's subject
 * while the aimed target is itself PENDING. A picked DECLINED or APPROVED
 * target acts on that one request: Re-approve must not approve (and push) the
 * other requesters' pending requests while the declined one stays declined,
 * and a reply typed for it must not overwrite theirs.
 */
export function groupDecisionIds(targetStatus: string, groupPendingIds: readonly string[] | undefined): readonly string[] | null {
  if (targetStatus !== "PENDING") return null;
  return groupPendingIds && groupPendingIds.length > 1 ? groupPendingIds : null;
}
