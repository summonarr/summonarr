// Admin cards, driven: what an answer that comes late, never comes, or follows
// someone else's change does to what the admin sees.
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { heldFetch, mountComponent, settle, unmountAll } from "./_component-harness.mts";

let net: ReturnType<typeof heldFetch>;
beforeEach(() => { net = heldFetch(); });
afterEach(() => { unmountAll(); net.restore(); });

type Mounted = ReturnType<typeof mountComponent>;
const press = (c: Mounted, label: string) => { void (c.button(label).props.onClick as () => unknown)(); };

// ── scheduled jobs ───────────────────────────────────────────────────────────

const job = { name: "Ratings", description: "", endpoint: "/api/sync/ratings", interval: "1d", lastRun: null, lastDuration: null, lastStatus: null, runsLastHour: 0, runsLastHourCapped: false };

test("Run: a proxy that gave up is 'no answer', a route's own failure is a failed run", async () => {
  const html = "<html>A timeout occurred</html>";
  for (const [status, body, noAnswer] of [
    [524, html, true], [504, html, true], [502, "", true],
    [500, "", false], [502, '{"error":"upstream down"}', false],
  ] as const) {
    globalThis.fetch = (async () => new Response(body, { status })) as typeof fetch;
    const table = mountComponent("components/settings/cron-job-table.tsx", "CronJobTable", { jobs: [job] });
    press(table, "settings.cron.run");
    await settle();
    assert.equal(table.text().includes("settings.cron.noAnswer"), noAnswer, `${status} ${body}`);
    assert.equal(table.text().includes("settings.cron.error"), !noAnswer, `${status} ${body}`);
  }
});

// ── notification channels ────────────────────────────────────────────────────

const channel = (id: string) => ({
  id, kind: "ntfy", name: id, enabled: true, events: [], hasSecret: false, configValid: true, lastStatus: null, lastError: null,
  createdAt: "2026-01-01T00:00:00.000Z", config: { url: "https://ntfy.sh", topic: "t", priority: 3 },
});

async function channels(): Promise<Mounted> {
  const manager = mountComponent("components/settings/notification-agents-manager.tsx", "NotificationAgentsManager", { featureEnabled: true });
  net.calls[0].answer({ agents: [channel("A"), channel("B")] });
  await settle();
  return manager;
}
const editButtons = (m: Mounted) => m.all((el) => el.type === "Button" && el.props.children === "settings.form.agents.edit");
const openName = (m: Mounted) => m.all((el) => el.props.value === "A" || el.props.value === "B")[0]?.props.value;

test("Channels: while a save is out its form can't be cancelled or replaced", async () => {
  const manager = await channels();
  (editButtons(manager)[0].props.onClick as () => void)();
  assert.equal(openName(manager), "A");
  void (manager.get((el) => el.type === "form").props.onSubmit as (e: unknown) => unknown)({ preventDefault() {} });
  assert.equal(manager.button("settings.form.common.cancel").props.disabled, true);
  assert.deepEqual(editButtons(manager).map((b) => b.props.disabled), [true, true]);

  net.calls.at(-1)!.answer({ error: "refused" }, 400);
  await settle();
  assert.ok(manager.text().includes("refused"), "the failure shows in the form it is about");
  assert.equal(manager.button("settings.form.common.cancel").props.disabled, false);
  assert.deepEqual(editButtons(manager).map((b) => b.props.disabled), [false, false]);
});

test("Channels: a delete that answers late leaves another channel's form open", async () => {
  const manager = await channels();
  (editButtons(manager)[0].props.onClick as () => void)();
  (manager.all((el) => el.props["aria-label"] === "settings.form.agents.delete")[0].props.onClick as () => void)();
  (manager.all((el) => el.type === "button" && el.props.autoFocus === true)[0].props.onClick as () => void)();
  const del = net.calls.at(-1)!;
  assert.equal(del.init.method, "DELETE");
  (editButtons(manager)[1].props.onClick as () => void)();
  assert.equal(openName(manager), "B");
  del.answer({ ok: true });
  await settle();
  assert.equal(openName(manager), "B");
});

// ── TRaSH settings ───────────────────────────────────────────────────────────

const on = { enabled: true, syncCustomFormats: true, syncCustomFormatGroups: true, syncQualityProfiles: true, syncNaming: true, syncQualitySizes: true };
const switches = (c: Mounted) => c.all((el) => el.type === "input").map((el) => el.props.checked);

test("TRaSH settings: a switch someone else puts back shows, though it is the value the page loaded with", async () => {
  const card = mountComponent("components/admin/trash-guides/sync-settings-card.tsx", "SyncSettingsCard", { initialSettings: on });
  const formats = card.all((el) => el.type === "input")[1];
  (formats.props.onChange as (e: unknown) => void)({ target: { checked: false } });
  net.calls[0].answer({ ok: true });
  await settle();
  assert.equal(switches(card)[1], false);
  assert.equal(card.refreshes.length, 1, "the page is read again after a save");
  card.setProps({ initialSettings: { ...on, syncCustomFormats: false } });
  assert.equal(switches(card)[1], false);
  card.setProps({ initialSettings: { ...on } });
  assert.equal(switches(card)[1], true);
});

test("TRaSH settings: a sync skipped because TRaSH is off reads the page again too", async () => {
  const card = mountComponent("components/admin/trash-guides/sync-settings-card.tsx", "SyncSettingsCard", { initialSettings: on });
  press(card, "trash.sync.syncNow");
  net.calls[0].answer({ skipped: true, reason: "TRaSH Guides disabled" });
  await settle();
  assert.equal(switches(card)[0], false);
  assert.equal(card.refreshes.length, 1);
});
