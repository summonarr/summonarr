import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { authActive } from "@/lib/auth";
import { hasPermission, Permission } from "@/lib/permissions";
import { readPageMaintenance } from "@/lib/require-app-session";
import { MaintenancePage } from "@/components/layout/maintenance-page";
import { getTranslator } from "@/lib/i18n/server";

export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslator();
  return { title: t("shared.maintenance.title") };
}

// The maintenance wall a page render redirects a non-admin to
// (enforceMaintenance, require-app-session.ts) when Next skipped the (app)
// layout's own wall on a client navigation. DB-checked session read (guardrail
// 29); the redirects stay outside any try/catch. Nobody stays here once it no
// longer applies: maintenance off, or an admin, goes back to the app.
export default async function MaintenanceRoute() {
  const session = await authActive();
  if (!session) redirect("/login");
  const { enabled, message } = await readPageMaintenance();
  if (!enabled || hasPermission(session.user.permissions, Permission.ADMIN)) redirect("/");
  return <MaintenancePage message={message} />;
}
