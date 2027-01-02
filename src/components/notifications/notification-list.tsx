"use client";

import { useEffect, useRef, useState, type Ref } from "react";
import Link from "next/link";
import Image from "next/image";
import { Film, Tv2, Check, X, Bell, Trash2 } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { posterUrl } from "@/lib/tmdb-types";
import { withBasePath } from "@/lib/base-path";
import { useFocusReturn } from "@/hooks/use-focus-return";
import { useHasMounted } from "@/hooks/use-has-mounted";
import { useMinuteTick } from "@/hooks/use-minute-tick";
import { fetchJson, jsonInit } from "@/lib/client/fetch-json";
import { notificationHref } from "@/lib/notification-links";
import { requestBodyKey } from "@/lib/notification-render";
import { formatRelativeTimeLocalized } from "@/lib/relative-time";
import { useLocale, useT } from "@/components/i18n/i18n-provider";
import type { Translator } from "@/lib/i18n/translate";
import { EmptyState } from "@/components/ui/design";
import {
  NotificationPageSchema,
  useNotifications,
  withReadAt,
  type NotificationItem,
} from "@/components/notifications/notification-store";

// The same row the shared store holds (GET /api/notifications' item shape).
export type NotificationListItem = NotificationItem;

// The server already renders every row's body in the viewer's language
// (renderNotification, from the row's stored data — issue replies and
// resolutions included), so `body` is used as-is. Request-status rows are also
// re-rendered here from type + media type, with the same keys the server uses:
// that keeps rows written before the `data` column existed localized too.
// Exported for the header bell, so both surfaces localize the same rows.
export function notificationBody(n: Pick<NotificationListItem, "type" | "body" | "mediaType">, t: Translator): string {
  const key = requestBodyKey(n.type, n.mediaType);
  return key ? t(key) : n.body;
}

// A mutation's answer: only whether the route took it (the bodies carry
// nothing this list reads). A 2xx with an unreadable body still happened.
async function sent(url: string, init: RequestInit): Promise<boolean> {
  const res = await fetchJson(withBasePath(url), { init });
  return res.ok || res.kind === "invalid";
}

// One notification: poster, title, body and age (mounted-gated by the caller,
// guardrail 16), with its mark-read and remove buttons.
function NotificationRow({
  n,
  when,
  linkRef,
  removeRef,
  onMarkRead,
  onRemove,
  t,
}: {
  n: NotificationListItem;
  when: string;
  linkRef: Ref<HTMLAnchorElement>;
  removeRef: Ref<HTMLButtonElement>;
  onMarkRead: (id: string) => void;
  onRemove: (id: string) => void;
  t: Translator;
}) {
  const poster = posterUrl(n.posterPath, "w342");
  return (
    <div
      className={`flex items-start transition-colors border border-[var(--ds-border)] hover:bg-[var(--ds-bg-3)] ${
        n.readAt ? "bg-[var(--ds-bg-1)]" : "bg-[var(--ds-bg-2)]"
      }`}
      style={{ gap: 14, padding: 14, borderRadius: 8 }}
    >
      <Link ref={linkRef} href={notificationHref(n)} className="flex items-start flex-1 min-w-0 group" style={{ gap: 14 }}>
        <span
          className="relative shrink-0 overflow-hidden"
          style={{ width: 44, height: 66, borderRadius: 4, background: "var(--ds-bg-3)", border: "1px solid var(--ds-border)" }}
        >
          {poster ? (
            <Image src={poster} alt="" fill className="object-cover" sizes="44px" />
          ) : (
            <span className="flex items-center justify-center h-full" style={{ color: "var(--ds-fg-subtle)" }}>
              {n.mediaType === "TV" ? <Tv2 style={{ width: 16, height: 16 }} /> : <Film style={{ width: 16, height: 16 }} />}
            </span>
          )}
        </span>
        <span className="block min-w-0 flex-1">
          <span
            className="block font-medium transition-colors group-hover:text-[var(--ds-accent-text)]"
            style={{ fontSize: 14, color: "var(--ds-fg)" }}
          >
            {n.title}
          </span>
          <span className="block" style={{ fontSize: 12, color: "var(--ds-fg-muted)", lineHeight: 1.4, marginTop: 2 }}>{notificationBody(n, t)}</span>
          <span className="ds-mono block" style={{ fontSize: 10.5, color: "var(--ds-fg-subtle)", marginTop: 3 }}>{when}</span>
        </span>
      </Link>
      <div className="flex flex-col items-center shrink-0" style={{ gap: 2, margin: "-6px -6px 0 0" }}>
        {!n.readAt && (
          <button
            type="button"
            onClick={() => onMarkRead(n.id)}
            aria-label={t("personal.notifications.markRead")}
            title={t("personal.notifications.markRead")}
            className="ds-hover-tint inline-flex items-center justify-center"
            style={{ width: 40, height: 40, borderRadius: 6, color: "var(--ds-accent-text)" }}
          >
            <Check style={{ width: 15, height: 15 }} />
          </button>
        )}
        <button
          ref={removeRef}
          type="button"
          onClick={() => onRemove(n.id)}
          aria-label={t("personal.notifications.removeAria")}
          title={t("personal.notifications.remove")}
          className="ds-hover-tint inline-flex items-center justify-center"
          style={{ width: 40, height: 40, borderRadius: 6, color: "var(--ds-fg-subtle)" }}
        >
          <X style={{ width: 15, height: 15 }} />
        </button>
      </div>
    </div>
  );
}

export function NotificationList({ initialItems, initialTotal }: { initialItems: NotificationListItem[]; initialTotal: number }) {
  const [items, setItems] = useState(initialItems);
  const [total, setTotal] = useState(initialTotal);
  const [hasMore, setHasMore] = useState(initialItems.length < initialTotal);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Two-step "Clear all": the first click swaps the link for a confirm + Cancel
  // pair (mirrors vote-actions' dismiss) — it deletes every notification.
  const [confirmingClear, setConfirmingClear] = useState(false);
  // Every control that acts on the list goes away with what it did (a row, its
  // check mark, "Mark all read", the confirm): focus moves to what is left.
  const focus = useFocusReturn();
  const mounted = useHasMounted();
  // Keeps "2 minutes ago" moving on a page left open.
  useMinuteTick();
  const t = useT();
  const locale = useLocale();
  // A counter bumped every time the whole list is replaced (clearAll, or a burst
  // of new rows below). removeOne notes the value when it starts; if it changed
  // by the time its delete fails, it skips putting the row back — otherwise a
  // failed single delete could resurrect a row that a successful clear-all
  // already removed on the server.
  // (Same pattern as watch-history-list's filterGen.)
  const listGen = useRef(0);
  // The header bell and the mobile badge read the shared store, which only
  // re-fetches on its 60s poll / SSE request+issue events — none of which fire
  // for a read or a delete. Without this nudge, "Mark all read" here left the
  // bell showing the old unread count on the same screen for up to a minute.
  const { items: storeItems, total: storeTotal, hasOlder: storeHasOlder, readAllGen, reload: reloadStore, markAllReadConfirmed: markAllReadInStore } = useNotifications();
  // Every row this list has ever held (shown, loaded, removed) and the newest
  // createdAt among them. Only a store row newer than that and never seen is
  // a NEW notification to prepend; a row this page removed, or cleared, is
  // never brought back from a store that has not re-fetched yet.
  const seen = useRef({ ids: new Set(initialItems.map((n) => n.id)), newest: initialItems[0]?.createdAt ?? "" });
  const readAllGenSeen = useRef(readAllGen);
  // How many "mark all read" writes the server has confirmed. A single
  // mark-read that fails notes it, so its rollback never un-reads a row a
  // mark-all confirmed while it was in flight; loadMore notes it for a page
  // read before the mark-all committed.
  const readAllConfirmed = useRef(0);
  // The latest `total`, for loadMore to compare the server's count against.
  const totalRef = useRef(initialTotal);
  useEffect(() => {
    totalRef.current = total;
  }, [total]);
  // Rows a Load more answer's `total` already counted that the store has not
  // delivered yet. They arrive later as new rows and must not be counted twice.
  const countedAhead = useRef(0);
  // Rows this page removed: a delete in flight, or one the server took. A Load
  // more page read before the delete committed still lists such a row, and
  // appending it left a ghost. A failed delete takes its id back out.
  const gone = useRef(new Set<string>());

  // The other direction (store → this page). The bell marks everything read
  // and live events re-fetch the store; without this, this page kept showing
  // rows as unread and missed new ones until a full reload. new Date() is in
  // an effect, never in render (guardrail 16).
  useEffect(() => {
    if (readAllGen === readAllGenSeen.current) return;
    readAllGenSeen.current = readAllGen;
    readAllConfirmed.current += 1;
    // The server marked EVERY row read, including the older pages loaded here
    // that the store (one page) doesn't hold.
    setItems((cur) => {
      if (!cur.some((n) => !n.readAt)) return cur;
      const at = new Date().toISOString();
      return cur.map((n) => (n.readAt ? n : { ...n, readAt: at }));
    });
  }, [readAllGen]);

  useEffect(() => {
    if (storeItems.length === 0) return;
    const s = seen.current;
    const fresh = storeItems.filter((n) => !s.ids.has(n.id) && n.createdAt > s.newest);
    for (const n of fresh) {
      s.ids.add(n.id);
      if (n.createdAt > s.newest) s.newest = n.createdAt;
    }
    // A whole page of new rows with more behind it doesn't reach back to this
    // list: the rows in between were never read. Start over from the store's
    // page, so Load more walks through them instead of past them.
    if (fresh.length === storeItems.length && storeHasOlder) {
      listGen.current += 1;
      countedAhead.current = 0;
      setItems(fresh);
      setTotal((n) => storeTotal ?? n + fresh.length);
      setHasMore(true);
      return;
    }
    const readAt = new Map(storeItems.flatMap((n) => (n.readAt ? [[n.id, n.readAt] as const] : [])));
    setItems((cur) => {
      const marked = cur.some((n) => !n.readAt && readAt.has(n.id))
        ? cur.map((n) => (!n.readAt && readAt.has(n.id) ? { ...n, readAt: readAt.get(n.id) ?? n.readAt } : n))
        : cur;
      // The store is newest-first, as this list is.
      return fresh.length > 0 ? [...fresh, ...marked] : marked;
    });
    // A Load more answer may have counted some of these already.
    const uncounted = Math.max(0, fresh.length - countedAhead.current);
    countedAhead.current = Math.max(0, countedAhead.current - fresh.length);
    if (uncounted > 0) setTotal((n) => n + uncounted);
  }, [storeItems, storeTotal, storeHasOlder]);

  const anyUnread = items.some((n) => !n.readAt);

  async function markAllRead() {
    // The store's markAllRead, so the badge clears with the list and there is
    // one copy of the request. This list flips its own rows first (it holds
    // older pages the store doesn't) and tracks exactly which, so a rollback
    // restores their read state alone: a whole-list snapshot repaints rows a
    // concurrent remove or clear-all already deleted server-side.
    const flipped = new Set(items.filter((n) => !n.readAt).map((n) => n.id));
    focus.returnTo("list");
    setItems((cur) => withReadAt(cur, flipped, new Date().toISOString()));
    // Roll back on a clean 4xx/5xx too (not just a network error) so the list
    // can't show read locally while the server still has them unread.
    if (!(await markAllReadInStore())) {
      setItems((cur) => withReadAt(cur, flipped, null));
      return;
    }
    readAllConfirmed.current += 1;
  }
  async function markOneRead(id: string) {
    const flipped = new Set(items.some((n) => n.id === id && !n.readAt) ? [id] : []);
    const readAllBefore = readAllConfirmed.current;
    focus.returnTo(`row:${id}`);
    setItems((cur) => withReadAt(cur, flipped, new Date().toISOString()));
    if (!(await sent("/api/notifications", jsonInit("POST", { ids: [id] })))) {
      // A "mark all read" confirmed meanwhile read this row on the server too.
      if (readAllConfirmed.current === readAllBefore) setItems((cur) => withReadAt(cur, flipped, null));
      return;
    }
    void reloadStore();
  }
  async function removeOne(id: string) {
    const gen = listGen.current;
    // Restore only THIS row on failure. A whole-list snapshot resurrected any
    // other row removed (successfully, server-side) while this delete was in
    // flight — the same reason markAllRead tracks its own rows.
    const index = items.findIndex((n) => n.id === id);
    if (index === -1) return;
    const removed = items[index];
    const neighbour = items[index + 1] ?? items[index - 1];
    focus.returnTo(neighbour ? `remove:${neighbour.id}` : "list");
    gone.current.add(id);
    setItems((cur) => cur.filter((n) => n.id !== id));
    setTotal((n) => Math.max(0, n - 1));
    // Selection via query param — DELETE bodies are stripped by some proxies.
    // If gen changed, a clear-all happened meanwhile — don't bring the row back.
    if (await sent(`/api/notifications?ids=${encodeURIComponent(id)}`, { method: "DELETE" })) {
      void reloadStore();
      return;
    }
    gone.current.delete(id);
    if (gen === listGen.current) {
      setItems((cur) => {
        if (cur.some((n) => n.id === id)) return cur;
        const next = [...cur];
        next.splice(Math.min(index, next.length), 0, removed);
        return next;
      });
      setTotal((n) => n + 1);
    }
  }
  async function clearAll() {
    focus.returnTo("list");
    setConfirmingClear(false);
    listGen.current += 1;
    const prevItems = items;
    const prevTotal = total;
    setItems([]);
    setTotal(0);
    setHasMore(false);
    countedAhead.current = 0;
    // Ask for "delete all" explicitly with ?all=1 (an empty request never means "all").
    if (!(await sent("/api/notifications?all=1", { method: "DELETE" }))) {
      // Merge, never replace: a notification the store delivered while the
      // DELETE was in flight is already in `seen`, so overwriting the list
      // would drop it until a reload. It stays on top of the restored rows.
      const prevIds = new Set(prevItems.map((n) => n.id));
      setItems((cur) => [...cur.filter((n) => !prevIds.has(n.id)), ...prevItems]);
      setTotal((n) => n + prevTotal);
      setHasMore(prevItems.length < prevTotal);
      return;
    }
    void reloadStore();
  }
  async function loadMore() {
    // A clear-all while this page is in flight wins: its GET may have been
    // served before the DELETE committed, and appending it would bring the
    // deleted rows (and pagination) back. A list started over meanwhile no
    // longer ends where this page begins.
    const gen = listGen.current;
    const readAllBefore = readAllConfirmed.current;
    setLoading(true);
    setError(null);
    const last = items[items.length - 1];
    const q = last ? `?cursor=${encodeURIComponent(`${last.createdAt}|${last.id}`)}` : "";
    const res = await fetchJson(withBasePath(`/api/notifications${q}`), { schema: NotificationPageSchema });
    setLoading(false);
    if (gen !== listGen.current) return;
    if (!res.ok) {
      // Always show an error on failure — otherwise a failed load looks the
      // same as having nothing more to load.
      setError(t("personal.common.loadMoreError"));
      return;
    }
    const data = res.data;
    for (const n of data.items) seen.current.ids.add(n.id);
    // A row this page removed (its delete still in flight, or committed after
    // this page was read) is not appended again.
    const page = data.items.filter((n) => !gone.current.has(n.id));
    // De-dup by id — a row could have shifted into an already-loaded page as
    // new notifications arrived since the last fetch.
    setItems((cur) => {
      const have = new Set(cur.map((n) => n.id));
      return [...cur, ...page.filter((n) => !have.has(n.id))];
    });
    // A "mark all read" confirmed while this page was in flight read its rows
    // on the server too, though the page may have been read before it.
    if (readAllConfirmed.current !== readAllBefore) {
      const unread = new Set(page.filter((n) => !n.readAt).map((n) => n.id));
      setItems((cur) => withReadAt(cur, unread, new Date().toISOString()));
    }
    if (data.total !== undefined) {
      // The removed rows the page still listed were counted by the server but
      // are already off this list's count.
      const serverTotal = Math.max(0, data.total - (data.items.length - page.length));
      // Anything the server counts beyond what this list knows of is a new row
      // the store has not delivered yet: remember it, so its arrival adds nothing.
      countedAhead.current += Math.max(0, serverTotal - totalRef.current);
      setTotal(serverTotal);
    }
    setHasMore(data.nextCursor != null);
  }

  // Only show the empty state when there is nothing left to load either. After
  // removing every loaded row one by one, older notifications may still exist
  // on the server, and the "Load more" button below must stay reachable.
  if (items.length === 0 && !hasMore) {
    return (
      <div ref={focus.refFor("list")} tabIndex={-1} className="outline-none">
        <EmptyState
          icon={Bell}
          title={t("personal.notifications.emptyTitle")}
          description={t("personal.notifications.emptyDescription")}
          cta={{ href: "/requests", label: t("personal.notifications.viewRequests") }}
        />
      </div>
    );
  }

  return (
    <div ref={focus.refFor("list")} tabIndex={-1} className="outline-none">
      <div className="flex items-center justify-end gap-3 flex-wrap" style={{ marginBottom: 10 }}>
        {anyUnread && (
          <Button type="button" variant="link" size="xs" onClick={markAllRead}>
            {t("personal.notifications.markAllRead")}
          </Button>
        )}
        {confirmingClear ? (
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={clearAll}
              autoFocus
              className="flex items-center gap-1.5 text-xs px-3 py-1.5 rounded-lg bg-red-600 text-[var(--ds-on-status)] hover:bg-[var(--ds-danger-hover)] transition-colors"
            >
              <Trash2 className="w-3 h-3" />
              {t("personal.notifications.clearAllConfirm")}
            </button>
            <button
              type="button"
              onClick={() => { focus.returnTo("clear"); setConfirmingClear(false); }}
              className="text-xs px-2 py-1.5 text-zinc-400 hover:text-zinc-100 transition-colors"
            >
              {t("personal.common.cancel")}
            </button>
          </div>
        ) : (
          <Button ref={focus.refFor("clear")} type="button" variant="link" size="xs" disabled={loading} onClick={() => setConfirmingClear(true)}>
            {t("personal.notifications.clearAll")}
          </Button>
        )}
      </div>

      <div className="flex flex-col" style={{ gap: 8 }}>
        {items.map((n) => (
          <NotificationRow
            key={n.id}
            n={n}
            when={mounted ? formatRelativeTimeLocalized(n.createdAt, locale) : ""}
            linkRef={focus.refFor(`row:${n.id}`)}
            removeRef={focus.refFor(`remove:${n.id}`)}
            onMarkRead={markOneRead}
            onRemove={removeOne}
            t={t}
          />
        ))}
      </div>

      {hasMore && (
        <div className="flex flex-col items-center gap-1.5" style={{ marginTop: 12 }}>
          <Button type="button" variant="outline" size="sm" onClick={loadMore} disabled={loading}>
            {loading ? t("personal.common.loading") : t("personal.common.loadMore", { count: Math.max(1, total - items.length) })}
          </Button>
          {error && (
            <span role="alert" aria-live="assertive" className="text-xs text-red-400">{error}</span>
          )}
        </div>
      )}
    </div>
  );
}
