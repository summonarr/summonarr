// Settings forms, driven: what an edit during a save, a warm that left titles
// out, a first successful save and a late preview do to what the admin sees.
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { CATALOGS } from "../src/lib/i18n/catalogs.ts";
import { heldFetch, mountComponent, settle, unmountAll, type Node } from "./_component-harness.mts";

const FORMS = "components/settings/forms/";
const submitEvent = { preventDefault() {} };
let net: ReturnType<typeof heldFetch>;
beforeEach(() => { net = heldFetch(); });
afterEach(() => { unmountAll(); net.restore(); });

const byId = (id: string) => (el: Node) => el.props.id === id;
const type = (form: ReturnType<typeof mountComponent>, id: string, value: string) =>
  (form.get(byId(id)).props.onChange as (e: unknown) => void)({ target: { value } });
const submit = (form: ReturnType<typeof mountComponent>) => { void (form.get((el) => el.type === "form").props.onSubmit as (e: unknown) => unknown)(submitEvent); };
const click = (form: ReturnType<typeof mountComponent>, label: string) => { void (form.button(label).props.onClick as () => unknown)(); };

// ── API keys ─────────────────────────────────────────────────────────────────

const keyForm = (initialApiKey = "") => mountComponent(`${FORMS}api-key-setting-form.tsx`, "ApiKeySettingForm", {
  initialApiKey, settingKey: "omdbApiKey", testService: "omdb", label: "Key", inputId: "k", help: "",
});

test("API key: Saved shows for the key that was sent, not beside one typed while it was saving", async () => {
  for (const [edit, saved] of [[false, true], [true, false]] as const) {
    const form = keyForm();
    type(form, "k", "abc");
    submit(form);
    if (edit) type(form, "k", "abcd");
    net.calls.at(-1)!.answer({ ok: true });
    await settle();
    assert.equal(form.text().includes("settings.form.common.saved"), saved, `edited: ${edit}`);
    assert.equal(form.button("settings.form.common.save").props.disabled, !edit, "the newer key can be saved");
  }
});

test("API key: a key typed while the old one is being removed stays in the field", async () => {
  const form = keyForm("mask");
  click(form, "settings.form.apiKey.removeKey");
  click(form, "settings.form.common.remove");
  type(form, "k", "new-key");
  net.calls[0].answer({ ok: true });
  await settle();
  assert.equal(form.get(byId("k")).props.value, "new-key");
  assert.ok(!form.text().includes("settings.form.apiKey.removed"));
});

// ── warms ────────────────────────────────────────────────────────────────────

const answerTo = (url: string, body: unknown) => {
  const call = net.calls.find((c) => c.url.startsWith(url));
  assert.ok(call, url);
  call.answer(body);
};
const greenTick = (el: Node) => el.type === "icon:CheckCircle";

test("Warm ratings: a warm that failed titles or hit the request limit is not a green success", async () => {
  const clean = { total: 5, fetched: 4, skipped: 1, failed: 0 };
  for (const [omdb, says] of [
    [clean, null],
    [{ total: 9000, fetched: 0, skipped: 0, failed: 9000 }, "settings.form.cache.warm.failed(9000)"],
    [{ total: 0, fetched: 0, skipped: 0, failed: 0, quotaExhausted: true }, "settings.form.cache.warm.stopped"],
  ] as const) {
    net.calls.length = 0;
    const button = mountComponent(`${FORMS}ratings-warm-button.tsx`, "RatingsWarmButton", {});
    click(button, "settings.form.ratingsWarm.button");
    answerTo("/api/admin/omdb-warm", omdb);
    answerTo("/api/admin/mdblist-warm", clean);
    await settle();
    assert.equal(button.all(greenTick).length, says ? 0 : 1, String(says));
    if (says) assert.ok(button.text().includes(says), says);
    assert.equal(button.text().includes("settings.form.cache.warm."), says !== null);
  }
});

test("Cache panel: a refetch the request limit stopped is a warning that says so", async () => {
  for (const [body, green] of [[{ fetched: 3, skipped: 0, failed: 0 }, true], [{ fetched: 0, skipped: 0, failed: 0, quotaExhausted: true }, false]] as const) {
    net.calls.length = 0;
    const panel = mountComponent(`${FORMS}cache-management-panel.tsx`, "CacheManagementPanel", {});
    // The rows' Refetch buttons, in source order: TMDB, MDBList, OMDb.
    const omdb = panel.all((el) => el.type === "Button" && JSON.stringify(el.props.children ?? "").includes('"settings.form.cache.refetch"'))[2];
    void (omdb.props.onClick as () => unknown)();
    answerTo("/api/admin/omdb-warm", body);
    await settle();
    const line = panel.get((el) => el.props.role === "status");
    assert.equal(String(line.props.className).includes("text-green-400"), green);
    assert.equal(line.text.includes("settings.form.cache.warm.stopped"), !green);
  }
});

test("the stopped-warm line has a translation in every locale", () => {
  for (const [locale, catalog] of Object.entries(CATALOGS)) assert.equal(typeof catalog["settings.form.cache.warm.stopped"], "string", locale);
});

// ── the card's badge ─────────────────────────────────────────────────────────

test("Email: a successful save refreshes the server-drawn badge, a refused one doesn't", async () => {
  const props = { initialBackend: "smtp", initialHost: "h", initialPort: "587", initialUser: "", initialPassword: "", initialFrom: "", initialResendApiKey: "", initialResendFrom: "" };
  for (const [body, status, refreshes] of [[{ ok: true }, 200, 1], [{ ok: false, smtpError: "no" }, 422, 0]] as const) {
    const form = mountComponent(`${FORMS}email-form.tsx`, "EmailForm", props);
    submit(form);
    net.calls.at(-1)!.answer(body, status);
    await settle();
    assert.equal(form.refreshes.length, refreshes);
  }
});

test("Discord: saving and removing the token each refresh the badge", async () => {
  const { discordFormInitial } = await import("../src/components/settings/forms/discord-bot-keys.ts");
  const form = mountComponent(`${FORMS}discord-bot-form.tsx`, "DiscordBotForm", { ...discordFormInitial({}) });
  type(form, "discord-token", "tok");
  submit(form);
  net.calls.at(-1)!.answer({ ok: true });
  await settle();
  assert.equal(form.refreshes.length, 1);
  click(form, "settings.form.apiKey.removeKey");
  click(form, "settings.form.common.remove");
  net.calls.at(-1)!.answer({ ok: true });
  await settle();
  assert.equal(form.refreshes.length, 2);
});

test("Jellyfin: the first save refreshes the badge, and the refreshed props don't read the library list again", async () => {
  const form = mountComponent(`${FORMS}jellyfin-sync-form.tsx`, "JellyfinSyncForm", { initialUrl: "", initialApiKey: "", initialJellyfinLibraries: "" });
  type(form, "jellyfin-url", "http://j");
  type(form, "jellyfin-api-key", "key");
  submit(form);
  net.calls[0].answer({ ok: true });
  await settle();
  net.calls[1].answer({ libraries: [] });
  await settle();
  assert.equal(form.refreshes.length, 1);
  form.setProps({ initialUrl: "http://j", initialApiKey: "mask" });
  await settle();
  assert.equal(net.calls.length, 2, "the save and one library read");
});

test("Radarr/Sonarr: a save refreshes the badge, and the refreshed props don't read the options again", async () => {
  const form = mountComponent(`${FORMS}arr-form.tsx`, "ArrForm", { service: "radarr", initialUrl: "", initialApiKey: "", initialRootFolder: "", initialQualityProfileId: "" });
  type(form, "radarr-url", "http://r");
  type(form, "radarr-key", "key");
  submit(form);
  net.calls[0].answer({ ok: true });
  await settle();
  assert.equal(form.refreshes.length, 1);
  assert.equal(net.calls.length, 2, "the save and one options read");
  form.setProps({ initialUrl: "http://r", initialApiKey: "mask" });
  await settle();
  assert.equal(net.calls.length, 2);
});

test("Radarr/Sonarr: a connection saved before the page loaded has its options read on mount", () => {
  mountComponent(`${FORMS}arr-form.tsx`, "ArrForm", { service: "radarr", initialUrl: "http://r", initialApiKey: "mask", initialRootFolder: "", initialQualityProfileId: "" });
  assert.equal(net.calls.length, 1);
});

// ── watch grades ─────────────────────────────────────────────────────────────

test("Watch grades: a preview still running when a save lands never shows the replaced settings", async () => {
  const spread = { A: 1, B: 0, C: 0, D: 0, F: 0, notGraded: 0 };
  const answer = { enabled: true, reason: null, requesters: 1, current: spread, proposed: spread };
  for (const save of [false, true]) {
    net.calls.length = 0;
    const { WATCH_GRADE_SETTING_KEYS } = await import("../src/lib/watch-grade.ts");
    const initial = Object.fromEntries(Object.keys(WATCH_GRADE_SETTING_KEYS).map((k) => [k, ""]));
    const form = mountComponent("components/settings/watch-grade-settings.tsx", "WatchGradeSettingsForm", { initial });
    click(form, "settings.watchGrade.preview");
    if (save) {
      submit(form);
      net.calls[1].answer({ ok: true });
      await settle();
    }
    net.calls[0].answer(answer);
    await settle();
    assert.equal(form.all((el) => el.type === "table").length, save ? 0 : 1, `saved meanwhile: ${save}`);
  }
});
