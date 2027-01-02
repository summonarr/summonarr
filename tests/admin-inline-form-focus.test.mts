// An inline form or confirm that takes the place of the button which opened it
// must not leave keyboard focus on <body>: it takes focus itself, and closing
// it hands focus back (useFocusReturn, src/hooks/use-focus-return.ts). Driven
// through the component harness, which has no DOM: a ref is called by hand with
// a stand-in element, the way React attaches it on that render.
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { heldFetch, mountComponent, settle, unmountAll, type Node } from "./_component-harness.mts";

const { focusIfLost } = await import("../src/hooks/use-focus-return.ts");

const g = globalThis as { document?: unknown };
const body = { name: "body" };
let page: { activeElement: unknown; body: unknown };
let http: ReturnType<typeof heldFetch>;
beforeEach(() => {
  page = { activeElement: body, body };
  g.document = page;
  http = heldFetch();
});
afterEach(async () => { http.restore(); await settle(); unmountAll(); delete g.document; });

/** Whether this element's ref takes focus as React attaches it on this render. */
function takesFocus(el: Node): boolean {
  let focused = false;
  assert.equal(typeof el.props.ref, "function", "the element has a ref");
  (el.props.ref as (e: unknown) => void)({ focus: () => { focused = true; } });
  return focused;
}
const click = (el: Node) => (el.props.onClick as () => void)();
const byId = (id: string) => (n: Node) => n.props.id === id;

const ROW = { requestId: "r1", currentStatus: "PENDING", mediaType: "MOVIE", arrInstance: "", onRefresh: () => {} };
const row = (over: Record<string, unknown> = {}) =>
  mountComponent("components/admin/request-actions.tsx", "RequestActions", { ...ROW, ...over }, {
    "./release-search-dialog": { ReleaseSearchDialog: "ReleaseSearchDialog" },
    "./request-arr-status": { RequestArrStatusPanel: "RequestArrStatusPanel" },
  });

test("focusIfLost takes focus from <body> only, never from where the admin is", () => {
  let focused = 0;
  const el = { focus: () => { focused++; } } as unknown as HTMLElement;
  focusIfLost(el);
  assert.equal(focused, 1);
  page.activeElement = { name: "another row's field" };
  focusIfLost(el);
  focusIfLost(null);
  assert.equal(focused, 1);
});

test("Decline: the reason takes focus, Cancel hands it back to Decline once", () => {
  const ui = row();
  assert.equal(takesFocus(ui.button("adminQueue.actions.decline")), false, "nothing moves on a plain render");
  click(ui.button("adminQueue.actions.decline"));
  assert.equal(takesFocus(ui.get((n) => n.type === "textarea")), true);
  click(ui.button("shared.common.cancel"));
  assert.equal(takesFocus(ui.button("adminQueue.actions.decline")), true);
  assert.equal(takesFocus(ui.button("adminQueue.actions.decline")), false);
});

test("Approve as: the picker is a named group whose Cancel takes focus, and hands it back", () => {
  const ui = row();
  click(ui.button("adminQueue.actions.approveAs"));
  const group = ui.get((n) => n.props.role === "group");
  assert.equal(ui.get(byId(group.props["aria-labelledby"] as string)).text, "adminQueue.actions.approveWithProfile");
  assert.equal(takesFocus(ui.button("shared.common.cancel")), true);
  click(ui.button("shared.common.cancel"));
  assert.equal(takesFocus(ui.button("adminQueue.actions.approveAs")), true);
});

test("Reply: Cancel and a finished Save hand focus back; a save never takes it from elsewhere", async () => {
  const ui = row();
  const open = () => click(ui.button("adminQueue.actions.reply"));
  open();
  click(ui.button("shared.common.cancel"));
  assert.equal(takesFocus(ui.button("adminQueue.actions.reply")), true);

  const saveWith = async (active: unknown, inForm: boolean) => {
    open();
    const form = ui.get((n) => n.type === "div" && !!n.props.ref && typeof n.props.ref === "object");
    (form.props.ref as { current: unknown }).current = { contains: (el: unknown) => inForm && el === active };
    click(ui.button("adminQueue.actions.save"));
    page.activeElement = active;
    http.calls.at(-1)!.answer({ ok: true });
    await settle();
    return takesFocus(ui.button("adminQueue.actions.reply"));
  };
  assert.equal(await saveWith(body, false), true, "Save was disabled while it ran and dropped it");
  assert.equal(await saveWith({ name: "the reply field" }, true), true, "the field goes with the form");
  assert.equal(await saveWith({ name: "another row" }, false), false);
});

test("the TRaSH GitHub token: Cancel returns to Remove, a confirmed Remove goes to the field", async () => {
  const ui = mountComponent("components/admin/trash-guides/github-token-card.tsx", "GithubTokenCard", { tokenConfigured: true }, {
    "@/components/ui/card": { Card: "Card" },
  });
  let field = 0;
  (ui.get((n) => n.type === "input").props.ref as { current: unknown }).current = { focus: () => { field++; } };
  click(ui.button("trash.token.remove"));
  click(ui.button("trash.spec.cancel"));
  assert.equal(takesFocus(ui.button("trash.token.remove")), true);
  assert.equal(field, 0);
  click(ui.button("trash.token.remove"));
  click(ui.button("trash.token.remove"));
  assert.equal(field, 1);
});

test("Disable local login: Cancel, and the save's end, return to the switch", async () => {
  const ui = mountComponent("components/settings/forms/disable-local-login-toggle.tsx", "DisableLocalLoginToggle", { initialDisabled: false, externalSignInConfigured: true }, {
    "@/components/ui/switch": { Switch: "Switch" },
  });
  const theSwitch = () => ui.get((n) => n.type === "Switch");
  const flip = () => (theSwitch().props.onCheckedChange as () => void)();
  flip();
  click(ui.button("settings.form.common.cancel"));
  assert.equal(takesFocus(theSwitch()), true);
  flip();
  click(ui.button("settings.form.disableLocalLogin.title"));
  assert.equal(theSwitch().props.disabled, true);
  assert.equal(takesFocus(theSwitch()), false, "not while it is disabled");
  http.calls[0].answer({ ok: true });
  await settle();
  assert.equal(theSwitch().props.disabled, false);
  assert.equal(takesFocus(theSwitch()), true);
});

test("Plex Disconnect: Cancel and a refusal return to Disconnect, a success goes to Connect", async () => {
  const ui = mountComponent("components/settings/forms/plex-connect-form.tsx", "PlexConnectForm", { initialEmail: "owner@example.com", initialServerUrl: "", initialPlexLibraries: "", siteUrl: "" }, {
    "@/components/ui/input": { Input: "Input" },
    "@/components/ui/label": { Label: "Label" },
  });
  // Both the trigger and the confirm start with this label.
  const disconnect = () => ui.button("settings.form.plex.disconnect");
  const confirm = () => ui.button("settings.form.plex.disconnectConfirmAction");
  click(disconnect());
  click(ui.button("settings.form.common.cancel"));
  assert.equal(takesFocus(disconnect()), true);

  click(disconnect());
  click(confirm());
  http.calls.at(-1)!.answer({ error: "no" }, 500);
  await settle();
  assert.equal(takesFocus(disconnect()), true);

  click(disconnect());
  click(confirm());
  http.calls.at(-1)!.answer({ ok: true });
  await settle();
  assert.equal(takesFocus(ui.button("settings.form.plex.connect")), true);
});

test("the Discord bot token: Cancel and a refusal return to Remove, a success goes to the field", async () => {
  const ui = mountComponent("components/settings/forms/discord-bot-form.tsx", "DiscordBotForm", { values: { discordBotToken: "" }, tokenSaved: true }, {
    "@/components/ui/input": { Input: "Input" },
    "@/components/ui/label": { Label: "Label" },
  });
  const remove = () => ui.button("settings.form.apiKey.removeKey");
  const confirm = () => ui.button("settings.form.common.remove");
  click(remove());
  click(ui.button("settings.form.common.cancel"));
  assert.equal(takesFocus(remove()), true);

  click(remove());
  click(confirm());
  http.calls.at(-1)!.answer({ error: "cooldown" }, 429);
  await settle();
  assert.equal(takesFocus(remove()), true);

  click(remove());
  click(confirm());
  http.calls.at(-1)!.answer({ ok: true });
  await settle();
  assert.equal(takesFocus(ui.get(byId("discord-token"))), true);
});

test("a push device: Cancel and a failed removal return to that device's button", async () => {
  const device = (id: string) => ({ id, label: id, createdAt: new Date(0) });
  const ui = mountComponent("components/profile/push-devices.tsx", "PushDevices", { devices: [device("a"), device("b")], cap: 0 });
  const trash = (id: string) => ui.get((n) => n.props["aria-label"] === `profile.push.removeNamed(${id})`);
  click(trash("b"));
  click(ui.get((n) => n.props["aria-label"] === "profile.common.cancelRemove"));
  assert.equal(takesFocus(trash("a")), false);
  assert.equal(takesFocus(trash("b")), true);
  click(trash("a"));
  click(ui.button("profile.common.remove"));
  http.calls.at(-1)!.answer({ error: "no" }, 500);
  await settle();
  assert.equal(takesFocus(trash("a")), true);
});
