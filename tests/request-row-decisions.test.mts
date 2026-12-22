// The admin queue row's decision calls (useRequestMutations in
// src/components/admin/request-actions.tsx): the optimistic status belongs to
// the request it was set for, the list's refresh waits for the answer, and what
// the answer says reaches the list, which outlives the row.
//
// The hook is a .tsx module Node can't import, so the real function is lifted
// out with the TypeScript compiler and run on a small state harness.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import * as rules from "../src/components/admin/request-action-rules.ts";

const source = readFileSync(new URL("../src/components/admin/request-actions.tsx", import.meta.url), "utf8");
const sf = ts.createSourceFile("request-actions.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const hook = sf.statements.find((s) => ts.isFunctionDeclaration(s) && s.name?.text === "useRequestMutations");
assert.ok(hook, "useRequestMutations not found");
const js = ts.transpileModule(hook.getText(sf), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;

type Props = {
  requestId: string;
  currentStatus: string;
  groupPendingIds?: string[];
  onDialogActive?: (open: boolean) => void;
  onRefresh?: () => void;
  onDecisionMessage?: (m: rules.DecisionMessage) => void;
};
type Hook = { status: string; updateStatus: (s: "APPROVED" | "DECLINED", note?: string) => Promise<boolean> };

// Renders the hook, again whenever a render set state, like React does.
function mount(answer: () => Promise<unknown>) {
  const slots: unknown[] = [];
  let index = 0;
  let dirty = false;
  const useState = (initial: unknown) => {
    const i = index++;
    if (i >= slots.length) slots.push(initial);
    return [slots[i], (next: unknown) => {
      if (!Object.is(slots[i], next)) { slots[i] = next; dirty = true; }
    }];
  };
  const deps: Record<string, unknown> = {
    useState,
    useRouter: () => ({ refresh: () => assert.fail("the page is refreshed through the list") }),
    useT: () => (key: string) => key,
    useAsyncAction: () => ({ anyBusy: false, busy: () => false, run: (_k: string, fn: (s: AbortSignal) => Promise<unknown>) => fn(new AbortController().signal) }),
    fetchJson: answer,
    withBasePath: (p: string) => p,
    jsonInit: () => ({}),
    fetchFailureText: (res: { error: string }) => res.error,
    ARR_WRITE_TIMEOUT_MS: 1,
    BatchAnswer: {},
    ...rules,
  };
  const names = Object.keys(deps).filter((n) => n !== "default");
  const useHook = new Function(...names, `${js}; return useRequestMutations;`)(...names.map((n) => deps[n])) as (p: Props) => Hook;
  return (props: Props): Hook => {
    for (;;) {
      index = 0;
      dirty = false;
      const out = useHook(props);
      if (!dirty) return out;
    }
  };
}

test("an optimistic status goes with its request: another one in the row shows its own", async () => {
  const render = mount(async () => ({ ok: true, data: {} }));
  const first: Props = { requestId: "a", currentStatus: "PENDING", onRefresh: () => {} };
  assert.equal(await render(first).updateStatus("DECLINED"), true);
  assert.equal(render(first).status, "DECLINED", "held until the refresh");
  // The refresh brings another pending request to the front of the title.
  assert.equal(render({ ...first, requestId: "b" }).status, "PENDING");
  assert.equal(render({ ...first, requestId: "b" }).status, "PENDING", "and it stays gone");
});

test("the list holds its refresh from before the request until the answer, then refreshes once", async () => {
  const log: string[] = [];
  const render = mount(async () => { log.push("fetch"); return { ok: true, data: {} }; });
  await render({
    requestId: "a", currentStatus: "PENDING",
    onDialogActive: (open) => log.push(open ? "hold" : "release"),
    onRefresh: () => log.push("refresh"),
  }).updateStatus("APPROVED");
  assert.deepEqual(log, ["hold", "fetch", "release", "refresh"]);
});

test("a hold is released when the call itself throws", async () => {
  const log: string[] = [];
  const render = mount(async () => { throw new Error("bug"); });
  await assert.rejects(render({ requestId: "a", currentStatus: "PENDING", onDialogActive: (open) => log.push(open ? "hold" : "release") }).updateStatus("APPROVED"));
  assert.deepEqual(log, ["hold", "release"]);
});

test("what a decision left to say reaches the list", async () => {
  const said = async (res: unknown, over: Partial<Props> = {}) => {
    const messages: rules.DecisionMessage[] = [];
    const render = mount(async () => res);
    await render({ requestId: "a", currentStatus: "PENDING", onRefresh: () => {}, onDecisionMessage: (m) => messages.push(m), ...over }).updateStatus("APPROVED");
    return messages;
  };
  assert.deepEqual(await said({ ok: true, data: {} }), [], "a clean approve says nothing");
  assert.deepEqual(await said({ ok: true, data: { arrError: "Radarr refused" } }), [{ result: "push-failed", text: "Radarr refused", outcomeUnknownIds: [] }]);
  assert.deepEqual(await said({ ok: true, data: { arrError: "no answer", arrPushOutcomeUnknown: true } }), [{ result: "push-unknown", text: "no answer", outcomeUnknownIds: [] }]);
  assert.deepEqual(await said({ ok: false, kind: "timeout", error: "timed out" }), [{ result: "no-answer", text: "timed out", outcomeUnknownIds: [] }]);
  assert.deepEqual(await said({ ok: false, kind: "http", error: "conflict" }), [{ result: "refused", text: "conflict", outcomeUnknownIds: [] }]);
  // A group's answer names its unanswered adds by id only.
  assert.deepEqual(
    await said({ ok: true, data: { outcomeUnknown: ["b"] } }, { groupPendingIds: ["a", "b"] }),
    [{ result: "push-unknown", text: null, outcomeUnknownIds: ["b"] }],
  );
});
