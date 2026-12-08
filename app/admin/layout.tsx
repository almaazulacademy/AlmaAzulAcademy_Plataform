import type { Metadata } from "next";
import type { ReactNode } from "react";

import { AdminShell } from "@/components/admin/admin-shell";
import { requireAdmin } from "@/lib/admin/auth";
import { isCouponsAdminEnabled } from "@/lib/admin/coupons";
import { listAdminBases } from "@/lib/admin/data";
import { isSessionHistoryAdminEnabled } from "@/lib/admin/session-history";
import { isStandbyAdminEnabled } from "@/lib/admin/standby";
import { isWaitlistAdminEnabled } from "@/lib/admin/waitlist";

export const metadata: Metadata = {
  title: { default: "Painel", template: "%s | Painel Alma Azul" },
  robots: { index: false, follow: false },
};

export const dynamic = "force-dynamic";

export default async function AdminLayout({ children }: { children: ReactNode }) {
  const context = await requireAdmin();
  // A navegação nunca pode derrubar o painel: sem Supabase ou sem a migration,
  // o menu usa as bases conhecidas localmente.
  const { bases } = await listAdminBases().catch(() => ({ bases: [] }));
  return <AdminShell profile={context.profile} bases={bases} standbyEnabled={isStandbyAdminEnabled()} waitlistEnabled={isWaitlistAdminEnabled()} couponsEnabled={isCouponsAdminEnabled()} historyEnabled={isSessionHistoryAdminEnabled()}>{children}</AdminShell>;
}
