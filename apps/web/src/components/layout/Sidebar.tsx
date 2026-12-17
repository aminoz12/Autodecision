"use client";

import {
  ListTodo,
  Boxes,
  CarFront,
  ChartColumn,
  ChevronLeft,
  ChevronRight,
  CircleDollarSign,
  ClipboardPlus,
  FileText,
  LayoutDashboard,
  LifeBuoy,
  PackageCheck,
  Receipt,
  Route,
  Search,
  Settings,
  ShieldCheck,
  Store,
  Truck,
  type LucideIcon,
  Undo2,
  UserRound,
  Users,
  Briefcase,
  Warehouse,
  Wrench,
  X,
} from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useAuth } from "@/components/providers/AuthProvider";
import { countByDestination, useNotifications } from "@/components/providers/NotificationsProvider";
import { countRestockAlerts, RESTOCK_COUNT_EVENT } from "@/lib/data/saas";
import { countStockReminders, REMINDER_COUNT_EVENT } from "@/lib/data/stock-reminders";
import { FEATURES } from "@/lib/features";
import { createClient } from "@/lib/supabase/client";
import { cn } from "@/lib/utils";

type NavItem = { href: string; label: string; icon: LucideIcon };

/** « Stock » counts the parts waiting in « Pièces à recommander », not notifications. */
const STOCK_HREF = "/dashboard/stock";
/** « À réintégrer pour le stock » counts the references noted in the pense-bête and not yet back in stock (2026-11-13). */
const SHELVE_HREF = "/dashboard/stock/reintegrer";
type NavGroup = { label: string; items: NavItem[] };

const navGroups: NavGroup[] = [
  {
    label: "Activité",
    items: [
      { href: "/dashboard", label: "Tableau de bord", icon: LayoutDashboard },
      { href: "/dashboard/nouvelle-commande", label: "Nouvelle commande", icon: ClipboardPlus },
      { href: "/dashboard/commandes", label: "Suivi des commandes", icon: PackageCheck },
      { href: "/dashboard/tournees", label: "Tournée fournisseurs", icon: Route },
    ],
  },
  {
    label: "Pièces",
    items: [
      { href: STOCK_HREF, label: "Stock", icon: Boxes },
      { href: SHELVE_HREF, label: "À réintégrer pour le stock", icon: ListTodo },
      { href: "/dashboard/recherche-piece", label: "Recherche pièce", icon: Search },
    ],
  },
  {
    // Tout ce qui arrive à une pièce après qu'elle a été vendue.
    label: "Après-vente",
    items: [
      { href: "/dashboard/sav", label: "SAV & garanties", icon: LifeBuoy },
      { href: "/dashboard/vehicules", label: "Carnet véhicule", icon: CarFront },
      { href: "/dashboard/retours", label: "Retours", icon: Undo2 },
      { href: "/dashboard/avoirs", label: "Avoirs", icon: Receipt },
      { href: "/dashboard/consignes", label: "Consignes", icon: CircleDollarSign },
    ],
  },
  {
    label: "Partenaires",
    items: [
      { href: "/dashboard/clients", label: "Clients particuliers", icon: Users },
      { href: "/dashboard/garages", label: "Garages", icon: Wrench },
      { href: "/dashboard/pros", label: "Clients PRO", icon: Briefcase },
      { href: "/dashboard/livreurs", label: "Livreurs", icon: Truck },
    ],
  },
  {
    label: "Pilotage",
    items: [
      { href: "/dashboard/factures", label: "Factures", icon: FileText },
      { href: "/dashboard/rapports", label: "Rapports", icon: ChartColumn },
      { href: "/dashboard/parametres", label: "Paramètres", icon: Settings },
    ],
  },
  {
    // Personal: the signed-in member's own figures and leave requests.
    label: "Mon espace",
    items: [{ href: "/dashboard/mon-espace", label: "Mes stats & congés", icon: UserRound }],
  },
];

/** Visible only to the magasin ADMIN — team, accesses, suppliers. */
const adminGroup: NavGroup = {
  label: "Administration",
  items: [
    { href: "/admin", label: "Équipe & accès", icon: ShieldCheck },
    { href: "/dashboard/fournisseurs", label: "Fournisseurs", icon: Warehouse },
  ],
};

/*
 * The folded / open state lives on <html data-sidebar>: an inline script in
 * the root layout applies the remembered choice before the first paint, and
 * the CSS reads the attribute. React only mirrors it, through an observer.
 */
function readSidebarState(): boolean {
  return document.documentElement.getAttribute("data-sidebar") === "collapsed";
}
/** Phones and tablets: the top bar's menu button opens the drawer. */
export const OPEN_SIDEBAR_EVENT = "sidebar:open";

function subscribeSidebarState(onChange: () => void): () => void {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-sidebar"] });
  return () => observer.disconnect();
}

export function Sidebar() {
  const pathname = usePathname();
  const { profile } = useAuth();
  const [mobileOpen, setMobileOpen] = useState(false);
  const [orgName, setOrgName] = useState<string | null>(null);
  /** Desktop only: the menu folds to an icon rail so the page gets the room. */
  const collapsed = useSyncExternalStore(subscribeSidebarState, readSidebarState, () => false);
  const feed = useNotifications();
  const groups = useMemo<NavGroup[]>(
    // « Mon espace » (stats & congés) is hidden until its launch (FEATURES.monEspace); the
    // administrator never sees it anyway — their team board and the congés live in « Équipe & accès ».
    () => {
      const isAdmin = profile?.role === "ADMIN" && !profile.client_id;
      const groups = FEATURES.monEspace && !isAdmin ? navGroups : navGroups.filter((g) => g.label !== "Mon espace");
      return isAdmin ? [...groups, adminGroup] : groups;
    },
    [profile?.role, profile?.client_id],
  );
  /** Unread notifications per destination, shown as a counter next to the label. */
  const counts = useMemo(
    () => countByDestination(feed?.unreadHrefs ?? [], groups.flatMap((g) => g.items.map((i) => i.href))),
    [feed?.unreadHrefs, groups],
  );
  const [restockCount, setRestockCount] = useState(0);
  const [shelveCount, setShelveCount] = useState(0);

  function toggleCollapsed() {
    const next = !collapsed;
    document.documentElement.setAttribute("data-sidebar", next ? "collapsed" : "expanded");
    try {
      localStorage.setItem("sidebar", next ? "collapsed" : "expanded");
    } catch {
      /* private mode: the choice just isn't remembered */
    }
  }

  useEffect(() => {
    const open = () => setMobileOpen(true);
    window.addEventListener(OPEN_SIDEBAR_EVENT, open);
    return () => window.removeEventListener(OPEN_SIDEBAR_EVENT, open);
  }, []);

  // The drawer closes on Escape, like the other overlays.
  useEffect(() => {
    if (!mobileOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMobileOpen(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [mobileOpen]);

  useEffect(() => {
    if (!profile?.organization_id) return;
    let cancelled = false;
    const sb = createClient();
    sb.from("organizations")
      .select("name")
      .eq("id", profile.organization_id)
      .maybeSingle()
      .then(({ data }) => {
        if (!cancelled && data?.name) setOrgName(String(data.name));
      });
    return () => {
      cancelled = true;
    };
  }, [profile?.organization_id]);

  // Parts to re-order: re-read on every page change and each minute; the stock
  // page also pushes its own count as soon as a part is ordered or dismissed.
  useEffect(() => {
    const orgId = profile?.organization_id;
    if (!orgId) return;
    let cancelled = false;
    const refresh = () =>
      countRestockAlerts(createClient(), orgId).then(
        (n) => {
          if (!cancelled) setRestockCount(n);
        },
        () => {
          /* best-effort counter */
        },
      );
    const refreshShelve = () =>
      countStockReminders(createClient(), orgId).then(
        (n) => {
          if (!cancelled) setShelveCount(n);
        },
        () => {
          /* best-effort counter */
        },
      );
    void refresh();
    void refreshShelve();
    const timer = window.setInterval(() => {
      void refresh();
      void refreshShelve();
    }, 60_000);
    const onCount = (e: Event) => {
      const n = (e as CustomEvent<unknown>).detail;
      if (typeof n === "number") setRestockCount(n);
    };
    const onShelveCount = (e: Event) => {
      const n = (e as CustomEvent<unknown>).detail;
      if (typeof n === "number") setShelveCount(n);
    };
    window.addEventListener(RESTOCK_COUNT_EVENT, onCount);
    window.addEventListener(REMINDER_COUNT_EVENT, onShelveCount);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      window.removeEventListener(RESTOCK_COUNT_EVENT, onCount);
      window.removeEventListener(REMINDER_COUNT_EVENT, onShelveCount);
    };
  }, [profile?.organization_id, pathname]);

  const brand = orgName ?? "Mon magasin";

  function isActive(href: string): boolean {
    // « Stock » has a sub-page of its own in the menu: only the exact page lights it up.
    if (href === "/dashboard" || href === STOCK_HREF) return pathname === href;
    return pathname.startsWith(href);
  }

  return (
    <>
      {/* Sidebar */}
      <aside id="dashboard-sidebar" className={cn("sidebar", mobileOpen ? "sidebar--open" : "")}>
        {/* Desktop: fold the menu into an icon rail (the choice is remembered) */}
        <button
          type="button"
          className="sidebar-collapse-btn"
          onClick={toggleCollapsed}
          aria-label={collapsed ? "Afficher le menu" : "Réduire le menu"}
          title={collapsed ? "Afficher le menu" : "Réduire le menu"}
          aria-expanded={!collapsed}
        >
          {collapsed ? <ChevronRight className="h-4 w-4" /> : <ChevronLeft className="h-4 w-4" />}
        </button>

        {/* Brand */}
        <div className="sidebar-brand">
          <div className="sidebar-brand-content">
            <div className="sidebar-brand-icon-new">
              <Store className="h-5 w-5 text-white" />
            </div>
            <div className="sidebar-brand-text">
              <h1 className="sidebar-brand-name">{brand}</h1>
              <p className="sidebar-brand-sub">Comptoir</p>
            </div>
          </div>
          <button
            type="button"
            className="sidebar-close-btn"
            onClick={() => setMobileOpen(false)}
            aria-label="Fermer"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Navigation */}
        <nav className="sidebar-nav">
          {groups.map((group) => (
            <div key={group.label} className="sidebar-group">
              <p className="sidebar-group-label">{group.label}</p>
              <div className="sidebar-group-items">
                {group.items.map((item) => {
                  const Icon = item.icon;
                  const active = isActive(item.href);
                  const badge = item.href === STOCK_HREF ? restockCount : item.href === SHELVE_HREF ? shelveCount : counts[item.href];
                  const badgeTitle =
                    item.href === STOCK_HREF
                      ? `${badge} pièce(s) à recommander`
                      : item.href === SHELVE_HREF
                        ? `${badge} pièce(s) à remettre en stock (pense-bête)`
                        : `${badge} notification(s) non lue(s)`;
                  return (
                    <Link
                      key={item.href}
                      href={item.href}
                      onClick={() => setMobileOpen(false)}
                      className={cn("sidebar-nav-item", active && "sidebar-nav-item--active")}
                      aria-current={active ? "page" : undefined}
                      aria-label={item.label}
                      title={collapsed ? item.label : undefined}
                    >
                      <Icon className="sidebar-nav-icon" />
                      <span className="sidebar-nav-label flex-1">{item.label}</span>
                      {badge ? (
                        <span className="sidebar-nav-badge" title={badgeTitle}>
                          {badge}
                        </span>
                      ) : null}
                    </Link>
                  );
                })}
              </div>
            </div>
          ))}
        </nav>
      </aside>

      {/* Mobile overlay */}
      {mobileOpen && (
        <button
          type="button"
          className="sidebar-overlay"
          aria-label="Fermer le menu"
          onClick={() => setMobileOpen(false)}
        />
      )}
    </>
  );
}
