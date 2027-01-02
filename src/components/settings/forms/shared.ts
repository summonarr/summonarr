"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { withBasePath } from "@/lib/base-path";
import { apiErrorText } from "@/lib/client/api-error";
import type { Translator } from "@/lib/i18n/translate";
import { timedFetch } from "@/lib/client/fetch-json";

// Status types shared by the settings form files.
export type SaveStatus = "idle" | "saving" | "ok" | "error";
export type LoadStatus = "idle" | "loading" | "loaded" | "error";

// ── PATCH /api/settings ──────────────────────────────────────────────────────

/** What PATCH /api/settings answered. Never thrown: a failure is `ok: false`. */
export interface SettingsPatchResult {
  ok: boolean;
  /** The HTTP status; 0 when no answer arrived (offline, a reset connection). */
  status: number;
  /** The JSON body ({} when there was none, or it wasn't a JSON object). */
  data: Record<string, unknown>;
  /** The route's own reason for a failure; "" when it gave none. */
  error: string;
}

/**
 * Saved means a 2xx that SAYS `ok: true`. The settings route sends `ok` with
 * every answer it gives, so a 2xx without it never came from the route — a
 * reverse proxy's sign-in page, say — and is not "Saved".
 */
export function settingsPatchSucceeded(res: { ok: boolean; redirected?: boolean }, data: unknown): boolean {
  return res.ok && !res.redirected && typeof data === "object" && data !== null && (data as { ok?: unknown }).ok === true;
}

// The route tests a changed server, or sends the SMTP test email, before it
// answers, and each step of those has its own 30 s deadline. With the default
// 30 s here the browser always gave up first and the reason was lost.
const SETTINGS_PATCH_TIMEOUT_MS = 2 * 60_000;

export async function patchSettings(body: Record<string, unknown>): Promise<SettingsPatchResult> {
  let res: Response;
  try {
    res = await timedFetch(withBasePath("/api/settings"), {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }, SETTINGS_PATCH_TIMEOUT_MS);
  } catch {
    return { ok: false, status: 0, data: {}, error: "" };
  }
  const parsed: unknown = await res.json().catch(() => null);
  const data = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
  return { ok: settingsPatchSucceeded(res, data), status: res.status, data, error: apiErrorText(data, "") };
}

/**
 * The usual wording of a failure the route gave no reason for: no answer at
 * all, or the HTTP status. Pass it as a save's `failureText`.
 */
export function saveFailureText(t: Translator): (result: SettingsPatchResult) => string {
  return (r) => (r.status === 0 ? t("settings.common.networkError") : t("settings.common.saveFailedStatus", { status: r.status }));
}

// ── one form's save state ────────────────────────────────────────────────────

type StatusUpdate = SaveStatus | ((s: SaveStatus) => SaveStatus);

export interface SettingsSaver {
  /**
   * PATCH `body`. The status follows the answer, which is also returned. A
   * failure's message is the route's own reason, else `failureText(result)`
   * when given, else "" (the form shows its own "Failed to save").
   */
  save(
    body: Record<string, unknown>,
    failureText?: (result: SettingsPatchResult) => string,
  ): Promise<SettingsPatchResult>;
  /**
   * Every field edit calls this. It clears the last result, but never a save
   * in flight: that keeps Save locked (a second PATCH could finish first)
   * until the answer arrives, and the answer then reads "idle", not "Saved" —
   * the edit was not in the request.
   */
  edited(): void;
  /** Drops the pending fade. */
  cancel(): void;
  /**
   * On unmount: drops the fade, and a save still in flight then writes no
   * state and arms no timer (it still resolves with the answer).
   */
  dispose(): void;
  /** On mount (again, under StrictMode's remount): state writes resume. */
  activate(): void;
}

/**
 * The save state machine behind useSettingsSave, kept free of React so the
 * unit suite can drive it (tests/settings-save.test.mts).
 *
 * - A save cancels the previous save's fade timer: fired mid-flight it would
 *   unlock Save, or hide this save's result early.
 * - Only "Saved" fades (after `resetMs`); an error stays until the next edit
 *   or save, so the route's reason can be read.
 */
export function createSettingsSaver(opts: {
  setStatus: (update: StatusUpdate) => void;
  setMessage: (message: string) => void;
  resetMs?: number;
  patch?: (body: Record<string, unknown>) => Promise<SettingsPatchResult>;
  /** Every save the server took, even one answered after the form unmounted. */
  onSaved?: () => void;
}): SettingsSaver {
  const { setStatus, setMessage, onSaved } = opts;
  const resetMs = opts.resetMs ?? 3000;
  const patch = opts.patch ?? patchSettings;
  // Bumped on every edit. A save compares it with the value it was sent at.
  let editSeq = 0;
  let fade: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  const cancel = () => {
    if (fade) clearTimeout(fade);
    fade = null;
  };
  return {
    async save(body, failureText) {
      cancel();
      setStatus("saving");
      setMessage("");
      const sentAt = editSeq;
      // An injected patch that throws reads as no answer, never a stuck "saving".
      const result = await patch(body).catch((): SettingsPatchResult => ({ ok: false, status: 0, data: {}, error: "" }));
      if (result.ok) onSaved?.();
      // Unmounted meanwhile: nothing left to show the answer, and a fade armed
      // now would outlive the component.
      if (disposed) return result;
      if (result.ok) {
        // Edited since the click: the form now holds unsaved changes.
        setStatus(editSeq === sentAt ? "ok" : "idle");
      } else {
        setMessage(result.error || (failureText ? failureText(result) : ""));
        setStatus("error");
      }
      fade = setTimeout(() => setStatus((s) => (s === "ok" ? "idle" : s)), resetMs);
      return result;
    },
    edited() {
      editSeq += 1;
      setStatus((s) => (s === "saving" ? s : "idle"));
    },
    cancel,
    dispose() {
      disposed = true;
      cancel();
    },
    activate() {
      disposed = false;
    },
  };
}

/**
 * A settings form's save: `status` and the route's `message` for
 * SaveStatusMessage, `save(body)` for the submit, `edited()` for every field
 * change. Render the error as `message || t("settings.form.common.saveFailed")`.
 *
 * Every accepted save refreshes the router, so no form does it itself: the
 * layout's copies (site title, banner, nav flags) and the page's badges follow,
 * and browser Back can't bring back a cached tab whose form still holds — and
 * would save again — the old values. A form reads its `initial…` props once
 * (useState), so the refresh never touches what is being edited.
 */
export function useSettingsSave(
  resetMs = 3000,
  // A form that saves through its own route (not /api/settings) passes its
  // PATCH here; it answers a SettingsPatchResult like patchSettings does.
  patch?: (body: Record<string, unknown>) => Promise<SettingsPatchResult>,
) {
  const [status, setStatus] = useState<SaveStatus>("idle");
  const [message, setMessage] = useState("");
  const router = useRouter();
  const [saver] = useState(() => createSettingsSaver({ setStatus, setMessage, resetMs, patch, onSaved: () => router.refresh() }));
  useEffect(() => {
    saver.activate();
    return saver.dispose;
  }, [saver]);
  return { status, message, save: saver.save, edited: saver.edited };
}
