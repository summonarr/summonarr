// Runs a client component without a DOM: its sources are transpiled (the test
// loader can't import JSX) against stand-in React hooks that keep state between
// renders, and the output is a plain element tree a test can search and drive.
// Only what the components under test need — not a React substitute.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src");

export type Node = { type: unknown; props: Record<string, unknown> };
type Component = (props: Record<string, unknown>) => unknown;
type Slot = { value?: unknown; set?: (v: unknown) => void; deps?: unknown[]; cleanup?: (() => void) | void };

const sameDeps = (a?: unknown[], b?: unknown[]) => !!a && !!b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));

const mounted = new Set<() => void>();

/** Runs every mounted component's effect cleanups, so no timer outlives a test. */
export function unmountAll(): void {
  for (const unmount of mounted) unmount();
  mounted.clear();
}

/** A module replaced for one mount: its exports, or a function of the real ones. */
export type Stub = Record<string, unknown> | ((actual: () => Record<string, unknown>) => Record<string, unknown>);

/** `exportName`: the export to mount, or a function building the root from the
 *  module's exports (several of its components side by side, or a hook). */
export function mountComponent(file: string, exportName: string | ((exports: Record<string, unknown>) => Component), initialProps: Record<string, unknown>, stubs: Record<string, Stub> = {}) {
  const instances = new Map<string, Slot[]>();
  let slots: Slot[] = [];
  let at = 0;
  let effects: Array<() => void> = [];
  let ids = 0;
  const refreshes: number[] = [];
  const slot = (make: () => Slot): Slot => {
    if (at === slots.length) slots.push(make());
    return slots[at++];
  };
  const memo = (make: () => unknown, deps?: unknown[]) => {
    const s = slot(() => ({}));
    if (!sameDeps(s.deps, deps)) Object.assign(s, { value: make(), deps });
    return s.value;
  };
  const jsx = (type: unknown, props: Record<string, unknown>): Node => ({ type, props });
  const router = { refresh: () => { refreshes.push(1); } };
  const host: Record<string, unknown> = {
    react: {
      useState: (init: unknown) => {
        const s = slot(() => {
          const made: Slot = { value: typeof init === "function" ? (init as () => unknown)() : init };
          made.set = (v) => { made.value = typeof v === "function" ? (v as (p: unknown) => unknown)(made.value) : v; };
          return made;
        });
        return [s.value, s.set];
      },
      useRef: (current: unknown) => slot(() => ({ value: { current } })).value,
      useMemo: memo,
      useDeferredValue: (value: unknown) => value,
      useCallback: (fn: unknown, deps?: unknown[]) => memo(() => fn, deps),
      useEffect: (run: () => void | (() => void), deps?: unknown[]) => {
        const s = slot(() => ({}));
        if (s.deps && sameDeps(s.deps, deps)) return;
        s.deps = deps ?? [];
        effects.push(() => { s.cleanup?.(); s.cleanup = run(); });
      },
      // The server snapshot: there is no window here.
      useId: () => slot(() => ({ value: `id${ids++}` })).value,
      useTransition: () => [false, (run: () => void) => run()],
      useReducer: (reduce: (state: unknown, action: unknown) => unknown, arg: unknown, init?: (arg: unknown) => unknown) => {
        const s = slot(() => {
          const made: Slot = { value: init ? init(arg) : arg };
          made.set = (action) => { made.value = reduce(made.value, action); };
          return made;
        });
        return [s.value, s.set];
      },
      memo: (component: unknown) => component,
      createContext: (value: unknown) => ({ value }),
      useContext: (context: { value: unknown }) => context.value,
      useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown, server?: () => unknown) => (server ?? snapshot)(),
    },
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "fragment" },
    "next/navigation": { useRouter: () => router },
    "next/link": { default: "Link" },
    "next/image": { default: "Image" },
    "@/components/icons": new Proxy({}, { get: (_t, name) => `icon:${String(name)}` }),
    "@/components/ui/button": { Button: "Button" },
    "@/components/i18n/i18n-provider": {
      useLocale: () => "en",
      useT: () => (key: string, vars?: Record<string, unknown>) => (vars ? `${key}(${Object.values(vars).join("/")})` : key),
    },
  };

  const loaded = new Map<string, Record<string, unknown>>();
  const resolve = (id: string, from: string): string => {
    const base = id.startsWith("@/") ? path.join(SRC, id.slice(2)) : path.resolve(path.dirname(from), id);
    const hit = [`${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`].find((p) => existsSync(p));
    assert.ok(hit && (id.startsWith("@/") || id.startsWith(".")), `unexpected import ${id}`);
    return hit;
  };
  const load = (full: string): Record<string, unknown> => {
    const done = loaded.get(full);
    if (done) return done;
    const exports: Record<string, unknown> = {};
    loaded.set(full, exports);
    const js = ts.transpileModule(readFileSync(full, "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
      fileName: full,
    }).outputText;
    new Function("require", "exports", js)((id: string) => {
      const stub = stubs[id];
      if (typeof stub === "function") return stub(() => load(resolve(id, full)));
      return stub ?? host[id] ?? load(resolve(id, full));
    }, exports);
    return exports;
  };
  const root = load(path.join(SRC, file));
  const Root = typeof exportName === "string" ? (root[exportName] as Component) : exportName(root);
  let props = initialProps;

  // Function components are expanded in place, each with its own hook state.
  const expand = (node: unknown, key: string): unknown => {
    if (Array.isArray(node)) return node.map((n, i) => expand(n, `${key}.${i}`));
    if (!node || typeof node !== "object" || !("props" in node)) return node;
    const el = node as Node;
    if (typeof el.type === "function") {
      const id = `${key}:${el.type.name}`;
      if (!instances.has(id)) instances.set(id, []);
      slots = instances.get(id)!;
      at = 0;
      return expand((el.type as Component)(el.props), id);
    }
    return { type: el.type, props: { ...el.props, children: expand(el.props.children, `${key}>`) } };
  };
  const render = (): unknown => {
    effects = [];
    const tree = expand(jsx(Root, props), "root");
    for (const run of effects) run();
    return tree;
  };
  const collect = (node: unknown, match: (el: Node) => boolean, out: Node[]): Node[] => {
    if (Array.isArray(node)) for (const n of node) collect(n, match, out);
    else if (node && typeof node === "object" && "props" in node) {
      const el = node as Node;
      if (match(el)) out.push(el);
      collect(el.props.children, match, out);
    }
    return out;
  };
  const textOf = (node: unknown): string =>
    Array.isArray(node) ? node.map(textOf).join("")
    : node && typeof node === "object" && "props" in node ? textOf((node as Node).props.children)
    : typeof node === "string" || typeof node === "number" ? String(node) : "";
  mounted.add(() => { for (const list of instances.values()) for (const s of list) s.cleanup?.(); });
  render();
  return {
    refreshes,
    setProps(next: Record<string, unknown>) { props = { ...props, ...next }; render(); },
    /** The elements of a fresh render that match. */
    all: (match: (el: Node) => boolean) => collect(render(), match, []),
    text: () => textOf(render()),
    /** The first match of a fresh render; fails when there is none. */
    get(match: (el: Node) => boolean): Node & { text: string } {
      const el = collect(render(), match, [])[0];
      assert.ok(el, "no matching element");
      return { ...el, text: textOf(el) };
    },
    /** The button whose label contains `label`. */
    button(label: string): Node {
      const el = collect(render(), (n) => (n.type === "Button" || n.type === "button") && textOf(n).includes(label), [])[0];
      assert.ok(el, `no button "${label}"`);
      return el;
    },
  };
}

/** A fetch whose every request waits for the test's answer. */
export function heldFetch() {
  const calls: Array<{ url: string; init: RequestInit; answer: (body: unknown, status?: number) => void }> = [];
  const real = globalThis.fetch;
  globalThis.fetch = ((url: string, init: RequestInit = {}) => new Promise<Response>((resolve, reject) => {
    init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
    calls.push({ url: String(url), init, answer: (body, status = 200) => resolve(new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })) });
  })) as typeof fetch;
  // Answering what is left ends each request's own timeout timer.
  return { calls, restore: () => { for (const c of calls) c.answer({}); globalThis.fetch = real; } };
}

/** Lets everything already answered settle. */
export async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
}
