// The first-run restore panel, driven: what the operator sees once the restore
// is done, and that its warnings are readable in both themes.
import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mountComponent, settle, unmountAll, type Node } from "./_component-harness.mts";

const SUMMARY = { total: 5, executed: 5, skipped: 0, errors: 0 };
const WARNING = "These secrets were encrypted with a different key.";
const page = globalThis as { window?: { location: { href: string } } };

let answer: Record<string, unknown>;
let busy: boolean[];
beforeEach(() => {
  busy = [];
  page.window = { location: { href: "/setup" } };
  mock.timers.enable({ apis: ["setTimeout"] });
});
afterEach(() => { unmountAll(); mock.timers.reset(); delete page.window; });

async function picked() {
  const panel = mountComponent("app/setup/setup-import-panel.tsx", "SetupImportPanel", { onBusyChange: (b: boolean) => busy.push(b) }, {
    "@/lib/client/backup-file": { ENCRYPTED_BACKUP_MAGIC: "MAGIC", isEncryptedBackupFile: async () => true },
    "@/lib/chunked-upload": { uploadInChunks: async () => ({ kind: "complete", ok: answer.ok, data: answer }), chunkedUploadErrorMessage: () => "failed" },
  });
  const input = panel.get((n) => n.type === "input" && n.props.type === "file");
  (input.props.onChange as (e: unknown) => void)({ target: { files: [{ name: "old.sql.enc", size: 10 }] } });
  await settle();
  return panel;
}

test("a finished restore keeps its warning on screen until the operator goes to sign in", async () => {
  answer = { ok: true, summary: SUMMARY, warning: WARNING };
  const panel = await picked();
  (panel.button("auth.restore.submit").props.onClick as () => void)();
  await settle();

  mock.timers.tick(60_000);
  assert.equal(page.window?.location.href, "/setup", "nothing navigates away by itself");
  assert.ok(panel.text().includes(WARNING));
  assert.equal(busy.at(-1), true, "the create/restore switch stays locked");
  // The database is already replaced: there is nothing left to pick or restore.
  assert.equal(panel.text().includes("auth.restore.submit"), false);
  assert.equal(panel.text().includes("auth.restore.clear"), false);

  // The Restore button that held the focus is gone: focus lands here, and the
  // result with its warning is read out as this button's description.
  const signIn = panel.button("auth.login.signIn");
  assert.equal(signIn.props.autoFocus, true);
  const result = panel.get((n) => n.props.id === signIn.props["aria-describedby"]);
  assert.ok(result);
  (signIn.props.onClick as () => void)();
  assert.equal(page.window?.location.href, "/login");
});

test("a restore that failed offers no way on to sign-in and unlocks the switch", async () => {
  answer = { ok: false, errors: ["bad row"], summary: { ...SUMMARY, errors: 1 } };
  const panel = await picked();
  (panel.button("auth.restore.submit").props.onClick as () => void)();
  await settle();
  assert.equal(busy.at(-1), false);
  assert.equal(panel.text().includes("auth.login.signIn"), false);
  assert.ok(panel.text().includes("auth.restore.clear"));
});

test("the keep-sessions warning uses only status text shades the themes retarget (guardrail 42)", async () => {
  const css = readFileSync(new URL("../src/app/globals.css", import.meta.url), "utf8");
  const panel = await picked();
  const keep = panel.get((n) => n.type === "input" && n.props.type === "checkbox");
  (keep.props.onChange as (e: unknown) => void)({ target: { checked: true } });
  assert.ok(panel.text().includes("auth.restore.keep.ack"));
  const shades = panel
    .all((n: Node) => typeof n.props.className === "string")
    .flatMap((n) => [...String(n.props.className).matchAll(/(?:^|\s)text-((?:red|amber|green)-\d+)/g)].map((m) => m[1]));
  assert.ok(shades.includes("red-400"));
  for (const shade of shades) assert.match(css, new RegExp(`--color-${shade}:\\s+var\\(--ds-`), `text-${shade} looks the same in both themes`);
});

test("choosing the same file again fires a change: the native input is emptied after each pick", async () => {
  answer = { ok: true, summary: SUMMARY };
  const panel = await picked();
  const input = panel.get((n) => n.type === "input" && n.props.type === "file");
  const target = { files: [{ name: "again.sql.enc", size: 10 }], value: "C:\\fakepath\\again.sql.enc" };
  (input.props.onChange as (e: unknown) => void)({ target });
  await settle();
  assert.equal(target.value, "");
  assert.ok(panel.text().includes("again.sql.enc"), "the picked file is read before the input is emptied");
});

test("a refused restore is announced", async () => {
  const panel = mountComponent("app/setup/setup-import-panel.tsx", "SetupImportPanel", { onBusyChange: () => {} }, {
    "@/lib/client/backup-file": { ENCRYPTED_BACKUP_MAGIC: "MAGIC", isEncryptedBackupFile: async () => true },
    "@/lib/chunked-upload": { uploadInChunks: async () => ({ kind: "error", status: 400, code: "server" }), chunkedUploadErrorMessage: () => "wrong password" },
  });
  const input = panel.get((n) => n.type === "input" && n.props.type === "file");
  (input.props.onChange as (e: unknown) => void)({ target: { files: [{ name: "old.sql.enc", size: 10 }] } });
  await settle();
  (panel.button("auth.restore.submit").props.onClick as () => void)();
  await settle();
  assert.equal(panel.get((n) => n.props.role === "alert").text, "wrong password");
});
