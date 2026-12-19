"use client";

import { useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import { useLiveEvents } from "@/hooks/use-live-events";

// Calls router.refresh() when a play history record is written so the stats
// cards, leaderboard, and recent-plays table reflect the new data — and once
// the live stream is back after a drop, since it has no replay.
// Debounced 1 s so a batch of simultaneous completions triggers one reload.
export function ActivityLiveRefresher() {
  const router = useRouter();
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  function scheduleRefresh() {
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      router.refresh();
    }, 1_000);
  }

  useLiveEvents((event) => {
    if (event.type !== "activity:history-updated") return;
    scheduleRefresh();
  }, {
    // The stream has no replay: a play recorded while it was down never
    // announces itself, so re-read the page once it is back. The same refresh
    // brings the Now playing grid the server's current reachability read.
    onReconnect: scheduleRefresh,
  });

  // Clear a pending refresh on unmount so navigating away within the debounce
  // window doesn't refresh the next route.
  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current);
  }, []);

  return null;
}
