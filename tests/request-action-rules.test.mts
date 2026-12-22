// The request queue row's rules (src/components/admin/request-action-rules.ts)
// and the admin sync buttons' result line (src/components/admin/sync-summary.ts).
// The components are .tsx the unit loader can't render; these are the pure
// decisions they make.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const rules = await import("../src/components/admin/request-action-rules.ts");
const { syncRunNote, SyncRunAnswer } = await import("../src/components/admin/sync-summary.ts");
const { check } = await import("../src/lib/validate.ts");
const { createTranslator } = await import("../src/lib/i18n/translate.ts");
const { CATALOGS } = await import("../src/lib/i18n/catalogs.ts");
const t = createTranslator("en", CATALOGS.en, CATALOGS.en);

test("a status the row doesn't know gets no decision controls", () => {
  for (const s of ["PENDING", "APPROVED", "DECLINED", "AVAILABLE"]) assert.equal(rules.parseRequestStatus(s), s);
  for (const s of ["", "approved", "PENDNG", "PROCESSING"]) assert.equal(rules.parseRequestStatus(s), null, s);
});

test("a decision's answer: no push failure keeps the optimistic status, a failed push drops it, an unanswered one keeps it", () => {
  assert.deepEqual(rules.decisionOutcome({}), { arrError: null, keepOptimistic: true });
  assert.deepEqual(rules.decisionOutcome({ arrError: null }), { arrError: null, keepOptimistic: true });
  assert.deepEqual(rules.decisionOutcome({ arrError: "Radarr refused" }), { arrError: "Radarr refused", keepOptimistic: false });
  assert.deepEqual(rules.decisionOutcome({ arrError: "no answer", pushOutcomeUnknown: true }), { arrError: "no answer", keepOptimistic: true });
  assert.deepEqual(rules.decisionOutcome({ arrError: "no answer", pushOutcomeUnknown: false }), { arrError: "no answer", keepOptimistic: false });
});

test("a refusal's arrError is read only when it is a non-empty string", () => {
  assert.equal(rules.arrErrorOf({ arrError: "Nothing missing" }), "Nothing missing");
  for (const body of [null, "x", [], {}, { arrError: "" }, { arrError: 3 }]) assert.equal(rules.arrErrorOf(body), null, JSON.stringify(body));
});

test("the answers the row reads are checked, not cast", () => {
  assert.ok(check(rules.DecisionAnswer, { id: "r1", status: "APPROVED", arrError: null }).ok, "the row's own fields pass and are dropped");
  assert.ok(check(rules.DecisionAnswer, { arrError: "x", arrPushOutcomeUnknown: true }).ok);
  assert.equal(check(rules.DecisionAnswer, { arrError: 5 }).ok, false);
  assert.ok(check(rules.QualityProfilesAnswer, { qualityProfiles: [{ id: 1, name: "HD" }], defaultId: null }).ok);
  assert.equal(check(rules.QualityProfilesAnswer, { qualityProfiles: [{ id: 1 }], defaultId: 1 }).ok, false, "a profile with no name");
  assert.equal(check(rules.QualityProfilesAnswer, { qualityProfiles: null, defaultId: 1 }).ok, false);
});

test("Sync now: a skip, a wind-down, per-server counts never summed, a degraded source named", () => {
  assert.deepEqual(syncRunNote({ skipped: true }, t), { text: t("adminQueue.sync.alreadyRunning"), isError: false });
  assert.deepEqual(syncRunNote({ windDown: true, error: "Stopped early" }, t), { text: "Stopped early", isError: true });
  assert.deepEqual(syncRunNote({ plexMarked: 2, jellyfinMarked: 1 }, t), { text: "Plex 2 · Jellyfin 1", isError: false });
  assert.deepEqual(
    syncRunNote({ plexMarked: 2, failedSources: ["jellyfin", "radarr"], skippedSources: [] }, t),
    { text: `Plex 2 · ${t("adminQueue.sync.sourceFailed", { name: "Jellyfin" })} · ${t("adminQueue.sync.sourceFailed", { name: "Radarr" })}`, isError: true },
  );
  assert.deepEqual(syncRunNote({ plexMarked: 4, skippedSources: ["jellyfin"] }, t), { text: "Plex 4", isError: false }, "an unconfigured server is left out");
  assert.deepEqual(syncRunNote({ skippedSources: ["plex", "jellyfin"] }, t), { text: t("adminQueue.sync.noServers"), isError: false });
  assert.ok(check(SyncRunAnswer, { skipped: true, reason: "sync already running" }).ok, "the skip answer");
});

test("the row shows the route's own reason for a refusal, and each call's busy state is its own", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/components/admin/request-actions.tsx", import.meta.url), "utf8");
  // fetchJson's error is the route's `message`, then its `error` (a 422 "not configured", a 409, a 429).
  const failure = readFileSync(new URL("../src/lib/client/fetch-failure-text.ts", import.meta.url), "utf8");
  assert.match(failure, /return res\.kind === "http" \|\| res\.kind === "invalid" \? res\.error : t\("shared\.thread\.networkError"\);/);
  assert.match(src, /const text = fetchFailureText\(outcome\.res, t\);\s*setArrError\(text\);/, "a decision");
  assert.match(src, /setArrError\(fetchFailureText\(res, t\)\);/, "a delete");
  // No shared loading slot: a reply finishing never re-enables a decision still out.
  assert.doesNotMatch(src, /useState<LoadingKind \| null>|setLoading\(null\)/);
  for (const kind of ["NOTE", "DELETE", "SEARCH", "RETRY"]) assert.ok(src.includes(`"${kind}"`), kind);
  assert.match(src, /function begin\(\): boolean \{\s*if \(action\.anyBusy\) return false;\s*setArrError\(null\);\s*setRetryOk\(false\);/, "every call starts from a clean line, one at a time");
  for (const head of ["async function saveReply(", "async function deleteRequest(", "async function updateStatus(", "async function patchRequestAction("]) {
    const at = src.indexOf(head);
    assert.match(src.slice(at, at + 400), /if \(!begin\(\)\) return/, `${head} clears the last failure first`);
  }
});

test("a row can aim its actions at every (status, instance) of its group, the representative first", () => {
  const r = (requestId: string, status: string, arrInstance: string) => ({ requestId, status, arrInstance, adminNote: null });
  // HD and 4K both approved, by three people: two targets, one per instance.
  const approved = [r("hd1", "APPROVED", ""), r("hd2", "APPROVED", ""), r("uhd", "APPROVED", "4k")];
  assert.deepEqual(rules.actionTargets(approved, "APPROVED").map((x) => x.requestId), ["hd1", "uhd"]);
  // The representative is the first request at the aggregate status, wherever it sits.
  const mixed = [r("d", "DECLINED", ""), r("a", "APPROVED", ""), r("a4", "APPROVED", "4k")];
  assert.deepEqual(rules.actionTargets(mixed, "APPROVED").map((x) => x.requestId), ["a", "d", "a4"]);
  // One target: nothing to choose between.
  assert.equal(rules.actionTargets([r("x", "PENDING", ""), r("y", "PENDING", "")], "PENDING").length, 1);
  assert.deepEqual(rules.actionTargets([], "PENDING"), []);
  // An aggregate no member carries falls back to the first request.
  assert.equal(rules.actionTargets([r("x", "PENDING", "")], "APPROVED")[0]?.requestId, "x");
});

test("a picked target holds only while the group still offers it", () => {
  const r = (requestId: string, status: string, arrInstance: string) => ({ requestId, status, arrInstance, adminNote: null });
  const targets = rules.actionTargets([r("hd", "APPROVED", ""), r("uhd", "APPROVED", "4k")], "APPROVED");
  assert.equal(rules.chosenActionTarget(targets, null)?.requestId, "hd");
  assert.equal(rules.chosenActionTarget(targets, "uhd")?.requestId, "uhd");
  assert.equal(rules.chosenActionTarget(targets, "gone")?.requestId, "hd", "a request that left the group is not acted on");
  assert.equal(rules.chosenActionTarget([], "x"), undefined);
});

test("the actions' mount key survives the admin's own approve changing the representative, and follows a pick", () => {
  const r = (requestId: string, status: string, arrInstance: string) => ({ requestId, status, arrInstance, adminNote: null });
  const keyOf = (requesters: ReturnType<typeof r>[], aggregate: string, chosen: string | null) =>
    rules.actionsMountKey(rules.actionTargets(requesters, aggregate), chosen);
  // An approved request beside a pending one, the newer first as the page
  // lists them. The pending one is the representative; approving it makes the
  // approved one the representative on the refresh the approve itself causes.
  // The key must not move, or the approve still out is aborted with its answer.
  for (const pendingInstance of ["4k", ""]) {
    const before = [r("a", "APPROVED", ""), r("b", "PENDING", pendingInstance)];
    const after = [r("a", "APPROVED", ""), r("b", "APPROVED", pendingInstance)];
    assert.equal(rules.chosenActionTarget(rules.actionTargets(before, "PENDING"), null)?.requestId, "b");
    assert.equal(rules.chosenActionTarget(rules.actionTargets(after, "APPROVED"), null)?.requestId, "a", "the aimed request did change");
    assert.equal(keyOf(before, "PENDING", null), keyOf(after, "APPROVED", null), `instance "${pendingInstance}"`);
  }
  // A pick is keyed by its request, representative or not, so it too stays
  // put through its own approve; picking another target starts clean.
  const before = [r("a", "APPROVED", ""), r("b", "PENDING", "4k")];
  const after = [r("a", "APPROVED", ""), r("b", "APPROVED", "4k")];
  assert.equal(keyOf(before, "PENDING", "b"), "b");
  assert.equal(keyOf(after, "APPROVED", "b"), "b");
  assert.notEqual(keyOf(before, "PENDING", "a"), keyOf(before, "PENDING", "b"));
  assert.notEqual(keyOf(before, "PENDING", "a"), keyOf(before, "PENDING", null));
  // A pick the group no longer offers is the representative again.
  assert.equal(keyOf(after, "APPROVED", "gone"), keyOf(after, "APPROVED", null));
});

test("the group's pending ids are used only while the aimed request is the PENDING one", () => {
  const pending = ["p1", "p2"];
  assert.deepEqual(rules.groupDecisionIds("PENDING", pending), pending);
  // A picked non-pending target acts on that one request.
  for (const status of ["DECLINED", "APPROVED", "AVAILABLE", "SOMETHING_ELSE"]) {
    assert.equal(rules.groupDecisionIds(status, pending), null, status);
  }
  // One pending request is not a group.
  assert.equal(rules.groupDecisionIds("PENDING", ["p1"]), null);
  assert.equal(rules.groupDecisionIds("PENDING", undefined), null);

  const src = (name: string) => readFileSync(new URL(`../src/components/admin/${name}`, import.meta.url), "utf8");
  const actions = src("request-actions.tsx");
  assert.match(actions, /const groupIds = groupDecisionIds\(currentStatus, groupPendingIds\);/);
  assert.doesNotMatch(actions, /groupPendingIds(\?)?\.length/, "no second rule for what a group is");
  assert.match(src("admin-request-list.tsx"), /groupPendingIds=\{target\.status === "PENDING" && pendingIds\.length > 1 \? pendingIds : undefined\}/);
});

test("Sync now runs as a background job: a skip, no answer or a gateway 502 is never a failed sync", async () => {
  const { syncJobNote } = await import("../src/components/admin/sync-summary.ts");
  assert.deepEqual(syncJobNote({ status: 200, data: { skipped: true, reason: "sync already running" } }, t),
    { text: t("adminQueue.sync.alreadyRunning"), isError: false, refresh: false });
  assert.deepEqual(syncJobNote({ status: 0, data: null }, t), { text: t("adminQueue.sync.noAnswer"), isError: false, refresh: false });
  assert.deepEqual(syncJobNote({ status: 502, data: null }, t), { text: t("adminQueue.sync.noAnswer"), isError: false, refresh: false });
  assert.deepEqual(syncJobNote({ status: 200, data: { plexMarked: 2, jellyfinMarked: 1 } }, t),
    { text: "Plex 2 · Jellyfin 1", isError: false, refresh: true });
  assert.deepEqual(syncJobNote({ status: 500, data: { error: "boom" } }, t), { text: "boom", isError: true, refresh: false });
  assert.equal(syncJobNote({ status: 500, data: null }, t).isError, true, "a thrown job's null 500 is the run's own failure");
  assert.equal(syncJobNote({ status: 200, data: "nope" }, t).isError, true);

  const src = readFileSync(new URL("../src/components/admin/request-sync-buttons.tsx", import.meta.url), "utf8");
  const button = src.slice(src.indexOf("export function SyncButton"), src.indexOf("export function SyncRolesButton"));
  assert.match(button, /runReplaceFileJob\(fetch, withBasePath\("\/api\/sync"\), \{\}, \{/);
  assert.match(button, /isAlive: \(\) => !signal\.aborted,/);
  assert.doesNotMatch(button, /fetchJson\(withBasePath\("\/api\/sync"\)/, "the button holds one request open past a proxy's limit again");
});

test("a profile picked after the row became a group is refused with a reason, and a group closes the picker", () => {
  const src = readFileSync(new URL("../src/components/admin/request-actions.tsx", import.meta.url), "utf8");
  const update = src.slice(src.indexOf("async function updateStatus("), src.indexOf("// Search and Re-push"));
  // Refused before anything is sent: the batch route has no profile override.
  const refuse = update.indexOf("if (override && groupIds) {");
  assert.ok(refuse !== -1, "an override with a group is refused");
  assert.match(update.slice(refuse), /^if \(override && groupIds\) \{\s*setArrError\(t\("adminQueue\.actions\.profileGroupChanged"\)\);\s*return false;\s*\}/);
  assert.ok(refuse < update.indexOf("action.run("), "before the PATCH");
  assert.match(src, /if \(forms\.pickerOpen && allowProfilePick\) \{\s*return \(\s*<ProfilePicker/);
  for (const loc of Object.keys(CATALOGS)) {
    assert.ok((CATALOGS as Record<string, Record<string, string>>)[loc]["adminQueue.actions.profileGroupChanged"], loc);
  }
});

test("a role sync that Discord partly refused is an error naming the count, never a clean run", async () => {
  const { roleSyncNote, RoleSyncAnswer } = await import("../src/components/admin/sync-summary.ts");
  // The route's own 200 for a bot that lost Manage Roles.
  const read = check(RoleSyncAnswer, { synced: 0, revoked: 0, failed: 12, skipped: 0 });
  assert.ok(read.ok);
  assert.deepEqual(roleSyncNote(read.value, t), { text: t("settings.form.discord.syncRolesFailed", { count: 12, synced: 0 }), isError: true });
  assert.deepEqual(roleSyncNote({ synced: 3, failed: 0 }, t), { text: t("adminQueue.sync.syncedUsers", { count: 3 }), isError: false });
  assert.deepEqual(roleSyncNote({ error: "no guild" }, t), { text: "no guild", isError: true });
});

test("a decision's message is kept by the list when its row may leave the status filter", () => {
  // Rolled back to PENDING, or left APPROVED with the push unanswered: the row
  // stays only under that status's own filter.
  assert.equal(rules.messageLeavesWithRow("PENDING", "push-failed"), false);
  assert.equal(rules.messageLeavesWithRow("DECLINED", "push-failed"), true);
  assert.equal(rules.messageLeavesWithRow("APPROVED", "push-unknown"), false);
  assert.equal(rules.messageLeavesWithRow("PENDING", "push-unknown"), true);
  assert.equal(rules.messageLeavesWithRow("PENDING", "no-answer"), true, "it may have gone through");
  assert.equal(rules.messageLeavesWithRow("PENDING", "refused"), false, "nothing moved");
  for (const result of ["push-failed", "push-unknown", "no-answer", "refused"] as const) {
    assert.equal(rules.messageLeavesWithRow(undefined, result), false, `no filter: ${result}`);
  }
});
