import type { SupabaseClient } from "@supabase/supabase-js";
import { KIND_LABEL, type PartKind } from "@/lib/data/tournees";

/*
 * « Pièce indisponible — À recommander ailleurs » (2026-12-11, user's mockup).
 *
 * When the livreur finds no part at the supplier (« Indisponible » on his
 * tournée), the counter must order it elsewhere. Every staff page shows a
 * banner and, once per new report, a popup with the part, who reported it and
 * the vendeur of the order; one vendeur takes it over (« Je prends en
 * charge »). The alert stays until the part is ordered again (« Changer de
 * fournisseur » / « Reporter la tournée »), received or given up.
 * Data: unavailable_part_alerts() / claim_unavailable_line() (migration 20261211010000).
 */

export type UnavailableAlert = {
  lineId: string;
  orderId: string;
  orderRef: string;
  reference: string;
  /** The supplier's own reference, when the vendeur noted one. */
  referenceCommande: string | null;
  designation: string;
  quantity: number;
  supplier: string | null;
  tourDate: string | null;
  tourName: string | null;
  kind: PartKind;
  client: string | null;
  vendeur: string | null;
  reportedBy: string | null;
  reportedAt: string | null;
  claimedById: string | null;
  claimedBy: string | null;
  claimedAt: string | null;
};

export { KIND_LABEL };

const text = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v : null);

export function parseUnavailableAlerts(raw: unknown): UnavailableAlert[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((r) => {
    const a = (r ?? {}) as Record<string, unknown>;
    const lineId = text(a.line_id);
    if (!lineId) return [];
    const kind = a.kind === "STOCK" || a.kind === "GARAGE" ? a.kind : "COMPTOIR";
    return [
      {
        lineId,
        orderId: String(a.order_id ?? ""),
        orderRef: String(a.order_ref ?? ""),
        reference: String(a.reference ?? ""),
        referenceCommande: text(a.reference_commande),
        designation: String(a.designation ?? ""),
        quantity: Number(a.quantity ?? 1) || 1,
        supplier: text(a.supplier),
        tourDate: text(a.tour_date),
        tourName: text(a.tour_name),
        kind,
        client: text(a.client),
        vendeur: text(a.vendeur),
        reportedBy: text(a.reported_by),
        reportedAt: text(a.reported_at),
        claimedById: text(a.claimed_by_id),
        claimedBy: text(a.claimed_by),
        claimedAt: text(a.claimed_at),
      },
    ];
  });
}

const MISSING = /could not find the function|does not exist|PGRST202/i;

/** Active alerts of the magasin; null while the database does not have them yet. */
export async function loadUnavailableAlerts(supabase: SupabaseClient): Promise<UnavailableAlert[] | null> {
  const { data, error } = await supabase.rpc("unavailable_part_alerts");
  if (error) {
    if (MISSING.test(`${error.code ?? ""} ${error.message}`)) return null;
    throw new Error(error.message);
  }
  return parseUnavailableAlerts(data);
}

export async function claimUnavailableLine(supabase: SupabaseClient, lineId: string): Promise<void> {
  const { error } = await supabase.rpc("claim_unavailable_line", { p_line_id: lineId });
  if (error) throw new Error(error.message);
}

/** « 11:48 » (Paris), or « 09/12 11:48 » when it is not today. */
export function alertTime(iso: string | null, now: Date = new Date()): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const day = (x: Date) => x.toLocaleDateString("fr-FR", { timeZone: "Europe/Paris" });
  const time = d.toLocaleTimeString("fr-FR", { timeZone: "Europe/Paris", hour: "2-digit", minute: "2-digit" });
  if (day(d) === day(now)) return time;
  return `${d.toLocaleDateString("fr-FR", { timeZone: "Europe/Paris", day: "2-digit", month: "2-digit" })} ${time}`;
}

/** The banner: how many parts to re-order and who is on it. */
export function alertsSummary(alerts: UnavailableAlert[]): { title: string; status: string; unclaimed: number } {
  const n = alerts.length;
  const claimed = alerts.filter((a) => a.claimedById);
  const unclaimed = n - claimed.length;
  const title = `${n} référence${n > 1 ? "s" : ""} à recommander`;
  let status: string;
  if (claimed.length === 0) status = "Aucune prise en charge";
  else if (n === 1) status = `Prise en charge par ${claimed[0].claimedBy ?? "un collègue"}`;
  else status = `${claimed.length} prise${claimed.length > 1 ? "s" : ""} en charge sur ${n}`;
  return { title, status, unclaimed };
}

/**
 * The alert that opens the popup by itself: the newest one nobody took over
 * and this tab has not shown yet (a report pops up once, not at every poll).
 */
export function alertToPopUp(alerts: UnavailableAlert[], seen: ReadonlySet<string>): UnavailableAlert | null {
  return alerts.find((a) => !a.claimedById && !seen.has(a.lineId)) ?? null;
}

/** Fired on window by « Voir la tournée » when the Tournées page is already open. */
export const OPEN_TOUR_LINE_EVENT = "autodecision:open-tour-line";
export type OpenTourLineDetail = { date: string | null; lineId: string };

export function tourLineHref(alert: Pick<UnavailableAlert, "tourDate" | "lineId">): string {
  const q = new URLSearchParams();
  if (alert.tourDate) q.set("date", alert.tourDate);
  q.set("ligne", alert.lineId);
  return `/dashboard/tournees?${q.toString()}`;
}
