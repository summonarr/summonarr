// The request queue's batch error (admin-request-list.tsx): a run that got no
// answer says so until the admin moves on. The refresh right after it shows the
// rows as decided (the route claims them before it pushes), and pruning them
// from the selection must not take the reason with it.
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { heldFetch, mountComponent, settle, unmountAll, type Node } from "./_component-harness.mts";

const group = (id: string, status = "PENDING") => ({
  groupKey: id, tmdbId: 1, title: id, mediaType: "MOVIE", posterUrl: null, releaseYear: null, ratings: null,
  onPlex: false, onJellyfin: false, aggregateStatus: status,
  requesters: [{ requestId: id, userId: "u", userWatchGrade: null, status, arrInstance: "", note: null, adminNote: null, createdAt: "2026-01-01T00:00:00Z", userName: "u", userEmail: "u@example.com", userDiscordId: null, userRequestCount: 1 }],
});
const NO_ANSWER = "shared.thread.networkError";

let http: ReturnType<typeof heldFetch>;
beforeEach(() => { http = heldFetch(); });
afterEach(async () => { http.restore(); await settle(); unmountAll(); });

function list(requests: unknown[]) {
  return mountComponent("components/admin/admin-request-list.tsx", "AdminRequestList", { requests, empty: "nothing here", page: 1, total: requests.length, pageSize: 20, statusFilter: "PENDING" }, {
    "@/hooks/use-live-events": { useLiveEvents: () => {} },
    "./request-actions": { RequestActions: "RequestActions" },
    "./arr-title/title-manager": { ManageTitleButton: "ManageTitleButton" },
    "@/components/requests/request-thread": { RequestThread: "RequestThread" },
    "@/components/media/ratings-bar": { RatingsBar: "RatingsBar" },
    "@/components/ui/design": { Chip: "Chip" },
    "./watch-grade": { WatchGradeChip: "WatchGradeChip" },
    "./open-in-arr": { OpenInArrLink: "OpenInArrLink", arrInstanceLabel: () => "" },
  });
}
type List = ReturnType<typeof list>;
const isBox = (n: Node) => n.type === "input" && n.props.type === "checkbox";
const tick = (ui: List, title: string) => (ui.get((n) => isBox(n) && n.props["aria-label"] === `adminQueue.list.selectTitle(${title})`).props.onChange as () => void)();
const tickAll = (ui: List) => (ui.all(isBox)[0].props.onChange as () => void)();
const click = (ui: List, label: string) => (ui.button(label).props.onClick as () => void)();

/** Approves everything selected; the proxy gives up with its own error page. */
async function approveUnanswered(ui: List) {
  click(ui, "adminQueue.list.approveN");
  click(ui, "adminQueue.list.confirmApprove");
  http.calls.at(-1)!.answer(undefined, 504); // an empty body: nothing of ours answered
  await settle();
  assert.ok(ui.text().includes(NO_ANSWER), "the bar says why");
}

test("a run that got no answer keeps its reason when the refreshed list comes back empty", async () => {
  const ui = list([group("a"), group("b")]);
  tickAll(ui);
  await approveUnanswered(ui);
  ui.setProps({ requests: [] });
  assert.ok(!ui.text().includes("adminQueue.list.selected"), "the selection is gone, and the bar with it");
  assert.ok(ui.text().includes("nothing here"));
  const alert = ui.get((n) => n.props.role === "alert");
  assert.equal(alert.text, NO_ANSWER);
});

test("it is also kept when the rows are still shown, as decided", async () => {
  const ui = list([group("a")]);
  tickAll(ui);
  await approveUnanswered(ui);
  ui.setProps({ requests: [group("a", "APPROVED")] });
  assert.equal(ui.get((n) => n.props.role === "alert").text, NO_ANSWER);
});

test("the next selection starts without the old error", async () => {
  const ui = list([group("a")]);
  tickAll(ui);
  await approveUnanswered(ui);
  ui.setProps({ requests: [group("c")] });
  ui.setProps({ requests: [] });
  ui.setProps({ requests: [group("c")] });
  assert.ok(ui.text().includes(NO_ANSWER));
  tick(ui, "c");
  ui.text(); // a state change made while rendering shows on the next pass here
  assert.ok(!ui.text().includes(NO_ANSWER));
});

test("an admin who empties the selection, or changes the filter, is done with the error", async () => {
  for (const empty of [
    (ui: List) => { click(ui, "shared.common.cancel"); click(ui, "adminQueue.list.clear"); },
    (ui: List) => tickAll(ui),
    (ui: List) => { tick(ui, "a"); tick(ui, "b"); },
    (ui: List) => ui.setProps({ typeFilter: "TV" }),
  ]) {
    const ui = list([group("a"), group("b")]);
    tickAll(ui);
    await approveUnanswered(ui);
    empty(ui);
    assert.ok(!ui.text().includes(NO_ANSWER), empty.toString());
  }
  const ui = list([group("a"), group("b")]);
  tickAll(ui);
  await approveUnanswered(ui);
  tick(ui, "a");
  assert.ok(ui.text().includes(NO_ANSWER), "one of two unticked: the error still concerns the other");
});
