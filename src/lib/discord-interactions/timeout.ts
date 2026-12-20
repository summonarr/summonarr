import type { Translator } from "@/lib/i18n/translate";
import { editOriginal, editsIdle } from "./reply";

export interface DiscordTimeoutOptions {
  // The clicked message is the SHARED admin-channel card (components/index.ts
  // SHARED_CARD_PREFIXES): `t` is then the channel's language, and the "taking
  // longer" line must not outlive the handler. A decider refused after the line
  // went out (no permission, maintenance, rate limit) is told so ephemerally and
  // never edits the card, so the line would stand above it for every admin.
  sharedCard?: boolean;
}

export function withDiscordTimeout(
  fn: () => Promise<void>,
  appId: string,
  token: string,
  t: Translator,
  timeoutMs = 25_000,
  opts: DiscordTimeoutOptions = {},
): void {
  let settled = false;
  let slowLineSent = false;
  const timer = setTimeout(() => {
    void (async () => {
      // A handler's final edit is its last await, so the timer can fire while
      // that edit is in flight. Let it land, give the handler a turn to finish,
      // and skip the line if it did — sent after the result, it would replace
      // it. Edits of one message go out in call order (editOriginal), so a line
      // sent here still lands before any later final edit.
      await editsIdle(token);
      if (settled) return;
      slowLineSent = true;
      await editOriginal(appId, token, { content: t("notify.bot.slow") });
    })().catch(() => {});
  }, timeoutMs);

  void fn()
    .catch((err) => {
      // Reported even after the "taking longer" line went out: that line promises
      // a result, and a handler that then fails would otherwise leave it standing.
      console.error("[interactions] handler error:", err);
      // Not on the shared card: the component handler already told the clicker
      // alone, and the card stays for a retry (the cleanup below clears the line).
      if (opts.sharedCard) return;
      void editOriginal(appId, token, {
        content: t("notify.bot.unexpected"),
      }).catch(() => {});
    })
    .finally(() => {
      settled = true;
      clearTimeout(timer);
      // The admin card is posted with empty content (discord-notify.ts) and every
      // final card edit writes `content: ""`, so clearing the line restores it
      // whatever the handler did. A content-only PATCH keeps the embed and
      // buttons; it queues behind the line (editOriginal keeps call order).
      if (opts.sharedCard && slowLineSent) {
        void editOriginal(appId, token, { content: "" }).catch(() => {});
      }
    });
}
