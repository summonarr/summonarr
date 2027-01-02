"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import { Loader2, Send, ShieldCheck } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { useHasMounted } from "@/hooks/use-has-mounted";
import { useLiveEvents } from "@/hooks/use-live-events";
import { withBasePath } from "@/lib/base-path";
import { useLocale, useT } from "@/components/i18n/i18n-provider";
import { COMMENT_MAX_CHARS } from "@/lib/request-comments";
import { useSummonarrSession } from "@/components/auth/summonarr-session-provider";
import { failedLoadState, isNearBottom, prependOlder, type ThreadLoadState } from "@/lib/client/thread-view";
import { fetchJson, jsonInit, timedFetch } from "@/lib/client/fetch-json";
import { threadCursorOf } from "@/lib/thread-cursor";
import { TRUNCATED_HEADER } from "@/lib/truncation";
import { mergeReload, readComment, readComments, type CommentData } from "./request-thread-data";

interface RequestThreadProps {
  requestId: string;
  /** True on the admin queue: the viewer is on the manager side of the thread. */
  viewerIsManager: boolean;
  /** The requester's original note and a decline reason, shown above the thread. */
  requestNote?: string | null;
  declineNote?: string | null;
  /** The thread is closed to the (non-manager) viewer: read-only. */
  closed?: boolean;
  defaultOpen?: boolean;
  /** Comment count known at render time; kept live from the thread once loaded. */
  initialCount?: number;
}

const COUNTER_AT = 1800;

// A collapsible comment thread under a request row. Loads on first open, then
// reloads on the live stream's request:comment event for this request. Bubbles
// follow the chat convention: the viewer's own comments are on the right.
export function RequestThread({
  requestId,
  viewerIsManager,
  requestNote,
  declineNote,
  closed = false,
  defaultOpen = false,
  initialCount = 0,
}: RequestThreadProps) {
  const [open, setOpen] = useState(defaultOpen);
  const [comments, setComments] = useState<CommentData[]>([]);
  const [count, setCount] = useState(initialCount);
  // Both pages that mount a thread re-read their rows when the live stream
  // comes back after a drop (LiveRefresh, the admin list's onReconnect), and a
  // closed thread learns the comments it missed from that new count. It only
  // ever raises the count: comments are never removed, and the viewer's own
  // sends may be counted here before the page's read sees them.
  const [seenInitialCount, setSeenInitialCount] = useState(initialCount);
  if (seenInitialCount !== initialCount) {
    setSeenInitialCount(initialCount);
    setCount((c) => Math.max(c, initialCount));
  }
  const [loadState, setLoadState] = useState<ThreadLoadState>("idle");
  const [body, setBody] = useState("");
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  // Whether comments older than the shown ones exist. Set by the first read and
  // by each "load older" answer, both from the route's X-Truncated header; a live
  // reload never changes it, since the merge keeps every comment already loaded.
  const [olderState, setOlderState] = useState<"unknown" | "more" | "none">("unknown");
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderFailed, setOlderFailed] = useState(false);
  const olderCtrlRef = useRef<AbortController | null>(null);
  // The thread's own scroll box — the only thing ever scrolled, so a reload
  // never moves the page (scrollIntoView scrolls every scrollable ancestor).
  const listRef = useRef<HTMLDivElement>(null);
  // Follow the newest comment on open and after the viewer's own send; a live
  // reload follows only a reader who was already at the bottom.
  const stickRef = useRef(true);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const { session } = useSummonarrSession();
  // Guardrail 16: dates differ between server and browser locale/timezone.
  const mounted = useHasMounted();
  const t = useT();
  const loadSeqRef = useRef(0);
  // The viewer's own comments appended here that no reload has returned yet.
  const pendingRef = useRef(new Set<string>());

  const load = useCallback(
    async (signal?: AbortSignal, { silent = false }: { silent?: boolean } = {}) => {
      const seq = ++loadSeqRef.current;
      if (!silent) setLoadState("loading");
      // A plain timed fetch, not fetchJson: whether older comments remain is the
      // route's X-Truncated header, which fetchJson does not expose.
      let data: unknown;
      let truncated: boolean;
      try {
        const res = await timedFetch(withBasePath(`/api/requests/${requestId}/comments`), { signal });
        if (!res.ok || res.redirected) throw new Error(`status ${res.status}`);
        data = await res.json();
        truncated = res.headers.get(TRUNCATED_HEADER) === "true";
      } catch {
        if (signal?.aborted) return;
        if (seq !== loadSeqRef.current) return;
        setLoadState((s) => failedLoadState(s, silent));
        return;
      }
      if (seq !== loadSeqRef.current) return;
      const el = listRef.current;
      stickRef.current = silent && el ? isNearBottom(el) : true;
      const list = readComments(data);
      for (const c of list) pendingRef.current.delete(c.id);
      const pending = new Set(pendingRef.current);
      setComments((prev) => mergeReload(list, prev, pending));
      // The list is capped by the route (its newest 500), so it never lowers
      // a count known to be higher; comments are never removed.
      setCount((c) => Math.max(c, list.length));
      // The route's own answer, never a guess from the list's length: a thread
      // of exactly the cap has nothing older to load.
      setOlderState((s) => (s === "unknown" ? (truncated ? "more" : "none") : s));
      setLoadState("ready");
    },
    [requestId],
  );

  useEffect(() => {
    if (!open) return;
    const ctrl = new AbortController();
    void load(ctrl.signal);
    return () => ctrl.abort();
  }, [open, load]);

  useEffect(() => () => olderCtrlRef.current?.abort(), []);

  // The page of comments older than the oldest shown (the route's `before`
  // cursor). The answer's X-Truncated header says whether still older ones remain.
  async function loadOlder() {
    const oldest = comments[0];
    if (!oldest || loadingOlder) return;
    olderCtrlRef.current?.abort();
    const ctrl = new AbortController();
    olderCtrlRef.current = ctrl;
    setLoadingOlder(true);
    setOlderFailed(false);
    try {
      const url = withBasePath(`/api/requests/${requestId}/comments?before=${encodeURIComponent(threadCursorOf(oldest))}`);
      const res = await timedFetch(url, { signal: ctrl.signal });
      if (!res.ok || res.redirected) throw new Error(`status ${res.status}`);
      const page = readComments(await res.json());
      stickRef.current = false;
      setComments((prev) => prependOlder(prev, page));
      setOlderState(res.headers.get(TRUNCATED_HEADER) === "true" ? "more" : "none");
    } catch {
      if (!ctrl.signal.aborted) setOlderFailed(true);
    } finally {
      if (!ctrl.signal.aborted) setLoadingOlder(false);
    }
  }

  // The ids on screen, for a live event naming a comment already shown.
  const shownIdsRef = useRef<ReadonlySet<string>>(new Set());
  useEffect(() => {
    shownIdsRef.current = new Set(comments.map((c) => c.id));
  }, [comments]);

  useLiveEvents(
    useCallback(
      (event) => {
        if (event.type !== "request:comment" || event.requestId !== requestId) return;
        // Already held (the viewer's own send, appended from its POST answer,
        // or a comment a reload returned): nothing new to read or count, so
        // the whole thread is not fetched again for its own echo.
        if (event.commentId && shownIdsRef.current.has(event.commentId)) return;
        if (open) void load(undefined, { silent: true });
        else setCount((c) => c + 1);
      },
      [requestId, open, load],
    ),
    {
      // The stream has no replay: a comment posted while it was down never
      // announces itself. An open thread re-reads; a closed one takes the
      // count from the page's own re-read (initialCount, above).
      onReconnect: () => {
        if (open) void load(undefined, { silent: true });
      },
    },
  );

  useEffect(() => {
    const el = listRef.current;
    if (!open || loadState !== "ready" || !el || !stickRef.current) return;
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  }, [comments, loadState, open]);

  async function send(e: React.FormEvent) {
    e.preventDefault();
    const text = body.trim();
    if (!text || sending) return;
    setSending(true);
    setSendError(null);
    const res = await fetchJson(withBasePath(`/api/requests/${requestId}/comments`), {
      init: jsonInit("POST", { body: text }),
      fallbackError: t("shared.thread.sendFailed"),
    });
    setSending(false);
    const created = res.ok ? readComment(res.data) : null;
    if (!created) {
      if (!res.ok && res.kind !== "invalid") {
        setSendError(res.status === 0 ? t("shared.thread.networkError") : res.error);
        return;
      }
      // Posted (a 2xx), but the answer isn't the comment (a proxy page, a
      // changed shape): clear the draft and re-read the thread rather than
      // invite a second send of a comment that was already saved.
      setBody("");
      void load(undefined, { silent: true });
      return;
    }
    setBody("");
    stickRef.current = true;
    // The live event for this comment can reload the thread first: nothing
    // to append then, but a new list still makes the scroll effect follow the send.
    pendingRef.current.add(created.id);
    setComments((prev) => (prev.some((c) => c.id === created.id) ? [...prev] : [...prev, created]));
    // The textarea is only read-only while sending, never disabled, so it
    // kept focus through a ⌘↵ send; after a click on Send this brings the
    // keyboard back to it.
    textareaRef.current?.focus();
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      // A real submit of the textarea's own form, so onSubmit gets a real event.
      e.currentTarget.form?.requestSubmit();
    }
  }

  // The viewer's own sends are in `comments` before any reload counts them.
  const shown = Math.max(count, comments.length);
  const label = shown > 0 ? t("requests.thread.showCount", { count: shown }) : t("requests.thread.show");

  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="ds-hover-tint"
        style={{
          marginTop: 6,
          padding: "3px 8px",
          borderRadius: 4,
          fontSize: 11.5,
          color: "var(--ds-fg-muted)",
          border: "1px solid var(--ds-border)",
          background: "var(--ds-bg-2)",
        }}
      >
        {open ? t("requests.thread.hide") : label}
      </button>

      {open && (
        <div
          style={{
            marginTop: 8,
            borderRadius: 8,
            border: "1px solid var(--ds-border)",
            background: "var(--ds-bg-1)",
          }}
        >
          <div ref={listRef} className="space-y-3 overflow-y-auto" style={{ padding: "12px 14px", maxHeight: 288 }}>
            {requestNote && (
              <p className="whitespace-pre-wrap break-words" style={{ fontSize: 11.5, color: "var(--ds-fg-muted)" }}>
                <span style={{ color: "var(--ds-fg-subtle)" }}>{t("requests.thread.requestNote")}: </span>
                {requestNote}
              </p>
            )}
            {declineNote && (
              <p className="whitespace-pre-wrap break-words" style={{ fontSize: 11.5, color: "var(--ds-fg-muted)" }}>
                <span style={{ color: "var(--ds-fg-subtle)" }}>{t("requests.thread.declineReason")}: </span>
                {declineNote}
              </p>
            )}

            {loadState === "loading" && (
              <div className="flex items-center gap-2 text-xs" style={{ color: "var(--ds-fg-subtle)" }}>
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                {t("shared.thread.loading")}
              </div>
            )}
            {loadState === "error" && (
              <div className="flex items-center gap-2">
                <p className="text-xs text-red-400">{t("shared.thread.loadFailed")}</p>
                <Button type="button" size="xs" variant="ghost" onClick={() => void load()}>
                  {t("shared.common.retry")}
                </Button>
              </div>
            )}
            {loadState === "ready" && comments.length === 0 && (
              <p className="text-xs" style={{ color: "var(--ds-fg-subtle)" }}>{t("shared.thread.empty")}</p>
            )}

            {loadState === "ready" && olderState === "more" && (
              <div className="flex items-center gap-2">
                <Button type="button" size="xs" variant="ghost" disabled={loadingOlder} onClick={() => void loadOlder()}>
                  {loadingOlder ? t("shared.thread.loadingOlder") : t("shared.thread.loadOlder")}
                </Button>
                {olderFailed && <p role="alert" className="text-xs text-red-400">{t("shared.thread.loadOlderFailed")}</p>}
              </div>
            )}

            {comments.map((c) => {
              // Mine = I wrote it. By role, another manager's reply sat on a
              // manager's own side; `viewerIsManager` is the no-session fallback.
              const isMine = session ? c.authorId === session.user.id : c.fromAdmin === viewerIsManager;
              return <CommentBubble key={c.id} comment={c} isMine={isMine} mounted={mounted} />;
            })}
          </div>

          {closed ? (
            <p className="text-xs" style={{ padding: "0 14px 12px", color: "var(--ds-fg-subtle)" }}>
              {t("requests.thread.closed")}
            </p>
          ) : (
            <form onSubmit={send} className="flex items-end gap-2" style={{ padding: "0 14px 12px" }}>
              <textarea
                ref={textareaRef}
                value={body}
                onChange={(e) => setBody(e.target.value)}
                onKeyDown={onKeyDown}
                placeholder={t("shared.thread.placeholder")}
                aria-label={t("shared.thread.message")}
                maxLength={COMMENT_MAX_CHARS}
                rows={2}
                // Read-only (not disabled) while sending: a disabled textarea drops
                // focus, so a keyboard user lost their place after every comment.
                readOnly={sending}
                aria-busy={sending || undefined}
                disabled={loadState !== "ready"}
                className="flex-1 resize-none rounded-lg border px-3 py-2 text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 read-only:opacity-50"
                style={{ background: "var(--ds-bg-2)", borderColor: "var(--ds-border)", color: "var(--ds-fg)" }}
              />
              {body.length > COUNTER_AT && (
                <span className="ds-mono shrink-0 self-end pb-2.5 text-[10px] tabular-nums" style={{ color: "var(--ds-fg-subtle)" }} aria-live="polite">
                  {body.length}/{COMMENT_MAX_CHARS}
                </span>
              )}
              <Button
                type="submit"
                size="sm"
                aria-label={t("shared.thread.send")}
                disabled={!body.trim() || sending || loadState !== "ready"}
                className="h-9 px-3 shrink-0 gap-1.5"
              >
                {sending ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}
              </Button>
            </form>
          )}
          {sendError && <p role="alert" className="text-xs text-red-400" style={{ padding: "0 14px 8px" }}>{sendError}</p>}
        </div>
      )}
    </div>
  );
}

function CommentBubble({ comment: c, isMine, mounted }: { comment: CommentData; isMine: boolean; mounted: boolean }) {
  const t = useT();
  const locale = useLocale();
  const authorName = c.author.name ?? c.author.email ?? t("shared.thread.unknownAuthor");
  return (
    <div className={`flex gap-2.5 ${isMine ? "flex-row-reverse" : "flex-row"}`}>
      <div
        className="w-6 h-6 rounded-full shrink-0 flex items-center justify-center text-[10px] font-bold mt-0.5"
        style={{
          background: c.fromAdmin ? "var(--ds-accent)" : "var(--ds-bg-3)",
          color: c.fromAdmin ? "var(--ds-accent-fg)" : "var(--ds-fg-muted)",
        }}
      >
        {c.fromAdmin ? <ShieldCheck className="w-3.5 h-3.5" /> : (authorName[0] ?? "?").toUpperCase()}
      </div>
      <div className={`flex flex-col gap-0.5 max-w-[75%] ${isMine ? "items-end" : "items-start"}`}>
        <div
          className={`px-3 py-2 rounded-2xl text-sm leading-relaxed whitespace-pre-wrap break-words ${isMine ? "rounded-tr-sm" : "rounded-tl-sm"}`}
          style={{
            background: c.fromAdmin ? "var(--ds-accent)" : "var(--ds-bg-3)",
            color: c.fromAdmin ? "var(--ds-accent-fg)" : "var(--ds-fg)",
          }}
        >
          {c.body}
        </div>
        <p className="text-[10px] px-1" style={{ color: "var(--ds-fg-subtle)" }}>
          {c.fromAdmin ? t("shared.thread.admin") : authorName} ·{" "}
          {mounted
            ? new Date(c.createdAt).toLocaleString(locale, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })
            : ""}
        </p>
      </div>
    </div>
  );
}
