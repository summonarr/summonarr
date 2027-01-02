// iOS Safari zooms the whole page when a text control under 16px takes focus.
// The project's rule (Input, StyledSelect, Textarea): 16px below md. These
// inputs are styled by hand, so they are pinned here. globals.css holds the
// floor for every other control on a touch device.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import postcss, { type AtRule, type Rule } from "postcss";
import { compile } from "tailwindcss";

test("the list SearchBox input is 16px below md and sets no inline font size", () => {
  const src = readFileSync("src/components/user-list-filters.tsx", "utf8");
  const searchBox = src.slice(src.indexOf("export function SearchBox"));
  const input = searchBox.slice(searchBox.indexOf("<input"), searchBox.indexOf("/>", searchBox.indexOf("<input")));
  assert.match(input, /className="[^"]*\btext-base md:text-\[13px\][^"]*"/);
  assert.doesNotMatch(input, /fontSize/);
});

test("the vote reason input is 16px below md", () => {
  const src = readFileSync("src/components/votes/vote-delete-button.tsx", "utf8");
  const input = src.slice(src.indexOf("<input"), src.indexOf("/>", src.indexOf("<input")));
  assert.match(input, /className="[^"]*\btext-base md:text-\[13px\][^"]*"/);
  assert.doesNotMatch(input, /(?<!md:)text-\[13px\]/);
});

test("the header search input is 16px below md in the mobile sheet and sets no inline font size", () => {
  // The header's SearchBar lives in search-bar.tsx.
  const src = readFileSync("src/components/layout/search-bar.tsx", "utf8");
  const at = src.indexOf('role="combobox"');
  const input = src.slice(src.lastIndexOf("<input", at), src.indexOf("/>", at));
  assert.match(input, /variant === "full" \? "text-base md:text-sm"/);
  assert.doesNotMatch(input, /fontSize/);
});

test("globals.css floors every text control at 16px on a touch device, whatever utility or inline size it carries", async () => {
  const tailwind = dirname(fileURLToPath(import.meta.resolve("tailwindcss/package.json")));
  const globals = resolve("src/app/globals.css");
  const { build } = await compile(readFileSync(globals, "utf8"), {
    base: dirname(globals),
    loadStylesheet: async (id: string, base: string) => {
      const path = id === "tailwindcss" ? resolve(tailwind, "index.css") : resolve(base, id);
      return { path, base: dirname(path), content: readFileSync(path, "utf8") };
    },
  });
  const css = postcss.parse(build(["text-xs", "!text-xs"]));
  const layerOf = (rule: Rule) => {
    for (let p = rule.parent; p && p.type !== "root"; p = p.parent as typeof p) {
      if (p.type === "atrule" && (p as AtRule).name === "layer") return (p as AtRule).params;
    }
    return null;
  };

  const floors: Rule[] = [];
  let forced: Rule | null = null;
  css.walkRules((rule) => {
    rule.walkDecls("font-size", (d) => {
      if (!d.important) return;
      if (rule.selector.includes("textarea")) floors.push(rule);
      if (rule.selector === ".\\!text-xs") forced = rule;
    });
  });
  assert.equal(floors.length, 1);
  const [floor] = floors;
  assert.match((floor.parent as AtRule).params, /^\(pointer: ?coarse\)$/, "a mouse or trackpad is untouched");
  floor.walkDecls("font-size", (d) => { assert.equal(d.value, "16px"); });
  assert.match(floor.selector, /input:not\([^)]*checkbox/);
  assert.ok(/\bselect\b/.test(floor.selector));

  // Important declarations rank layers in REVERSE: the earlier layer wins, and
  // an unlayered one loses to every layer.
  const order = css.nodes.find((n): n is AtRule => n.type === "atrule" && n.name === "layer" && !n.nodes && n.params.includes("utilities"));
  assert.ok(order, "Tailwind declares its layer order");
  const layers = order.params.split(",").map((l) => l.trim());
  assert.ok(forced, "!text-xs compiles");
  assert.equal(layerOf(forced), "utilities");
  assert.equal(layerOf(floor), "base");
  assert.ok(layers.indexOf("base") >= 0 && layers.indexOf("base") < layers.indexOf("utilities"));
});
