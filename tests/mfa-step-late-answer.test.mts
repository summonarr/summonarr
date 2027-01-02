// The two-factor step of the login page: "Back to sign in" stays usable while a
// code is being verified, so the answer can arrive after the step has gone. It
// must then be dropped — a late success navigated into the app from the form the
// user went back to, and a late "challenge expired" printed there. mfa-step.tsx
// is client JSX the test loader can't import, so it is transpiled and run here
// with stand-in React hooks; the element tree is walked for its handlers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import * as loginAnswers from "@/lib/client/login-answers.ts";
import * as validate from "@/lib/validate.ts";

const source = readFileSync(new URL("../src/app/login/mfa-step.tsx", import.meta.url), "utf8");
const js = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
}).outputText;

type Element = { type: unknown; props: Record<string, unknown> };
type Answer = { ok: boolean; kind?: string; body?: unknown; error?: string };

function mount(methods: string[]) {
  const calls: string[] = [];
  const cleanups: Array<() => void> = [];
  let answer!: (a: Answer) => void;
  let assertion!: { resolve: (c: unknown) => void; reject: (e: unknown) => void };
  const jsx = (type: unknown, props: Record<string, unknown>): Element => ({ type, props });
  const modules: Record<string, unknown> = {
    react: {
      useState: (init: unknown) => [typeof init === "function" ? (init as () => unknown)() : init, () => {}],
      useRef: (current: unknown) => ({ current }),
      useEffect: (effect: () => void | (() => void)) => {
        const cleanup = effect();
        if (cleanup) cleanups.push(cleanup);
      },
    },
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "fragment" },
    "@/lib/base-path": { withBasePath: (p: string) => p },
    "@/lib/client/api-error": { apiErrorText: (_body: unknown, fallback: string) => fallback },
    "@/lib/client/fetch-json": {
      jsonInit: () => ({}),
      fetchJson: () => {
        calls.push("fetch");
        return new Promise<Answer>((resolve) => { answer = resolve; });
      },
    },
    "@/lib/client/login-answers": loginAnswers,
    "@/lib/client/webauthn": {
      isWebAuthnSupported: () => true,
      isWebAuthnCancel: () => false,
      getPasskeyAssertion: () => new Promise((resolve, reject) => { assertion = { resolve, reject }; }),
    },
    "@/lib/validate": validate,
    "@/components/i18n/i18n-provider": { useT: () => (key: string) => key },
    "@/components/ui/button": { Button: "Button" },
    "@/components/ui/input": { Input: "Input" },
    "@/components/icons": { Loader2: "Loader2" },
    "./login-parts": { ErrorText: "ErrorText", Field: "Field", SecondaryAction: "SecondaryAction" },
  };
  const exports: { MfaStep?: (props: unknown) => Element } = {};
  new Function("require", "exports", js)((id: string) => {
    assert.ok(id in modules, `unexpected import ${id}`);
    return modules[id];
  }, exports);
  const tree = exports.MfaStep!({
    challenge: { mfaToken: "tok", methods, webauthn: methods.includes("webauthn") ? {} : undefined },
    onSuccess: async () => { calls.push("success"); },
    onRestart: () => { calls.push("restart"); },
  });
  const handler = (prop: string, match: (el: Element) => boolean): (() => Promise<void>) => {
    const walk = (node: unknown): Element | undefined => {
      if (Array.isArray(node)) {
        for (const child of node) {
          const hit = walk(child);
          if (hit) return hit;
        }
        return undefined;
      }
      if (!node || typeof node !== "object" || !("props" in node)) return undefined;
      const el = node as Element;
      return match(el) ? el : walk(el.props.children);
    };
    const el = walk(tree);
    assert.ok(el, `no element with ${prop}`);
    return el.props[prop] as () => Promise<void>;
  };
  return {
    calls,
    submitCode: handler.bind(null, "onSubmit", (el) => "onSubmit" in el.props),
    usePasskey: handler.bind(null, "onClick", (el) => el.type === "Button"),
    unmount: () => cleanups.forEach((c) => c()),
    answer: (a: Answer) => answer(a),
    assertion: () => assertion,
  };
}

const EXPIRED: Answer = { ok: false, kind: "http", body: { error: "expired", mfaExpired: true }, error: "expired" };

test("an answer that arrives while the step is shown is applied", async () => {
  for (const [answer, outcome] of [[{ ok: true }, "success"], [EXPIRED, "restart"]] as const) {
    const step = mount(["totp"]);
    const done = step.submitCode()();
    step.answer(answer);
    await done;
    assert.deepEqual(step.calls, ["fetch", outcome]);
  }
});

test("an answer that arrives after the user went back is dropped, a success and an expired challenge alike", async () => {
  for (const answer of [{ ok: true }, EXPIRED]) {
    const step = mount(["totp"]);
    const done = step.submitCode()();
    step.unmount();
    step.answer(answer);
    await done;
    assert.deepEqual(step.calls, ["fetch"]);
  }
});

test("a passkey confirmed after the user went back is never sent", async () => {
  const step = mount(["webauthn"]);
  void step.usePasskey()();
  step.unmount();
  step.assertion().resolve({ id: "cred" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(step.calls, []);
});
