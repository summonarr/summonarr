"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import Image from "next/image";
import { Film, Tv2, X } from "@/components/icons";
import {
  Drawer,
  DrawerPortal,
  DrawerBackdrop,
  DrawerPopup,
  DrawerTitle,
  DrawerClose,
} from "@/components/ui/drawer";
import { Chip } from "@/components/ui/design";
import { IssueThread } from "@/components/issues/issue-thread";
import { ISSUE_MOBILE_QUERY } from "@/components/issues/desktop-issue-thread";
import { useHasMounted } from "@/hooks/use-has-mounted";
import { useMediaQuery } from "@/hooks/use-media-query";
import { ISSUE_STATUS_LABEL_KEY, ISSUE_STATUS_TONE, ISSUE_TYPE_LABEL_KEY, issueDateFormat } from "@/lib/status-labels";
import { useLocale, useT } from "@/components/i18n/i18n-provider";
import type { Translator } from "@/lib/i18n/translate";

export interface IssueDrawerPayload {
  id: string;
  title: string;
  posterUrl: string | null;
  mediaType: "MOVIE" | "TV";
  status: string;
  issueType: string;
  scope: string;
  seasonNumber: number | null;
  episodeNumber: number | null;
  note: string | null;
  resolution: string | null;
  createdAt: string;
  messageCount: number;
}

function scopeLabel(p: IssueDrawerPayload, t: Translator): string | null {
  if (p.scope === "EPISODE" && p.seasonNumber != null && p.episodeNumber != null) {
    return `S${String(p.seasonNumber).padStart(2, "0")}E${String(p.episodeNumber).padStart(2, "0")}`;
  }
  if (p.scope === "SEASON" && p.seasonNumber != null) {
    return t("personal.issues.season", { number: p.seasonNumber });
  }
  return null;
}

interface Props {
  selectedIssue: IssueDrawerPayload | null;
  closeHref: string;
}

export function IssueDetailMobileDrawer({ selectedIssue, closeHref }: Props) {
  const router = useRouter();
  // Gate every Date-in-render against post-mount so server-locale SSR doesn't disagree with
  // the browser-locale hydration pass (guardrail 16 in CLAUDE.md).
  const mounted = useHasMounted();
  const t = useT();
  const locale = useLocale();
  // Complement of the desktop pane's `xl` breakpoint (ISSUE_DESKTOP_QUERY in
  // desktop-issue-thread.tsx), so exactly one IssueThread mounts per
  // viewport. null (SSR/hydration) and false both render nothing.
  const isMobile = useMediaQuery(ISSUE_MOBILE_QUERY) === true;
  const [stickyIssue, setStickyIssue] = useState<IssueDrawerPayload | null>(
    selectedIssue,
  );
  // The dismissed payload, not its id: every server render passes a new object,
  // so tapping the same issue again before the close navigation lands opens it.
  const [closedIssue, setClosedIssue] = useState<IssueDrawerPayload | null>(null);

  if (selectedIssue && selectedIssue !== stickyIssue) {
    setStickyIssue(selectedIssue);
  }
  // Back can restore the cached page, with the very object that was dismissed.
  if (selectedIssue === null && closedIssue !== null) {
    setClosedIssue(null);
  }

  if (!isMobile) return null;

  const open = selectedIssue !== null && selectedIssue !== closedIssue;
  const issue = stickyIssue;
  const label = issue ? scopeLabel(issue, t) : null;

  return (
    <Drawer
      open={open}
      onOpenChange={(next) => {
        if (!next && open && selectedIssue) {
          setClosedIssue(selectedIssue);
          router.push(closeHref, { scroll: false });
        }
      }}
    >
      <DrawerPortal>
        <DrawerBackdrop />
        <DrawerPopup
          className="border-t"
          style={{
            background: "var(--ds-bg-1)",
            borderColor: "var(--ds-border)",
            maxHeight: "92dvh",
          }}
        >
          <DrawerTitle>
            {issue ? t("personal.issues.drawerTitle", { title: issue.title }) : t("personal.issues.drawerTitleEmpty")}
          </DrawerTitle>
          {issue && (
            <>
              <div
                className="shrink-0"
                style={{
                  padding: "0 16px 14px",
                  borderBottom: "1px solid var(--ds-border)",
                }}
              >
                <div className="flex items-start" style={{ gap: 12 }}>
                  <div
                    className="relative shrink-0 overflow-hidden"
                    style={{
                      width: 56,
                      aspectRatio: "2 / 3",
                      borderRadius: 4,
                      background: "var(--ds-bg-3)",
                    }}
                  >
                    {issue.posterUrl ? (
                      <Image
                        src={issue.posterUrl}
                        alt={issue.title}
                        fill
                        className="object-cover"
                        sizes="56px"
                      />
                    ) : (
                      <div
                        className="absolute inset-0 flex items-center justify-center"
                        style={{ color: "var(--ds-fg-subtle)" }}
                      >
                        {issue.mediaType === "MOVIE" ? (
                          <Film style={{ width: 18, height: 18 }} />
                        ) : (
                          <Tv2 style={{ width: 18, height: 18 }} />
                        )}
                      </div>
                    )}
                  </div>
                  <div className="flex-1 min-w-0">
                    <p
                      className="font-semibold"
                      style={{
                        fontSize: 14,
                        color: "var(--ds-fg)",
                        margin: 0,
                        wordBreak: "break-word",
                      }}
                    >
                      {issue.title}
                    </p>
                    <div
                      className="flex items-center flex-wrap"
                      style={{ gap: 6, marginTop: 6 }}
                    >
                      <Chip tone={ISSUE_STATUS_TONE[issue.status]}>
                        {ISSUE_STATUS_LABEL_KEY[issue.status] ? t(ISSUE_STATUS_LABEL_KEY[issue.status]) : issue.status}
                      </Chip>
                      <Chip>
                        {ISSUE_TYPE_LABEL_KEY[issue.issueType] ? t(ISSUE_TYPE_LABEL_KEY[issue.issueType]) : issue.issueType}
                      </Chip>
                      {label && <Chip>{label}</Chip>}
                    </div>
                    <p
                      className="ds-mono"
                      style={{
                        marginTop: 6,
                        fontSize: 10.5,
                        color: "var(--ds-fg-subtle)",
                      }}
                    >
                      {mounted
                        ? t("personal.issues.reported", { date: issueDateFormat(locale).format(new Date(issue.createdAt)) })
                        : ""}
                    </p>
                  </div>
                  <DrawerClose
                    className="shrink-0 inline-flex items-center justify-center"
                    style={{
                      width: 32,
                      height: 32,
                      borderRadius: 6,
                      border: "1px solid var(--ds-border)",
                      background: "var(--ds-bg-2)",
                      color: "var(--ds-fg-muted)",
                    }}
                    aria-label={t("personal.issues.close")}
                  >
                    <X style={{ width: 16, height: 16 }} />
                  </DrawerClose>
                </div>
                {issue.note && (
                  <p
                    className="whitespace-pre-wrap"
                    style={{
                      marginTop: 12,
                      padding: "8px 12px",
                      borderRadius: 4,
                      background: "var(--ds-bg-2)",
                      borderLeft:
                        "2px solid color-mix(in oklab, var(--ds-warning) 40%, transparent)",
                      fontSize: 12,
                      color: "var(--ds-fg-muted)",
                    }}
                  >
                    {issue.note}
                  </p>
                )}
                {issue.resolution && (
                  <p
                    className="italic"
                    style={{
                      marginTop: 8,
                      fontSize: 12,
                      color:
                        "color-mix(in oklab, var(--ds-success) 85%, var(--ds-fg))",
                    }}
                  >
                    {t("personal.issues.resolution", { text: issue.resolution })}
                  </p>
                )}
              </div>
              <IssueThread
                key={issue.id}
                issueId={issue.id}
                variant="panel"
              />
            </>
          )}
        </DrawerPopup>
      </DrawerPortal>
    </Drawer>
  );
}
