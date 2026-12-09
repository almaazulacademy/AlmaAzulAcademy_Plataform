"use client";

import Image from "next/image";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import {
  BellRing,
  BookOpenCheck,
  CalendarClock,
  CalendarDays,
  ClipboardCheck,
  History,
  LayoutDashboard,
  LogOut,
  MapPin,
  Menu,
  Settings,
  TicketPercent,
  UsersRound,
  Waves,
  X,
} from "lucide-react";

import { ToastProvider, useToast } from "@/components/admin/toast-provider";
import { canManageTeam } from "@/lib/admin/roles";
import { cn } from "@/lib/utils";
import type { AdminBase, AdminProfile } from "@/lib/admin/types";

const operations = [
  { href: "/admin/sessoes", label: "Sessões", icon: CalendarDays },
  { href: "/admin/reservas", label: "Reservas", icon: BookOpenCheck },
  { href: "/admin/presenca", label: "Lista de Presença", icon: ClipboardCheck },
  { href: "/admin/experiencias", label: "Experiências", icon: Waves },
  { href: "/admin/configuracoes", label: "Configurações", icon: Settings },
];

// `document`: o item abre por navegação de documento (`<a href>` comum), não pela
// navegação client-side do Next. Só o Histórico de Experiências usa: ali a
// navegação do Next dentro da mesma rota trava (docs/session-history.md).
type NavItem = { href: string; label: string; icon: typeof LayoutDashboard; badge?: string; document?: boolean };

function AdminShellContent({ children, profile, bases, standbyEnabled, waitlistEnabled, couponsEnabled, historyEnabled }: { children: ReactNode; profile: AdminProfile; bases: AdminBase[]; standbyEnabled: boolean; waitlistEnabled: boolean; couponsEnabled: boolean; historyEnabled: boolean }) {
  const pathname = usePathname();
  const router = useRouter();
  const { notify } = useToast();
  const [mobileOpen, setMobileOpen] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);

  useEffect(() => {
    if (!mobileOpen) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = previousOverflow; };
  }, [mobileOpen]);

  // Em telas baixas o menu rola: mantém a página atual à vista (Marketing fica no fim).
  useEffect(() => {
    for (const item of document.querySelectorAll("nav[data-admin-nav] [aria-current='page']")) item.scrollIntoView({ block: "nearest" });
  }, [pathname, mobileOpen]);

  const logout = async () => {
    setLoggingOut(true);
    try {
      const response = await fetch("/api/auth/logout", { method: "POST" });
      if (!response.ok) throw new Error("Não foi possível encerrar a sessão.");
      router.replace("/login");
      router.refresh();
    } catch (error) {
      notify({ title: "Falha ao sair", description: error instanceof Error ? error.message : "Tente novamente.", variant: "error" });
      setLoggingOut(false);
    }
  };

  // O dashboard é separado por base: visão geral consolidada e uma entrada por
  // unidade, para entrar direto na operação de cada uma.
  const dashboard: NavItem[] = [
    { href: "/admin", label: "Visão geral", icon: LayoutDashboard },
    ...bases.map((base) => ({
      href: `/admin/bases/${base.slug}`,
      label: base.name,
      icon: MapPin,
      badge: base.status === "COMING_SOON" ? "Em breve" : base.status === "INACTIVE" ? "Inativa" : undefined,
    })),
  ];

  const renderItem = (item: NavItem) => {
    const active = item.href === "/admin" ? pathname === item.href : pathname.startsWith(item.href);
    const Icon = item.icon;
    const ItemLink = item.document ? "a" : Link;
    return (
      <ItemLink
        key={item.href}
        href={item.href}
        onClick={() => setMobileOpen(false)}
        aria-current={active ? "page" : undefined}
        className={cn(
          "flex items-center gap-3 rounded-2xl px-4 py-3 text-sm font-medium transition",
          active ? "bg-white text-ink shadow-sm" : "text-white/65 hover:bg-white/10 hover:text-white",
        )}
      >
        <Icon className="size-[18px] shrink-0" />
        <span className="min-w-0 flex-1 truncate">{item.label}</span>
        {item.badge ? (
          <span className={cn("rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.1em]", active ? "bg-sky-50 text-sky-800" : "bg-white/10 text-white/60")}>
            {item.badge}
          </span>
        ) : null}
      </ItemLink>
    );
  };

  const sidebar = (
    <aside className="flex h-full w-72 flex-col border-r border-white/10 bg-ink px-5 py-6 text-white">
      <div className="flex items-center justify-between px-2">
        <Link href="/admin" onClick={() => setMobileOpen(false)} aria-label="Dashboard Alma Azul">
          <Image src="/images/branding/alma-azul-logo-white.png" alt="Alma Azul" width={160} height={86} className="h-auto w-32" priority />
        </Link>
        <button type="button" onClick={() => setMobileOpen(false)} className="grid size-9 place-items-center rounded-full text-white/70 hover:bg-white/10 lg:hidden" aria-label="Fechar menu">
          <X className="size-5" />
        </button>
      </div>

      <nav data-admin-nav className="mt-10 space-y-6 overflow-y-auto" aria-label="Navegação administrativa">
        <div>
          <p className="px-4 pb-2 text-[11px] font-semibold uppercase tracking-[0.18em] text-white/35">Dashboard</p>
          <div className="space-y-1">{dashboard.map(renderItem)}</div>
        </div>
        <div>
          <p className="px-4 pb-2 text-[11px] font-semibold uppercase tracking-[0.18em] text-white/35">Operação</p>
          <div className="space-y-1">
            {[
              // "Stand-by" entra logo depois de Reservas, e só com o painel ligado.
              ...operations.flatMap((item) => item.href === "/admin/reservas" && standbyEnabled
                ? [item, { href: "/admin/stand-by", label: "Stand-by", icon: CalendarClock }]
                : [item])
                // "Lista de espera" vem em seguida (depois do Stand-by, se ele
                // existir), e só com o painel da lista ligado.
                .flatMap((item) => item.href === (standbyEnabled ? "/admin/stand-by" : "/admin/reservas") && waitlistEnabled
                  ? [item, { href: "/admin/lista-de-espera", label: "Lista de espera", icon: BellRing }]
                  : [item])
                // "Histórico de Experiências" logo depois da Lista de Presença,
                // só com o painel ligado (a rota também confere a flag no servidor).
                .flatMap((item) => item.href === "/admin/presenca" && historyEnabled
                  ? [item, { href: "/admin/historico", label: "Histórico de Experiências", icon: History, document: true }]
                  : [item]),
              ...(canManageTeam(profile.role) ? [{ href: "/admin/equipe", label: "Equipe", icon: UsersRound }] : []),
            ].map(renderItem)}
          </div>
        </div>
        {/* Marketing só existe com o painel de cupons ligado. ADMIN e OPERATOR veem; só o ADMIN altera. */}
        {couponsEnabled ? (
          <div>
            <p className="px-4 pb-2 text-[11px] font-semibold uppercase tracking-[0.18em] text-white/35">Marketing</p>
            <div className="space-y-1">{[{ href: "/admin/marketing/cupons", label: "Cupons de desconto", icon: TicketPercent }].map(renderItem)}</div>
          </div>
        ) : null}
      </nav>

      <div className="mt-auto border-t border-white/10 pt-5">
        <div className="px-3">
          <p className="truncate text-sm font-semibold">{profile.displayName}</p>
          <p className="mt-1 truncate text-xs text-white/45">{profile.email}</p>
        </div>
        <button
          type="button"
          onClick={logout}
          disabled={loggingOut}
          className="mt-4 flex w-full items-center gap-3 rounded-2xl px-4 py-3 text-sm font-medium text-white/65 transition hover:bg-white/10 hover:text-white disabled:opacity-50"
        >
          <LogOut className="size-[18px]" /> {loggingOut ? "Saindo..." : "Sair"}
        </button>
      </div>
    </aside>
  );

  return (
    <div className="min-h-screen bg-[#f3f5f1]">
      <div className="fixed inset-y-0 left-0 z-50 hidden lg:block">{sidebar}</div>
      {mobileOpen ? (
        <div className="fixed inset-0 z-50 bg-ink/55 backdrop-blur-sm lg:hidden" onMouseDown={(event) => {
          if (event.currentTarget === event.target) setMobileOpen(false);
        }}>
          {sidebar}
        </div>
      ) : null}
      <div className="lg:pl-72">
        <header className="sticky top-0 z-40 flex h-16 items-center justify-between border-b border-ink/10 bg-white/90 px-4 backdrop-blur-lg lg:hidden">
          <button type="button" onClick={() => setMobileOpen(true)} className="grid size-10 place-items-center rounded-full text-ink hover:bg-ink/5" aria-label="Abrir menu">
            <Menu className="size-5" />
          </button>
          <Image src="/images/branding/alma-azul-logo-dark.png" alt="Alma Azul" width={120} height={65} className="h-auto w-24" />
          <div className="size-10" />
        </header>
        <main className="mx-auto min-h-screen max-w-[1500px] p-5 sm:p-8 lg:p-10 xl:p-12">{children}</main>
      </div>
    </div>
  );
}

export function AdminShell({ children, profile, bases = [], standbyEnabled = false, waitlistEnabled = false, couponsEnabled = false, historyEnabled = false }: { children: ReactNode; profile: AdminProfile; bases?: AdminBase[]; standbyEnabled?: boolean; waitlistEnabled?: boolean; couponsEnabled?: boolean; historyEnabled?: boolean }) {
  return <ToastProvider><AdminShellContent profile={profile} bases={bases} standbyEnabled={standbyEnabled} waitlistEnabled={waitlistEnabled} couponsEnabled={couponsEnabled} historyEnabled={historyEnabled}>{children}</AdminShellContent></ToastProvider>;
}
