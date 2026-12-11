import type { SupabaseClient } from "@supabase/supabase-js";
import { pickupState, type SupplierTour, type TourLine } from "@/lib/data/tournees";

/*
 * Retour des tournées au magasin (2026-12-11, user's mockup « Livreur · avant
 * le cutoff / Magasin · après le départ »).
 *
 * Livreur: « Je rentre au magasin » unlocks once the tournée's cutoff (order
 * deadline, Paramètres → Tournées) has passed — or the magasin allowed an
 * early departure — and every part is collected or flagged unavailable.
 * Magasin: told at once (« X est en route »), estimated arrival = departure +
 * the magasin's return time, a reminder 5 minutes before.
 * Database: migration 20261211020000 (the server applies the same rules).
 */

/** The reminder goes off this long before the estimated arrival. */
export const REMINDER_BEFORE_MS = 5 * 60_000;

export type DepartureGate = {
  /** Parts neither collected nor flagged. */
  toTreat: number;
  cutoffAt: string | null;
  cutoffPassed: boolean;
  /** Milliseconds until the cutoff (0 once passed). */
  untilCutoff: number;
  earlyApproved: boolean;
  earlyRequested: boolean;
  canLeave: boolean;
  /** Why the button is locked: « Cutoff non atteint · 2 références à traiter ». */
  reason: string;
};

export function departureGate(tour: SupplierTour, lines: TourLine[], now: number = Date.now()): DepartureGate {
  const toTreat = lines.filter((l) => l.tourId === tour.id && pickupState(l) === "pending").length;
  const cutoffAt = tour.cutoffAt ?? null;
  const cutoffMs = cutoffAt ? Date.parse(cutoffAt) : NaN;
  const cutoffPassed = !Number.isFinite(cutoffMs) || now >= cutoffMs;
  const earlyApproved = Boolean(tour.earlyApprovedAt);
  const reasons: string[] = [];
  if (!cutoffPassed && !earlyApproved) reasons.push("Cutoff non atteint");
  if (toTreat > 0) reasons.push(`${toTreat} référence${toTreat > 1 ? "s" : ""} à traiter`);
  return {
    toTreat,
    cutoffAt,
    cutoffPassed,
    untilCutoff: Number.isFinite(cutoffMs) ? Math.max(0, cutoffMs - now) : 0,
    earlyApproved,
    earlyRequested: Boolean(tour.earlyRequestedAt) && !earlyApproved,
    canLeave: reasons.length === 0,
    reason: reasons.join(" · "),
  };
}

/** « 1 h 20 » above an hour, « 14:32 » (minutes:seconds) below. */
export function countdownText(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = total % 60;
  if (h > 0) return `${h} h ${String(m).padStart(2, "0")}`;
  return `${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
}

/** « 12h35 » in Paris time. */
export function hhmm(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString("fr-FR", { timeZone: "Europe/Paris", hour: "2-digit", minute: "2-digit" }).replace(":", "h");
}

export function addMinutes(iso: string | null | undefined, minutes: number): string | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? new Date(t + minutes * 60_000).toISOString() : null;
}

/* ------------------------------------------------------------------ */
/*  Magasin: tournées on their way back, early departure requests     */
/* ------------------------------------------------------------------ */

export type ReturningTour = {
  tourId: string;
  tourName: string;
  tourDate: string;
  livreur: string;
  departedAt: string;
  eta: string;
  picked: number;
  unavailable: number;
};

export type EarlyRequest = {
  tourId: string;
  tourName: string;
  livreur: string;
  requestedAt: string | null;
  cutoffAt: string | null;
  picked: number;
  pending: number;
};

export type TourReturns = { returnMinutes: number; returning: ReturningTour[]; requests: EarlyRequest[] };

const text = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v : null);
const num = (v: unknown): number => (Number.isFinite(Number(v)) ? Number(v) : 0);

export function parseTourReturns(raw: unknown): TourReturns {
  const r = (raw ?? {}) as Record<string, unknown>;
  const list = (v: unknown) => (Array.isArray(v) ? (v as Record<string, unknown>[]) : []);
  return {
    returnMinutes: num(r.return_minutes) || 20,
    returning: list(r.returning).flatMap((t) => {
      const tourId = text(t.tour_id);
      const departedAt = text(t.departed_at);
      if (!tourId || !departedAt) return [];
      return [
        {
          tourId,
          tourName: text(t.tour_name) ?? "Tournée",
          tourDate: text(t.tour_date) ?? "",
          livreur: text(t.livreur) ?? "Le livreur",
          departedAt,
          eta: text(t.eta) ?? departedAt,
          picked: num(t.picked),
          unavailable: num(t.unavailable),
        },
      ];
    }),
    requests: list(r.requests).flatMap((t) => {
      const tourId = text(t.tour_id);
      if (!tourId) return [];
      return [
        {
          tourId,
          tourName: text(t.tour_name) ?? "Tournée",
          livreur: text(t.livreur) ?? "Le livreur",
          requestedAt: text(t.requested_at),
          cutoffAt: text(t.cutoff_at),
          picked: num(t.picked),
          pending: num(t.pending),
        },
      ];
    }),
  };
}

/** Where the counter is on a return: on its way, the reminder is due, late. */
export function returnPhase(t: Pick<ReturningTour, "eta">, now: number = Date.now()): "EN_ROUTE" | "IMMINENT" | "LATE" {
  const eta = Date.parse(t.eta);
  if (!Number.isFinite(eta) || now < eta - REMINDER_BEFORE_MS) return "EN_ROUTE";
  return now < eta ? "IMMINENT" : "LATE";
}

export function reminderAt(t: Pick<ReturningTour, "eta">): string | null {
  const eta = Date.parse(t.eta);
  return Number.isFinite(eta) ? new Date(eta - REMINDER_BEFORE_MS).toISOString() : null;
}

const MISSING = /could not find the function|does not exist|PGRST202/i;

/** Null while the database does not have the feature yet. */
export async function loadTourReturns(supabase: SupabaseClient): Promise<TourReturns | null> {
  const { data, error } = await supabase.rpc("tour_returns_status");
  if (error) {
    if (MISSING.test(`${error.code ?? ""} ${error.message}`)) return null;
    throw new Error(error.message);
  }
  return parseTourReturns(data);
}

async function call(supabase: SupabaseClient, fn: string, args: Record<string, unknown>): Promise<void> {
  const { error } = await supabase.rpc(fn, args);
  if (!error) return;
  if (MISSING.test(`${error.code ?? ""} ${error.message}`)) {
    throw new Error("Fonction pas encore disponible : la base du magasin doit être mise à jour.");
  }
  throw new Error(error.message);
}

export const requestEarlyDeparture = (supabase: SupabaseClient, tourId: string) =>
  call(supabase, "request_early_departure", { p_tour_id: tourId });

export const answerEarlyDeparture = (supabase: SupabaseClient, tourId: string, allow: boolean) =>
  call(supabase, "answer_early_departure", { p_tour_id: tourId, p_allow: allow });

export const markTourArrived = (supabase: SupabaseClient, tourId: string) => call(supabase, "mark_tour_arrived", { p_tour_id: tourId });

export const setTourReturnMinutes = (supabase: SupabaseClient, minutes: number) =>
  call(supabase, "set_tour_return_minutes", { p_minutes: minutes });

/** « Voir les pièces de la tournée »: Suivi des commandes, filtered on that tournée. */
export function tourPartsHref(tourName: string): string {
  return `/dashboard/commandes?tournee=${encodeURIComponent(tourName)}`;
}
