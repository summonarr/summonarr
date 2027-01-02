// What a cache warm's 200 still left undone. The warm routes answer 200 with
// counts however far they got: titles whose fetch failed are in `failed`, and
// `quotaExhausted` marks a run the source's request limit (or a pause) stopped,
// whose unasked titles are in no counter at all. Shared by the ratings warm
// button and the cache panel, so neither calls such a run a success.
import type { Translator } from "@/lib/i18n/translate";

/** The lines naming what is missing; empty when the warm did everything. */
export function warmShortfall(t: Translator, data: unknown): string[] {
  const d = data && typeof data === "object" ? (data as { failed?: unknown; quotaExhausted?: unknown }) : {};
  const out: string[] = [];
  if (typeof d.failed === "number" && d.failed > 0) out.push(t("settings.form.cache.warm.failed", { count: d.failed }));
  if (d.quotaExhausted === true) out.push(t("settings.form.cache.warm.stopped"));
  return out;
}
