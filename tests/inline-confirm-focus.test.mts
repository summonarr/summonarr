// More of what tests/admin-inline-form-focus.test.mts pins: an inline confirm
// or form that takes the place of the button which opened it hands keyboard
// focus back as it closes, and an action that removes its own row or button
// leaves focus on something that stays. Same harness: no DOM, so a ref is
// called by hand with a stand-in element.
import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { heldFetch, mountComponent, settle, unmountAll, type Node } from "./_component-harness.mts";

const g = globalThis as { document?: unknown };
const body = { name: "body" };
const elsewhere = { name: "a control the user moved to" };
let page: { activeElement: unknown; body: unknown };
let http: ReturnType<typeof heldFetch>;
beforeEach(() => {
  page = { activeElement: body, body };
  g.document = page;
  http = heldFetch();
});
afterEach(async () => { http.restore(); await settle(); unmountAll(); mock.timers.reset(); delete g.document; });

type Mounted = ReturnType<typeof mountComponent>;
/** Whether this element's ref takes focus as React attaches it on this render. */
function takesFocus(el: Node): boolean {
  let focused = false;
  assert.equal(typeof el.props.ref, "function", "the element has a ref");
  (el.props.ref as (e: unknown) => void)({ focus: () => { focused = true; } });
  return focused;
}
const click = (el: Node) => (el.props.onClick as () => void)();
const labelled = (label: string) => (n: Node) => n.props["aria-label"] === label;
const answer = async (json: unknown, status = 200) => { http.calls.at(-1)!.answer(json, status); await settle(); };
/** Attaches a stand-in for a form the component closes; whether it holds focus is up to the test. */
function attachForm(ui: Mounted, holdsFocus: boolean): void {
  (ui.get((n) => n.type === "form").props.ref as { current: unknown }).current = { contains: () => holdsFocus };
}
const UI = {
  "@/components/ui/input": { Input: "Input" },
  "@/components/ui/label": { Label: "Label" },
  "@/components/ui/switch": { Switch: "Switch" },
  "@/components/ui/badge": { Badge: "Badge" },
  "@/components/ui/styled-select": { StyledSelect: "select" },
  "@/components/ui/design": {
    Chip: "Chip", EmptyState: "EmptyState",
    SectionHeader: ({ title, right }: { title?: unknown; right?: unknown }) => ({ type: "div", props: { children: [title, right] } }),
  },
};

// ── the hook ─────────────────────────────────────────────────────────────────

test("returnToIfLost counts a closing form's own focus as lost, and never takes it from anywhere else", () => {
  const field = { name: "the closing form's field" };
  const form = { contains: (el: unknown) => el === field };
  let hook: { returnToIfLost: (key: string, leaving?: unknown) => void; refFor: (key: string) => unknown };
  const ui = mountComponent("hooks/use-focus-return.ts", (exports) => () => {
    hook = (exports.useFocusReturn as () => typeof hook)();
    return { type: "button", props: { ref: hook.refFor("trigger") } };
  }, {});
  const landsWith = (active: unknown, leaving?: unknown) => {
    page.activeElement = active;
    hook.returnToIfLost("trigger", leaving);
    return takesFocus(ui.get((n) => n.type === "button"));
  };
  assert.equal(landsWith(body), true);
  assert.equal(landsWith(field, form), true);
  assert.equal(landsWith(field, null), false);
  assert.equal(landsWith(elsewhere, form), false);
  page.activeElement = body;
  hook!.returnToIfLost("a button not back yet");
  page.activeElement = elsewhere;
  hook!.returnToIfLost("trigger");
  let late = false;
  (hook!.refFor("a button not back yet") as (e: unknown) => void)({ focus: () => { late = true; } });
  assert.equal(late, false, "a return still waiting is dropped once the user has moved on");
});

// ── profile ──────────────────────────────────────────────────────────────────

const device = (id: string) => ({
  id, sessionId: id, deviceType: "desktop", deviceLabel: null, ipAddress: id,
  createdAt: new Date(0), lastSeenAt: new Date(0), expiresAt: new Date(0), isCurrent: false,
});

test("a signed-in device: Cancel and a refusal return to its button, a sign-out moves to the count line", async () => {
  const ui = mountComponent("components/profile/auth-sessions.tsx", "AuthSessions", { sessions: [device("a"), device("b")] }, UI);
  const trash = (id: string) => ui.get(labelled(`profile.sessions.revokeNamedFrom(profile.sessions.device.desktop/${id})`));
  const count = () => ui.get((n) => n.type === "p" && n.props.tabIndex === -1);
  const cancel = () => click(ui.get(labelled("profile.sessions.cancelRevoke")));
  assert.equal(takesFocus(trash("a")), false, "nothing moves on a plain render");
  click(trash("b"));
  assert.equal(ui.get(labelled("profile.sessions.confirmRevoke")).props.autoFocus, true);
  cancel();
  assert.equal(takesFocus(trash("a")), false);
  assert.equal(takesFocus(trash("b")), true);

  const revoke = (id: string) => { click(trash(id)); click(ui.get(labelled("profile.sessions.confirmRevoke"))); };
  revoke("a");
  await answer({ error: "no" }, 500);
  assert.equal(takesFocus(trash("a")), true);
  revoke("a");
  await answer({ ok: true });
  assert.equal(takesFocus(count()), true);
  revoke("b");
  page.activeElement = elsewhere;
  await answer({ ok: true });
  assert.equal(takesFocus(count()), false, "the user had moved on");
});

test("a device's password prompt: Cancel returns to its button, and an accepted password moves to the count line", async () => {
  const ui = mountComponent("components/profile/auth-sessions.tsx", "AuthSessions", { sessions: [device("a")] }, UI);
  const trash = () => ui.get((n) => String(n.props["aria-label"]).startsWith("profile.sessions.revokeNamed"));
  const ask = async () => {
    click(trash());
    click(ui.get(labelled("profile.sessions.confirmRevoke")));
    await answer({ error: "invalid-password", message: "confirm" }, 401);
  };
  await ask();
  assert.equal(ui.get((n) => n.type === "Input").props.autoFocus, true);
  click(ui.get(labelled("profile.sessions.cancelRevoke")));
  assert.equal(takesFocus(trash()), true);
  await ask();
  attachForm(ui, true);
  page.activeElement = { name: "the password field" };
  (ui.get((n) => n.type === "Input").props.onChange as (e: unknown) => void)({ target: { value: "pw" } });
  (ui.get((n) => n.type === "form").props.onSubmit as (e: unknown) => void)({ preventDefault() {} });
  await answer({ ok: true });
  assert.equal(takesFocus(ui.get((n) => n.type === "p")), true);
});

test("the calendar feed: each Cancel returns to its own button, and turning it off moves to Create", async () => {
  const ui = mountComponent("components/profile/calendar-feed.tsx", "CalendarFeed", { enabled: true, createdAt: null, canSubscribeAll: false }, UI);
  const generate = () => ui.button("profile.calendar.generateNew");
  const turnOff = () => ui.button("profile.calendar.turnOff");
  const cancel = () => click(ui.button("profile.common.cancel"));
  click(generate());
  assert.equal(generate().props.autoFocus, true, "the confirm takes focus");
  cancel();
  assert.equal(takesFocus(turnOff()), false);
  assert.equal(takesFocus(generate()), true);
  click(generate());
  click(generate());
  await answer({ error: "no" }, 500);
  assert.equal(takesFocus(generate()), true);
  click(turnOff());
  cancel();
  assert.equal(takesFocus(turnOff()), true);
  click(turnOff());
  click(ui.button("profile.calendar.turnOffFeed"));
  await answer({ error: "no" }, 500);
  assert.equal(takesFocus(turnOff()), true);
  click(turnOff());
  click(ui.button("profile.calendar.turnOffFeed"));
  await answer({ ok: true });
  assert.equal(takesFocus(ui.button("profile.calendar.create")), true);
});

test("the calendar feed with the feature off: turning it off moves to the line that says so", async () => {
  const ui = mountComponent("components/profile/calendar-feed.tsx", "CalendarFeed", { enabled: true, createdAt: null, canSubscribeAll: false, revokeOnly: true }, UI);
  click(ui.button("profile.calendar.turnOff"));
  click(ui.button("profile.calendar.turnOffFeed"));
  await answer({ ok: true });
  assert.equal(takesFocus(ui.get((n) => n.type === "p")), true);
});

const KEY = { id: "k1", name: "Laptop", createdAt: "2026-01-01T00:00:00.000Z", lastUsedAt: null, backedUp: false };
const MFA_ON = { enabled: true, totpEnabled: true, passkeys: [KEY], recoveryCodesRemaining: 5, webauthnAvailable: true };
const twoFactor = () => mountComponent("components/profile/two-factor.tsx", "TwoFactorSettings", { initial: MFA_ON, required: false }, UI);
const mfaStatus = (ui: Mounted) => ui.get((n) => n.type === "p" && n.props.tabIndex === -1);

test("two-factor: Cancel on Turn off, Remove, Rename and passkey Remove each returns to the button that asked", () => {
  const ui = twoFactor();
  const cancel = () => click(ui.button("profile.common.cancel"));
  const disable = () => ui.button("profile.mfa.disable");
  click(disable());
  assert.equal(ui.button("profile.common.cancel").props.autoFocus, true);
  cancel();
  assert.equal(takesFocus(disable()), true);
  const remove = () => ui.button("profile.common.remove");
  click(remove());
  assert.equal(remove().props.autoFocus, true);
  cancel();
  assert.equal(takesFocus(remove()), true);
  const rename = () => ui.button("profile.mfa.passkey.rename");
  click(rename());
  assert.equal(ui.get((n) => n.type === "Input" && n.props.autoFocus === true).props.value, "Laptop");
  cancel();
  assert.equal(takesFocus(rename()), true);
  const removeKey = () => ui.all((n) => typeof n.props["aria-label"] === "string" && n.props["aria-label"].includes("Laptop") && n.type === "Button").at(-1)!;
  click(removeKey());
  cancel();
  assert.equal(takesFocus(removeKey()), true);
});

test("two-factor: setting up an app moves to its code field, and Cancel and saved recovery codes move on", async () => {
  const off = { enabled: false, totpEnabled: false, passkeys: [], recoveryCodesRemaining: 0, webauthnAvailable: true };
  const ui = mountComponent("components/profile/two-factor.tsx", "TwoFactorSettings", { initial: off, required: false }, UI);
  const fill = (el: Node, value: string) => (el.props.onChange as (e: unknown) => void)({ target: { value } });
  const start = () => ui.button("profile.mfa.totp.setup");
  const codeField = () => ui.get((n) => n.type === "Input" && n.props.autoComplete === "one-time-code");
  const setUp = async () => {
    fill(ui.get((n) => n.props.id === "mfa-password"), "pw");
    click(start());
    await settle();
    await answer({ secret: "ABCDEFGH", otpauthUri: "otpauth://totp/x?secret=ABCDEFGH" });
  };
  await setUp();
  assert.equal(takesFocus(codeField()), true);
  click(ui.button("profile.common.cancel"));
  assert.equal(takesFocus(start()), true);
  await setUp();
  fill(codeField(), "123456");
  (ui.get((n) => n.type === "form").props.onSubmit as (e: unknown) => void)({ preventDefault() {} });
  await answer({ recoveryCodes: ["one", "two"] });
  await answer({ ...off, enabled: true, totpEnabled: true, recoveryCodesRemaining: 2 });
  assert.equal(takesFocus(ui.get((n) => n.props.role === "region")), true, "the codes to save");
  click(ui.button("profile.mfa.codes.saved"));
  assert.equal(takesFocus(mfaStatus(ui)), true);
});

test("two-factor: a refused Turn off returns to its confirm button, an accepted one moves to the status line", async () => {
  const ui = twoFactor();
  const type = (id: string, value: string) =>
    (ui.get((n) => n.props.id === id).props.onChange as (e: unknown) => void)({ target: { value } });
  const confirm = () => ui.button("profile.calendar.turnOff");
  click(ui.button("profile.mfa.disable"));
  const submit = async (json: unknown, status: number) => {
    type("mfa-password", "pw");
    if (ui.all((n) => n.props.id === "mfa-stepup-code").length > 0) {
      const field = ui.get((n) => n.props.id === "mfa-stepup-code");
      (field.props.onChange as (e: unknown) => void)({ target: { value: "123456" } });
    }
    click(confirm());
    await settle();
    await answer(json, status);
  };
  await submit({ error: "wrong" }, 403);
  assert.equal(takesFocus(confirm()), true);
  await submit({ ok: true }, 200);
  await answer({ enabled: false, totpEnabled: false, passkeys: [], recoveryCodesRemaining: 0, webauthnAvailable: true });
  assert.equal(takesFocus(mfaStatus(ui)), true);
});

test("the notification address: Cancel and a failed removal return to Remove, a removal moves to the field", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const PREFS = new Proxy({}, { get: () => true });
  const ui = mountComponent("components/profile/notification-prefs.tsx", "NotificationPrefs", {
    emailEnabled: true, discordLinked: false, managesIssues: false, isJellyfin: true, notificationEmail: "me@example.com", prefs: PREFS,
  }, { ...UI, "@/components/settings/ui/setting-row": { SettingRow: "SettingRow" } });
  const remove = () => ui.button("profile.common.remove");
  const ask = async () => { click(remove()); await answer({ error: "invalid-password", message: "confirm" }, 401); };
  const submit = async (json: unknown, status: number) => {
    attachForm(ui, true);
    page.activeElement = { name: "the password field" };
    (ui.get((n) => n.type === "Input" && n.props.type === "password").props.onChange as (e: unknown) => void)({ target: { value: "pw" } });
    (ui.get((n) => n.type === "form").props.onSubmit as (e: unknown) => void)({ preventDefault() {} });
    await answer(json, status);
  };
  await ask();
  assert.equal(ui.get((n) => n.type === "Input" && n.props.type === "password").props.autoFocus, true);
  click(ui.button("profile.common.cancel"));
  assert.equal(takesFocus(remove()), true);
  await ask();
  await submit({ error: "no" }, 500);
  assert.equal(takesFocus(remove()), true);
  await ask();
  const held = globalThis.fetch;
  globalThis.fetch = () => Promise.reject(new TypeError("no connection"));
  await submit(null, 200);
  globalThis.fetch = held;
  assert.equal(takesFocus(remove()), true, "no connection closes the prompt too");

  const field = () => ui.get((n) => n.props.id === "notificationEmail");
  (field().props.onChange as (e: unknown) => void)({ target: { value: "new@example.com" } });
  click(ui.button("profile.notifications.sendVerification"));
  await answer({ error: "invalid-password", message: "confirm" }, 401);
  await submit({ ok: true }, 200);
  assert.equal(takesFocus(field()), true, "a sent verification closes the prompt too");
  await ask();
  await submit({ ok: true }, 200);
  assert.equal(takesFocus(ui.get((n) => n.props.id === "notificationEmail")), true);
});

test("linking Discord: the password prompt's Cancel returns to Generate and to Send code", async () => {
  const ui = mountComponent("components/discord-link-ui.tsx", "DiscordLinkSection", { linkedDiscordId: null }, UI);
  const refused = () => answer({ error: "invalid-password", message: "confirm" }, 401);
  const generate = () => ui.get((n) => n.type === "Button" && n.props.children !== undefined && JSON.stringify(n.props.children).includes("profile.discord.generate"));
  click(generate());
  await answer({ error: "no" }, 500);
  assert.equal(takesFocus(generate()), true);
  // Focus is in the password prompt from here, not on <body>.
  page.activeElement = { name: "the prompt" };
  click(generate());
  await refused();
  click(ui.button("profile.common.cancel"));
  assert.equal(takesFocus(generate()), true);

  const send = () => ui.button("profile.discord.sendCode");
  (ui.get(labelled("profile.discord.userIdLabel")).props.onChange as (e: unknown) => void)({ target: { value: "123456789012345678" } });
  click(send());
  await refused();
  click(ui.button("profile.common.cancel"));
  assert.equal(takesFocus(send()), true);
  page.activeElement = body;
  click(send());
  await answer({ error: "no" }, 500);
  assert.equal(takesFocus(send()), true);
  click(send());
  await answer({ ok: true });
  assert.equal(takesFocus(ui.get(labelled("profile.discord.codeLabel"))), true, "the code field is the next step");
  click(ui.button("profile.common.back"));
  assert.equal(takesFocus(send()), true);

  click(send());
  await answer({ ok: true });
  (ui.get(labelled("profile.discord.codeLabel")).props.onChange as (e: unknown) => void)({ target: { value: "A1B2C3D4E5F6" } });
  const verify = () => ui.button("profile.discord.verifyLink");
  click(verify());
  await answer({ error: "no" }, 400);
  assert.equal(takesFocus(verify()), true);
  click(verify());
  await answer({ ok: true, migrated: 0 });
  assert.equal(takesFocus(ui.get((n) => n.type === "div" && n.props.tabIndex === -1)), true, "the linked line");
});

// ── notifications page ───────────────────────────────────────────────────────

const note = (id: string) => ({
  id, type: "OTHER", title: id, body: "", tmdbId: null, mediaType: null, posterPath: null, readAt: null, createdAt: "2026-01-01T00:00:00.000Z",
});
function inbox(ids: string[]): Mounted {
  const items = ids.map(note);
  const store = { items, total: ids.length, hasOlder: false, readAllGen: 0, reload: async () => {}, markAllReadConfirmed: async () => true };
  return mountComponent("components/notifications/notification-list.tsx", "NotificationList", { initialItems: items, initialTotal: ids.length }, {
    "@/components/notifications/notification-store": (actual) => ({ ...actual(), useNotifications: () => store }),
    "@/components/ui/design": { EmptyState: "EmptyState" },
  });
}

test("notifications: removing a row moves to the next one's button, the last to the one before, an only one to the list", () => {
  const ui = inbox(["n1", "n2", "n3"]);
  const removes = () => ui.all((n) => n.type !== "a" && String(n.props["aria-label"]).startsWith("personal.notifications.remove"));
  click(removes()[1]);
  assert.deepEqual(removes().map(takesFocus), [false, true], "n3 took n2's place");
  click(removes()[1]);
  assert.deepEqual(removes().map(takesFocus), [true]);
  click(removes()[0]);
  assert.equal(takesFocus(ui.get((n) => n.props.tabIndex === -1)), true);
});

test("notifications: marking one read moves to its row, marking all read to the list", () => {
  const ui = inbox(["n1", "n2"]);
  const rows = () => ui.all((n) => typeof n.props.href === "string");
  click(ui.all(labelled("personal.notifications.markRead"))[1]);
  assert.deepEqual(rows().map(takesFocus), [false, true]);
  click(ui.button("personal.notifications.markAllRead"));
  assert.equal(takesFocus(ui.get((n) => n.props.tabIndex === -1)), true);
});

test("notifications: Clear all's Cancel returns to it, and a clear moves to the list", () => {
  const ui = inbox(["n1", "n2"]);
  const clear = () => ui.button("personal.notifications.clearAll");
  click(clear());
  click(ui.button("personal.common.cancel"));
  assert.equal(takesFocus(clear()), true);
  click(clear());
  click(ui.get((n) => n.props.autoFocus === true));
  assert.equal(takesFocus(ui.get((n) => n.props.tabIndex === -1)), true);
});

// ── media pages ──────────────────────────────────────────────────────────────

test("the request button: every panel's Cancel returns to its opener, a filed request moves to View request", async () => {
  const ui = mountComponent("components/media/request-button.tsx", "RequestButton", {
    tmdbId: 1, mediaType: "MOVIE", title: "T", plexAvailable: false, jellyfinAvailable: false, arrPending: false, canRequestOnBehalf: true, requestToken: "page",
  }, { ...UI, "@/components/ui/toast": { useToast: () => ({ toast: () => {} }) } });
  const cancel = () => click(ui.button("request.cancel"));
  for (const label of ["request.requestMovie", "request.addNote", "request.requestForUserEllipsis"]) {
    assert.equal(takesFocus(ui.button(label)), false);
    click(ui.button(label));
    assert.ok(ui.all((n) => n.props.autoFocus === true).length > 0, `${label}: its panel takes focus`);
    cancel();
    assert.equal(takesFocus(ui.button(label)), true, label);
  }
  const send = async (json: unknown, status: number) => {
    click(ui.button("request.requestMovie"));
    click(ui.button("request.confirm"));
    await answer(json, status);
  };
  await send({ error: "quota" }, 500);
  assert.equal(takesFocus(ui.button("request.requestMovie")), true);
  await send({ id: "r1" }, 201);
  assert.equal(takesFocus(ui.get((n) => n.props.href === "/requests")), true);
});

test("requesting for someone else only: the panel's Cancel returns to the button that opened it", async () => {
  const ui = mountComponent("components/media/request-button.tsx", "RequestButton", {
    tmdbId: 1, mediaType: "MOVIE", title: "T", plexAvailable: true, jellyfinAvailable: false, arrPending: false, canRequestOnBehalf: true, requestToken: "page",
  }, { ...UI, "@/components/ui/toast": { useToast: () => ({ toast: () => {} }) } });
  const open = () => ui.button("request.requestForUserEllipsis");
  click(open());
  click(ui.button("request.cancel"));
  assert.equal(takesFocus(open()), true);
});

// ── admin ────────────────────────────────────────────────────────────────────

test("an issue's claim: Cancel and a finished takeover return to the claim button", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const ui = mountComponent("components/admin/issue-claim-button.tsx", "IssueClaimButton", { issueId: "i1", claimedBy: "other", claimerName: "Sam", currentUserId: "me" });
  const takeOver = () => ui.button("adminQueue.claim.takeOver");
  click(takeOver());
  click(ui.get(labelled("adminQueue.claim.cancelAria")));
  assert.equal(takesFocus(takeOver()), true);
  click(takeOver());
  click(ui.get((n) => n.props.autoFocus === true));
  assert.equal(takesFocus(takeOver()), false, "not while it is disabled");
  await answer({ claimedBy: "me" });
  assert.equal(takesFocus(ui.button("adminQueue.claim.release")), true);
});

test("an issue: Resolve and Delete take focus and hand it back, a landed change moves to the card's actions", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const ui = mountComponent("components/admin/issue-actions.tsx", "IssueActions", { issueId: "i1", currentStatus: "OPEN", mediaType: "MOVIE", scope: "FULL", seasonNumber: null, episodeNumber: null }, {
    ...UI,
    "@/components/ui/dialog": new Proxy({}, { get: (_t, name) => String(name) }),
    "@/components/admin/arr-title/manage-title-button": { ManageTitleButton: "ManageTitleButton" },
    "@/components/admin/issue-fix-options": { IssueFixOptions: "IssueFixOptions" },
  });
  const root = () => ui.get((n) => n.props.tabIndex === -1);
  const resolve = () => ui.button("adminQueue.issueActions.resolve");
  const remove = () => ui.get(labelled("adminQueue.issueActions.deleteIssue"));
  const confirmDelete = () => ui.button("adminQueue.actions.delete");
  const cancel = () => click(ui.button("shared.common.cancel"));
  click(resolve());
  assert.equal(ui.get((n) => n.type === "input").props.autoFocus, true);
  cancel();
  assert.equal(takesFocus(resolve()), true);
  click(remove());
  assert.equal(ui.button("shared.common.cancel").props.autoFocus, true);
  cancel();
  assert.equal(takesFocus(remove()), true);
  click(remove());
  click(confirmDelete());
  await answer({ error: "no" }, 500);
  assert.equal(takesFocus(remove()), true);
  click(remove());
  click(confirmDelete());
  await answer({ ok: true });
  assert.equal(takesFocus(root()), true);
  mock.timers.tick(60_000);

  click(resolve());
  attachForm(ui, true);
  page.activeElement = { name: "the resolution field" };
  (ui.get((n) => n.type === "form").props.onSubmit as (e: unknown) => void)({ preventDefault() {} });
  await answer({ ok: true });
  assert.equal(takesFocus(root()), true);
});

test("watch sync: a pair's Cancel returns to the button that asked, and a removed pair moves to the list's heading", async () => {
  const account = (id: string) => ({ id, username: id, server: "s", active: true });
  const overview = {
    pairs: [{ id: "p1", enabled: true, direction: "both", syncProgress: false, plex: account("plex"), jellyfin: account("jf"), historyReadTo: null, jellyfinReadTo: null, lastRunAt: null, lastResult: null }],
    plexUsers: [], jellyfinUsers: [], suggestions: [], run: { running: false, startedAt: null, pairId: null },
  };
  const ui = mountComponent("components/admin/watch-sync-panel.tsx", "WatchSyncPanel", {}, UI);
  await answer(overview);
  const ask = (kind: "rescan" | "remove") => (kind === "rescan"
    ? ui.button("adminManage.watchSync.rescan")
    : ui.get((n) => n.type === "Button" && /remove/i.test(String(n.props["aria-label"] ?? ""))));
  const cancel = () => click(ui.button("adminManage.common.cancel"));
  for (const kind of ["rescan", "remove"] as const) {
    click(ask(kind));
    cancel();
    assert.equal(takesFocus(ask(kind)), true, kind);
  }
  click(ask("rescan"));
  click(ui.get((n) => n.props.autoFocus === true));
  await answer({ error: "busy" }, 409);
  await settle();
  assert.equal(takesFocus(ask("rescan")), true);
  const heading = () => ui.get((n) => n.type === "span" && n.props.tabIndex === -1);
  click(ui.button("adminManage.watchSync.fullSync"));
  click(ui.get((n) => n.props.autoFocus === true));
  assert.equal(takesFocus(heading()), true, "its button is off for the whole run");
  await answer({ error: "busy" }, 409);
  await answer(overview);
  click(ask("remove"));
  click(ui.get((n) => n.props.autoFocus === true));
  http.calls.at(-1)!.answer({ ok: true });
  await settle();
  await answer({ ...overview, pairs: [] });
  assert.equal(takesFocus(heading()), true);
});

test("a user's sessions: Cancel returns to the row or to Revoke all, a revoke moves to the dialog's title", async () => {
  const ui = mountComponent("components/admin/user-modals/sessions-modal.tsx", "SessionsModal", { u: { id: "u1", name: "Sam", email: "s@example.com" }, onClose: () => {} }, {
    ...UI, "@/hooks/use-modal-a11y": { useModalA11y: () => {} },
  });
  const iso = "2026-01-01T00:00:00.000Z";
  await answer(["a", "b"].map((id) => ({ id, sessionId: id, deviceType: "desktop", deviceLabel: null, ipAddress: id, createdAt: iso, lastSeenAt: iso, expiresAt: iso })));
  const asks = () => ui.all((n) => (n.type === "button" || n.type === "Button") && typeof n.props.ref === "function");
  assert.equal(asks().length, 3, "two rows and Revoke all");
  const cancel = () => click(ui.all((n) => (n.type === "button" || n.type === "Button") && /cancel/i.test(String(n.props["aria-label"] ?? "") + JSON.stringify(n.props.children ?? "")))[0]);
  for (const i of [1, 2]) {
    click(asks()[i]);
    cancel();
    assert.deepEqual(asks().map(takesFocus), [0, 1, 2].map((k) => k === i));
  }
  click(asks()[0]);
  click(ui.get((n) => n.props.autoFocus === true));
  await answer({ error: "no" }, 500);
  assert.deepEqual(asks().map(takesFocus), [true, false, false]);
  click(asks()[0]);
  click(ui.get((n) => n.props.autoFocus === true));
  await answer({ ok: true });
  assert.equal(takesFocus(ui.get((n) => n.type === "h3")), true);
  const revokeAll = async (json: unknown, status: number) => {
    click(asks().at(-1)!);
    click(ui.get((n) => n.props.autoFocus === true));
    await answer(json, status);
  };
  await revokeAll({ error: "no" }, 500);
  assert.equal(takesFocus(asks().at(-1)!), true);
  await revokeAll({ ok: true }, 200);
  assert.equal(takesFocus(ui.get((n) => n.type === "h3")), true);
});

test("resetting permissions: the confirm takes focus, and both answers hand it back", () => {
  const ui = mountComponent("components/admin/user-modals/permissions-modal.tsx", "PermissionsModal", {
    u: { id: "u1", name: "Sam", email: "s@example.com", role: "USER", permissions: "0", instanceGrants: null, mediaServerGrants: null }, onClose: () => {},
  }, { ...UI, "@/hooks/use-modal-a11y": { useModalA11y: () => {} } });
  const reset = () => ui.button("adminManage.perm.reset.toPreset");
  click(reset());
  const confirm = ui.button("adminManage.perm.reset.button");
  assert.equal(confirm.props.autoFocus, true);
  click(ui.button("adminManage.common.cancel"));
  assert.equal(takesFocus(reset()), true);
  click(reset());
  click(ui.button("adminManage.perm.reset.button"));
  assert.equal(takesFocus(reset()), true);
});

const HEALTH = {
  webhookBase: "http://summonarr:3000",
  instances: [{ service: "radarr", slug: "", name: "", reachable: true, error: null, version: "5", checks: [], webhook: { state: "missing", missingEvents: [] } }],
};
test("webhook setup: the form takes focus, Cancel returns to Set up, a setup moves to the instance's name", async () => {
  const ui = mountComponent("components/admin/arr-health-panel.tsx", "ArrHealthPanel", { variant: "webhooks" }, {
    ...UI, "@/components/admin/use-arr-snapshot": { useArrSnapshot: () => ({ staleAt: null, markLive: () => {} }) },
    "@/components/admin/arr-snapshot-note": { ArrSnapshotNote: "ArrSnapshotNote" },
  });
  await answer(HEALTH);
  const setup = () => ui.button("adminManage.arrHealth.setup");
  click(setup());
  assert.equal(ui.get((n) => n.type === "Input").props.autoFocus, true);
  click(ui.button("shared.common.cancel"));
  assert.equal(takesFocus(setup()), true);
  click(setup());
  attachForm(ui, true);
  page.activeElement = { name: "the address field" };
  (ui.get((n) => n.type === "form").props.onSubmit as (e: unknown) => void)({ preventDefault() {} });
  await answer({ outcome: "created" });
  assert.equal(takesFocus(ui.get((n) => n.type === "span" && n.props.tabIndex === -1)), true);
});

test("a Prowlarr indexer's switch: Cancel returns to that switch, going ahead moves to the row", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const indexer = {
    id: 1, name: "Ix", implementation: null, protocol: "usenet", priority: null, enableRss: true, enableAutomaticSearch: true, enableInteractiveSearch: true,
    supportsRss: true, supportsSearch: true, tags: [], managedByProwlarr: true,
  };
  const report = { instances: [{ service: "radarr", slug: "", name: "" }], errors: [], results: [{ service: "radarr", instance: "", indexers: [indexer], downloadClients: [] }] };
  const ui = mountComponent("components/admin/arr-system-providers.tsx", "ProvidersTab", {}, {
    ...UI, "./arr-system-parts": (actual) => ({ ...actual(), useReport: () => ({ report, loading: false, error: "", load: async () => true, staleAt: null }) }),
    "@/components/admin/use-arr-snapshot": { useArrSnapshot: () => ({ staleAt: null, markLive: () => {} }) },
  });
  const switches = () => ui.all((n) => n.type === "Switch");
  const flip = () => (switches()[1].props.onCheckedChange as (v: boolean) => void)(false);
  flip();
  click(ui.button("adminArr.common.cancel"));
  assert.deepEqual(switches().map(takesFocus), [false, true, false]);
  flip();
  click(ui.button("adminArr.system.changeAnyway"));
  assert.equal(takesFocus(ui.get((n) => n.type === "li")), true);
  await answer({ error: "warnings", warningsOnly: true, messages: [] }, 409);
  click(ui.button("adminArr.system.switchAnyway"));
  assert.equal(takesFocus(ui.get((n) => n.type === "li")), true);
  await answer({ error: "warnings", warningsOnly: true, messages: [] }, 409);
  click(ui.button("adminArr.common.cancel"));
  assert.deepEqual(switches().map(takesFocus), [false, true, false]);
});

test("manual import: a file's editor takes focus as it opens, and Cancel and an applied change return to its Edit button", async () => {
  const file = (path: string) => ({
    path, name: path, size: 1, quality: null, languages: [], releaseGroup: null, target: "T", episodes: [], rejections: [], importable: true,
    movieId: 1, seriesId: null, episodeIds: [], qualityId: null, languageIds: [], releaseType: null,
  });
  const row = { service: "radarr", instance: "", downloadId: "d1", title: "T", mediaTitle: "T", episodes: [] };
  const ui = mountComponent("components/admin/queue-import-dialog.tsx", "QueueImportDialog", { row, onClose: () => {}, onImported: () => {} }, {
    ...UI, "@/components/ui/dialog": new Proxy({}, { get: (_t, name) => String(name) }),
  });
  await answer({ files: [file("a"), file("b")], qualities: [], languages: [] });
  const edit = (name: string) => ui.get((n) => n.type === "Button" && n.props["aria-label"] === `adminManage.queue.import.editAria(${name})`);
  const editor = () => ui.get((n) => n.props.role === "group");
  click(edit("b"));
  assert.equal(takesFocus(editor()), true);
  page.activeElement = elsewhere;
  assert.equal(takesFocus(editor()), false);
  page.activeElement = body;
  click(ui.all((n) => n.type === "Button" && n.props.children === "shared.common.cancel")[0]);
  assert.equal(takesFocus(edit("a")), false);
  assert.equal(takesFocus(edit("b")), true);
  click(edit("a"));
  const field = { name: "a field of the editor" };
  page.activeElement = field;
  (editor().props.ref as (e: unknown) => void)({ focus: () => {}, contains: (el: unknown) => el === field });
  click(ui.button("adminManage.queue.import.apply"));
  await settle();
  assert.equal(takesFocus(edit("a")), true);
});

test("a password prompt that closes with focus still inside it hands it on: a linked code, a refused sign-out", async () => {
  const inPrompt = { name: "the password field" };
  const submitPrompt = async (ui: Mounted, json: unknown, status: number) => {
    attachForm(ui, true);
    page.activeElement = inPrompt;
    (ui.get((n) => n.type === "Input" && n.props.type === "password").props.onChange as (e: unknown) => void)({ target: { value: "pw" } });
    (ui.get((n) => n.type === "form").props.onSubmit as (e: unknown) => void)({ preventDefault() {} });
    await answer(json, status);
  };
  const need = () => answer({ error: "invalid-password", message: "confirm" }, 401);

  const discord = mountComponent("components/discord-link-ui.tsx", "DiscordLinkSection", { linkedDiscordId: null }, UI);
  const generate = () => discord.get((n) => n.type === "Button" && JSON.stringify(n.props.children ?? "").includes("enerate"));
  click(generate());
  await need();
  await submitPrompt(discord, { token: "tok", expiresAt: "2099-01-01T00:00:00.000Z" }, 200);
  assert.equal(takesFocus(generate()), true);
  (discord.get(labelled("profile.discord.userIdLabel")).props.onChange as (e: unknown) => void)({ target: { value: "123456789012345678" } });
  click(discord.button("profile.discord.sendCode"));
  await need();
  await submitPrompt(discord, { ok: true }, 200);
  assert.equal(takesFocus(discord.get(labelled("profile.discord.codeLabel"))), true);

  const sessions = mountComponent("components/profile/auth-sessions.tsx", "AuthSessions", { sessions: [device("a")] }, UI);
  const trash = () => sessions.get((n) => String(n.props["aria-label"]).startsWith("profile.sessions.revokeNamed"));
  click(trash());
  click(sessions.get(labelled("profile.sessions.confirmRevoke")));
  await need();
  await submitPrompt(sessions, { error: "no" }, 500);
  assert.equal(takesFocus(trash()), true);
});

test("a push device: the confirm takes focus, and a removal moves to the count line", async () => {
  const phone = (id: string) => ({ id, label: id, createdAt: new Date(0) });
  const ui = mountComponent("components/profile/push-devices.tsx", "PushDevices", { devices: [phone("a"), phone("b")], cap: 0 });
  click(ui.get(labelled("profile.push.removeNamed(a)")));
  assert.equal(ui.button("profile.common.remove").props.autoFocus, true);
  click(ui.button("profile.common.remove"));
  await answer({ ok: true });
  assert.equal(takesFocus(ui.get((n) => n.type === "p" && n.props.tabIndex === -1)), true);
});

// ── settings ─────────────────────────────────────────────────────────────────

for (const [label, file, name, props] of [
  ["arr", "components/settings/arr-instances-manager.tsx", "ArrInstancesManager", {}],
  ["media", "components/settings/media-instances-manager.tsx", "MediaInstancesManager", { service: "plex" }],
] as const) {
  test(`${label} servers: Cancel on Remove and on Discard return to their buttons, a removal moves to Add`, async () => {
    const ui = mountComponent(file, name, props, UI);
    const saved = {
      slug: "anime", name: "Anime", url: "http://host", hasApiKey: false, hasToken: false, hasWebhookSecret: false, enabled: true, serverAll: false, skipLibraryCheck: false, autoRoute: null, restricted: false,
      rootFolder: "", qualityProfileId: "", externalUrl: "", webAddress: "", libraries: "",
    };
    const list = { radarr: [saved], sonarr: [], plex: [saved], jellyfin: [], versions: {} };
    for (const c of http.calls.slice()) c.answer(list);
    await settle();
    const remove = () => ui.button("settings.common.remove");
    const add = () => ui.all((n) => n.type === "Button" && n.props.variant === "outline" && typeof n.props.ref === "function").at(0)!;
    const refresh = () => ui.button("settings.common.refresh");
    const cancel = () => click(ui.button("settings.common.cancel"));
    click(remove());
    cancel();
    assert.equal(takesFocus(remove()), true);
    click(remove());
    click(ui.get((n) => n.props.autoFocus === true));
    assert.equal(takesFocus(add()), true);
    click(refresh());
    assert.equal(ui.button("settings.common.cancel").props.autoFocus, true, "the discard prompt's Cancel takes focus");
    cancel();
    assert.equal(takesFocus(refresh()), true);
    click(refresh());
    const discard = { name: "the prompt's Discard" };
    page.activeElement = discard;
    (ui.get((n) => n.type === "span" && typeof n.props.ref === "object" && n.props.ref !== null).props.ref as { current: unknown }).current = { contains: (el: unknown) => el === discard };
    click(ui.button("settings.media.discard"));
    await answer(list);
    assert.equal(takesFocus(refresh()), true);
  });
}

test("notification channels: Cancel returns to the button that opened the form or the confirm, a delete moves to Add", async () => {
  const channel = (id: string) => ({
    id, kind: "ntfy", name: id, enabled: true, events: [], hasSecret: false, configValid: true, lastStatus: null, lastError: null,
    createdAt: "2026-01-01T00:00:00.000Z", config: { url: "https://ntfy.sh", topic: "t", priority: 3 },
  });
  const ui = mountComponent("components/settings/notification-agents-manager.tsx", "NotificationAgentsManager", { featureEnabled: true }, UI);
  await answer({ agents: [channel("A"), channel("B")] });
  const edits = () => ui.all((n) => n.type === "Button" && n.props.children === "settings.form.agents.edit");
  const trash = () => ui.all(labelled("settings.form.agents.delete"));
  const add = () => ui.all((n) => n.type === "Button" && typeof n.props.ref === "function").at(-1)!;
  const cancel = () => click(ui.button("settings.form.common.cancel"));
  click(edits()[1]);
  cancel();
  assert.deepEqual(edits().map(takesFocus), [false, true]);

  click(edits()[0]);
  const nameField = () => ui.get((n) => n.props.value === "A" && typeof n.props.onChange === "function");
  (nameField().props.onChange as (e: unknown) => void)({ target: { value: "A2" } });
  click(edits()[1]);
  assert.equal(ui.button("settings.form.agents.discardAndEdit").props.autoFocus, true);
  click(ui.button("settings.form.agents.keepEditing"));
  assert.deepEqual(edits().map(takesFocus), [false, true]);
  (ui.get((n) => n.type === "form").props.ref as { current: unknown }).current = { contains: () => true, querySelector: () => null };
  page.activeElement = { name: "a field of the form" };
  (ui.get((n) => n.type === "form").props.onSubmit as (e: unknown) => void)({ preventDefault() {} });
  await answer({ ok: true });
  await answer({ agents: [channel("A"), channel("B")] });
  assert.deepEqual(edits().map(takesFocus), [true, false], "a save closes the form too");
  page.activeElement = body;
  click(trash()[1]);
  cancel();
  assert.deepEqual(trash().map(takesFocus), [false, true]);
  click(trash()[1]);
  click(ui.get((n) => n.type === "button" && n.props.autoFocus === true));
  await answer({ ok: true });
  await answer({ agents: [channel("A")] });
  assert.equal(takesFocus(add()), true);
});

test("a webhook URL shown because the clipboard refused it: it takes focus, and Dismiss returns to Copy", async () => {
  const ui = mountComponent("components/settings/forms/webhook-urls.tsx", "WebhookUrls", { baseUrl: "http://s", radarrHasSecret: true });
  const copy = () => ui.get((n) => String(n.props["aria-label"]).startsWith("settings.form.webhookUrls.copyLabel"));
  click(copy());
  // Node has no navigator.clipboard, so the write fails as a blocked one does.
  await answer({ radarr: "tok" });
  assert.equal(ui.get((n) => n.type === "input").props.autoFocus, true);
  click(ui.get(labelled("shared.common.dismiss")));
  assert.equal(takesFocus(copy()), true);
});
