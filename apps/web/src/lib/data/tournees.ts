import type { SupabaseClient } from "@supabase/supabase-js";
import { DeliveryNetworkError, isNetworkError, LivreurDisabledError } from "@/lib/data/delivery";

/* ------------------------------------------------------------------ */
/*  Tournée fournisseurs — at each tournée the livreur collects, at    */
/*  every supplier, the parts the vendeurs ordered. The counter board  */
/*  (/dashboard/tournees) and the livreur's « Fournisseurs » tab read  */
/*  the same source: supplier_tour_board(date).                        */
/* ------------------------------------------------------------------ */

export type TourStatus = "PLANIFIEE" | "EN_COURS" | "TERMINEE";
export type PickupStatus = "PICKED_UP" | "UNAVAILABLE";
/** What the board shows for a part — received at the magasin wins over the pickup. */
export type PickupState = "received" | "picked" | "unavailable" | "pending";

export const TOUR_STATUS_LABEL: Record<TourStatus, string> = {
  PLANIFIEE: "Planifiée",
  EN_COURS: "En cours",
  TERMINEE: "Terminée",
};

export const PICKUP_STATE_LABEL: Record<PickupState, string> = {
  pending: "À récupérer",
  picked: "Récupérée",
  unavailable: "Indisponible",
  received: "Reçue au magasin",
};

/** The fixed tournées — same slots as computeTournee() and next_tournee(). */
export const STANDARD_TOURS: ReadonlyArray<{ name: string; slot: string }> = [
  { name: "Tournée 1", slot: "10:00" },
  { name: "Tournée 2", slot: "13:00" },
  { name: "Tournée 3", slot: "15:00" },
  { name: "Tournée 4", slot: "17:30" },
];

/** One tournée of the magasin's week: isodow weekday (1 = lundi … 7 = dimanche), departure and order cutoff "HH:MM". */
export type TourScheduleSlot = { weekday: number; name: string; slot: string; cutoff: string };
export type TourSchedule = TourScheduleSlot[];

export const WEEKDAY_LABELS = ["", "Lundi", "Mardi", "Mercredi", "Jeudi", "Vendredi", "Samedi", "Dimanche"] as const;

/** The week every magasin starts with: the four standard tournées Monday to Saturday, Sunday closed. */
export const DEFAULT_TOUR_SCHEDULE: TourSchedule = [1, 2, 3, 4, 5, 6].flatMap((weekday) =>
  STANDARD_TOURS.map((t, i) => ({ weekday, name: t.name, slot: t.slot, cutoff: ["09:30", "12:00", "14:30", "17:00"][i] })),
);

const HHMM = /^\d{2}:\d{2}$/;

/** The week as the server sends it (supplier_tour_board.schedule, tour_schedule rows); the default when empty. */
export function parseTourSchedule(json: unknown): TourSchedule {
  const out: TourSchedule = [];
  for (const raw of Array.isArray(json) ? json : []) {
    const r = (raw ?? {}) as Record<string, unknown>;
    const weekday = Number(r.weekday);
    const slot = String(r.slot ?? r.slot_start ?? "").slice(0, 5);
    const cutoff = String(r.cutoff ?? "").slice(0, 5);
    const name = typeof r.name === "string" ? r.name.trim() : "";
    if (weekday >= 1 && weekday <= 7 && name && HHMM.test(slot)) out.push({ weekday, name, slot, cutoff: HHMM.test(cutoff) ? cutoff : slot });
  }
  out.sort((a, b) => a.weekday - b.weekday || a.slot.localeCompare(b.slot));
  return out.length > 0 ? out : DEFAULT_TOUR_SCHEDULE;
}

/** isodow of a yyyy-mm-dd: 1 = lundi … 7 = dimanche. */
export function weekdayOf(ymd: string): number {
  const [y, m, d] = ymd.split("-").map(Number);
  const js = new Date(Date.UTC(y, (m || 1) - 1, d || 1)).getUTCDay();
  return js === 0 ? 7 : js;
}

/** The tournées of one day, in departure order. */
export function daySlots(schedule: TourSchedule, ymd: string): TourScheduleSlot[] {
  const weekday = weekdayOf(ymd);
  return schedule.filter((s) => s.weekday === weekday).sort((a, b) => a.slot.localeCompare(b.slot));
}

/** One colour per tournée of the day (by departure order). */
export const TOUR_COLORS = ["#0570DE", "#DF1B41", "#1EA672", "#ED6704", "#7C3AED", "#0E9CA5"];

/** One colour per vendeur, stable in the order of the team list. */
export const VENDEUR_COLORS = ["#1EA672", "#DF1B41", "#0570DE", "#ED6704", "#7C3AED", "#0E9CA5", "#C2255C", "#8B5E34"];

export type SupplierTour = {
  id: string;
  name: string;
  /** Departure "HH:MM" (Paris). */
  slot: string | null;
  status: TourStatus;
  startedAt: string | null;
  completedAt: string | null;
  /** Instruction from the magasin to the livreur. */
  note: string | null;
  livreurId: string | null;
  livreurName: string | null;
  /*
   * Retour au magasin (migration 20261211020000; absent before it):
   * the order cutoff, after which the livreur may head back, the early
   * departure he asked for / the magasin allowed, his arrival.
   */
  cutoffAt?: string | null;
  arrivedAt?: string | null;
  earlyRequestedAt?: string | null;
  earlyApprovedAt?: string | null;
};

export type TourLine = {
  id: string;
  tourId: string;
  orderId: string;
  orderRef: string;
  supplierId: string;
  supplier: string;
  vendeurId: string | null;
  vendeur: string;
  reference: string;
  /** Supplier order reference, when the vendeur noted one. */
  referenceCommande: string | null;
  designation: string;
  quantity: number;
  received: number;
  receptionStatus: string;
  pickupStatus: PickupStatus | null;
  pickupAt: string | null;
  /** Who ticked it (display name). */
  pickupBy: string | null;
  isRestock: boolean;
  /** The crate the part goes to; null when the database RPC predates it. */
  kind: PartKind | null;
  /** Counter staff only — never sent to a livreur. */
  client: string | null;
  /**
   * The order already left for delivery with this livreur (« Livraison »
   * ticked when the order was created, or sent from « Commande à livrer »):
   * once picked up, the part goes to the garage, not back to the shop.
   * Null when the order is not out for delivery, or on a database RPC that
   * predates the field.
   */
  deliveryLivreurId: string | null;
  deliveryLivreur: string | null;
  /**
   * Who the part is delivered to (garage or client name), sent to the
   * livreur too for a part already out for delivery (migration 20261211020000).
   */
  deliveryClient?: string | null;
};

/**
 * Red « Livraison » tag on a part whose order is already out with a livreur,
 * with the client it goes to (user, 2026-12-13): « Livraison · Garage Dupont »
 * for this livreur's own delivery (or the counter), « Livraison · Garage
 * Dupont (Rachid) » when a colleague has it.
 */
export function deliveryTag(
  line: Pick<TourLine, "deliveryLivreurId" | "deliveryLivreur" | "deliveryClient" | "client">,
  livreurId: string | null,
): string | null {
  if (!line.deliveryLivreurId) return null;
  // The counter already knows the client of every line; a livreur gets it for deliveries only.
  const client = line.deliveryClient ?? line.client ?? null;
  const tag = client ? `Livraison · ${client}` : "Livraison";
  if (!livreurId || line.deliveryLivreurId === livreurId || !line.deliveryLivreur) return tag;
  return client ? `${tag} (${line.deliveryLivreur})` : `Livraison · ${line.deliveryLivreur}`;
}

/** The crate a picked part goes to: a garage order, a counter client, or the stock. */
export type PartKind = "GARAGE" | "COMPTOIR" | "STOCK";

export const KIND_LABEL: Record<PartKind, string> = {
  GARAGE: "Garage",
  COMPTOIR: "Comptoir",
  STOCK: "Stock",
};

/** A return the counter handed to the livreur: collect at the garage, or drop at the supplier. */
export type ReturnLeg = "GARAGE_TO_STORE" | "STORE_TO_SUPPLIER";

export type TourReturn = {
  id: string;
  tourId: string;
  leg: ReturnLeg;
  done: boolean;
  /** Return reference (RET-…). */
  ref: string | null;
  designation: string;
  /** Part reference, when the return is tied to an order line. */
  reference: string | null;
  orderRef: string | null;
  /** Units to collect (garage requests can be partial). */
  quantity: number;
  /** The garage (collect) or the supplier (drop). */
  destination: string;
  address: string | null;
  city: string | null;
  phone: string | null;
  /** Bon de retour number handed to the supplier. */
  slip: string | null;
  /** Instruction from the counter. */
  note: string | null;
  doneAt: string | null;
  doneBy: string | null;
};

export type SupplierTourBoard = {
  date: string;
  tours: SupplierTour[];
  lines: TourLine[];
  /** Livreur attitré par nom de tournée (comptoir seulement). */
  defaults: Record<string, { livreurId: string; livreurName: string }>;
  /** Parts to collect on the following days (orders after 17:00 go to the next day's Tournée 1). */
  upcoming: Array<{ date: string; count: number }>;
  /** Returns the counter handed to the day's tournées. */
  returns: TourReturn[];
  /** The magasin's week (Paramètres → Tournées). */
  schedule: TourSchedule;
  /** Minutes from the suppliers back to the magasin (estimated arrival); 20 by default. */
  returnMinutes: number;
};

/* ------------------------------------------------------------------ */
/*  Parsing                                                           */
/* ------------------------------------------------------------------ */

function text(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v : null;
}

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function parseTourStatus(v: unknown): TourStatus {
  return v === "EN_COURS" || v === "TERMINEE" ? v : "PLANIFIEE";
}

function parsePickupStatus(v: unknown): PickupStatus | null {
  return v === "PICKED_UP" || v === "UNAVAILABLE" ? v : null;
}

function parseKind(v: unknown): PartKind | null {
  return v === "GARAGE" || v === "COMPTOIR" || v === "STOCK" ? v : null;
}

function parseReturns(v: unknown): TourReturn[] {
  return (Array.isArray(v) ? v : [])
    .map((raw) => {
      const r = (raw ?? {}) as Record<string, unknown>;
      const leg = r.leg === "GARAGE_TO_STORE" || r.leg === "STORE_TO_SUPPLIER" ? r.leg : null;
      return {
        id: String(r.id ?? ""),
        tourId: String(r.tour_id ?? ""),
        leg: leg as ReturnLeg,
        done: r.status === "FAIT",
        ref: text(r.ref),
        designation: text(r.designation) ?? text(r.reference) ?? "Pièce",
        reference: text(r.reference),
        orderRef: text(r.order_ref),
        quantity: Math.max(1, Number(r.quantity) || 1),
        destination: text(r.destination) ?? (leg === "GARAGE_TO_STORE" ? "Garage" : "Fournisseur"),
        address: text(r.address),
        city: text(r.city),
        phone: text(r.phone),
        slip: text(r.slip),
        note: text(r.note),
        doneAt: text(r.done_at),
        doneBy: text(r.done_by),
      };
    })
    .filter((r) => r.id && r.tourId && r.leg);
}

/** supplier_tour_board() JSON → board; malformed rows are dropped. */
export function parseSupplierTourBoard(json: unknown): SupplierTourBoard {
  const r = (json && typeof json === "object" ? json : {}) as Record<string, unknown>;
  const tours = Array.isArray(r.tours) ? r.tours : [];
  const lines = Array.isArray(r.lines) ? r.lines : [];
  const defaults: SupplierTourBoard["defaults"] = {};
  for (const raw of Array.isArray(r.defaults) ? r.defaults : []) {
    const d = (raw ?? {}) as Record<string, unknown>;
    const name = text(d.tour_name);
    const livreurId = text(d.livreur_id);
    if (name && livreurId) defaults[name] = { livreurId, livreurName: text(d.livreur_name) ?? "Livreur" };
  }
  const upcoming = (Array.isArray(r.upcoming) ? r.upcoming : [])
    .map((raw) => {
      const u = (raw ?? {}) as Record<string, unknown>;
      return { date: text(u.date) ?? "", count: num(u.count) };
    })
    .filter((u) => u.date && u.count > 0)
    .sort((a, b) => a.date.localeCompare(b.date));
  return {
    date: text(r.date) ?? "",
    defaults,
    upcoming,
    returns: parseReturns(r.returns),
    schedule: parseTourSchedule(r.schedule),
    returnMinutes: num(r.return_minutes) || 20,
    tours: tours
      .map((raw) => {
        const t = (raw ?? {}) as Record<string, unknown>;
        return {
          id: String(t.id ?? ""),
          name: text(t.name) ?? "Tournée",
          slot: text(t.slot),
          status: parseTourStatus(t.status),
          startedAt: text(t.started_at),
          completedAt: text(t.completed_at),
          note: text(t.note),
          livreurId: text(t.livreur_id),
          livreurName: text(t.livreur_name),
          cutoffAt: text(t.cutoff_at),
          arrivedAt: text(t.arrived_at),
          earlyRequestedAt: text(t.early_requested_at),
          earlyApprovedAt: text(t.early_approved_at),
        };
      })
      .filter((t) => t.id),
    lines: lines
      .map((raw) => {
        const l = (raw ?? {}) as Record<string, unknown>;
        return {
          id: String(l.id ?? ""),
          tourId: String(l.tour_id ?? ""),
          orderId: String(l.order_id ?? ""),
          orderRef: String(l.order_ref ?? ""),
          supplierId: String(l.supplier_id ?? ""),
          supplier: text(l.supplier) ?? "Fournisseur",
          vendeurId: text(l.vendeur_id),
          vendeur: text(l.vendeur) ?? "Vendeur",
          reference: String(l.reference ?? ""),
          referenceCommande: text(l.reference_commande),
          designation: String(l.designation ?? ""),
          quantity: num(l.quantity),
          received: num(l.received),
          receptionStatus: String(l.reception_status ?? "PENDING"),
          pickupStatus: parsePickupStatus(l.pickup_status),
          pickupAt: text(l.pickup_at),
          pickupBy: text(l.pickup_by),
          isRestock: l.is_restock === true,
          kind: parseKind(l.kind),
          client: text(l.client),
          deliveryLivreurId: text(l.delivery_livreur_id),
          deliveryLivreur: text(l.delivery_livreur),
          deliveryClient: text(l.delivery_client),
        };
      })
      .filter((l) => l.id && l.tourId && l.supplierId),
  };
}

/* ------------------------------------------------------------------ */
/*  States & counts                                                   */
/* ------------------------------------------------------------------ */

export function pickupState(line: Pick<TourLine, "receptionStatus" | "pickupStatus">): PickupState {
  if (line.receptionStatus === "RECEIVED") return "received";
  if (line.pickupStatus === "PICKED_UP") return "picked";
  if (line.pickupStatus === "UNAVAILABLE" || line.receptionStatus === "NOT_RECEIVED") return "unavailable";
  return "pending";
}

export type TourStats = Record<PickupState, number> & {
  total: number;
  /** Récupérées + déjà reçues. */
  done: number;
};

export function tourStats(lines: TourLine[]): TourStats {
  const s: TourStats = { total: 0, pending: 0, picked: 0, unavailable: 0, received: 0, done: 0 };
  for (const l of lines) {
    s.total += 1;
    s[pickupState(l)] += 1;
  }
  s.done = s.picked + s.received;
  return s;
}

export function pct(part: number, total: number): number {
  return total > 0 ? Math.round((part / total) * 100) : 0;
}

/* ------------------------------------------------------------------ */
/*  Dates — tournées live on Paris dates and times                    */
/* ------------------------------------------------------------------ */

/** yyyy-mm-dd of `now` in Paris. */
export function parisDate(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Paris",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

export function addDays(ymd: string, days: number): string {
  const [y, m, d] = ymd.split("-").map(Number);
  const dt = new Date(Date.UTC(y, (m || 1) - 1, d || 1));
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

/** The first day from `ymd` on which the magasin runs a tournée (a closed day is skipped), `ymd` itself if nothing within two weeks. */
export function nextOpenDay(ymd: string, schedule: TourSchedule = DEFAULT_TOUR_SCHEDULE): string {
  for (let i = 0; i < 14; i++) {
    const day = addDays(ymd, i);
    if (daySlots(schedule, day).length > 0) return day;
  }
  return ymd;
}

/** « demain » when `ymd` is the day after `from`, else the weekday (« lundi »). */
export function nextDayWord(ymd: string, from: string): string {
  if (ymd === addDays(from, 1)) return "demain";
  const [y, m, d] = ymd.split("-").map(Number);
  return new Intl.DateTimeFormat("fr-FR", { weekday: "long", timeZone: "UTC" }).format(new Date(Date.UTC(y, (m || 1) - 1, d || 1)));
}

/** The instant of a Paris wall-clock time (whatever the browser time zone). */
export function parisDateTime(ymd: string, hhmm: string): Date {
  const [y, m, d] = ymd.split("-").map(Number);
  const [hh, mm] = hhmm.split(":").map(Number);
  const guess = Date.UTC(y, (m || 1) - 1, d || 1, hh || 0, mm || 0);
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Paris",
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(new Date(guess));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const seenInParis = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"));
  return new Date(guess - (seenInParis - guess));
}

/** "jeudi 01/08/2026" */
export function fmtBoardDate(ymd: string): string {
  const [y, m, d] = ymd.split("-").map(Number);
  if (!y || !m || !d) return ymd;
  return new Date(Date.UTC(y, m - 1, d, 12)).toLocaleDateString("fr-FR", {
    weekday: "long",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    timeZone: "UTC",
  });
}

/** "Demain", "Après-demain" or "jeu. 17/09" relative to `from`. */
export function fmtRelativeDay(ymd: string, from: string): string {
  if (ymd === addDays(from, 1)) return "Demain";
  if (ymd === addDays(from, 2)) return "Après-demain";
  const [y, m, d] = ymd.split("-").map(Number);
  if (!y || !m || !d) return ymd;
  return new Date(Date.UTC(y, m - 1, d, 12)).toLocaleDateString("fr-FR", {
    weekday: "short",
    day: "2-digit",
    month: "2-digit",
    timeZone: "UTC",
  });
}

/** "10:00" → "10H00" */
export function slotLabel(slot: string | null): string {
  return slot ? slot.replace(":", "H") : "—";
}

export function fmtHour(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? ""
    : d.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Paris" });
}

function fmtDuration(minutes: number): string {
  if (minutes >= 1440) {
    const days = Math.round(minutes / 1440);
    return `${days} j`;
  }
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, "0")}`;
}

/* ------------------------------------------------------------------ */
/*  Schedule                                                          */
/* ------------------------------------------------------------------ */

export type TourSlot = {
  key: string;
  name: string;
  slot: string | null;
  /** null: nothing ordered for this tournée yet (no delivery_tours row). */
  tour: SupplierTour | null;
  /** Departure order in the day — drives the colour. */
  index: number;
};

/**
 * The tournées of a day in departure order. The counter sees the fixed
 * tournées even when nothing is ordered yet; the livreur only the tours
 * the server returned for them.
 */
export function scheduleSlots(
  tours: SupplierTour[],
  withStandard: boolean,
  standard: ReadonlyArray<{ name: string; slot: string }> = STANDARD_TOURS,
): TourSlot[] {
  const used = new Set<string>();
  const slots: Omit<TourSlot, "index">[] = [];
  if (withStandard) {
    for (const s of standard) {
      const tour = tours.find((t) => t.name === s.name && !used.has(t.id)) ?? null;
      if (tour) used.add(tour.id);
      slots.push({ key: tour?.id ?? s.name, name: s.name, slot: tour?.slot ?? s.slot, tour });
    }
  }
  for (const tour of tours) {
    if (!used.has(tour.id)) slots.push({ key: tour.id, name: tour.name, slot: tour.slot, tour });
  }
  slots.sort((a, b) => (a.slot ?? "99:99").localeCompare(b.slot ?? "99:99") || a.name.localeCompare(b.name, "fr"));
  return slots.map((s, index) => ({ ...s, index }));
}

export function tourColor(index: number): string {
  return TOUR_COLORS[index % TOUR_COLORS.length];
}

/**
 * The standard tournée that follows one leaving at `slot` — the same rule as
 * next_standard_tour() in the database: 10h → 13h → 15h → 17h30 → 10h the
 * next tour day (never a Sunday). A tour without a slot goes to the next
 * morning. With `date` given, `date` in the result says which day that is.
 */
export function nextStandardTour(
  slot: string | null,
  date?: string,
  schedule: TourSchedule = DEFAULT_TOUR_SCHEDULE,
): { name: string; slot: string; nextDay: boolean; date?: string } {
  if (!date) {
    // No day known: the historical fixed sequence.
    if (slot && slot < "13:00") return { name: "Tournée 2", slot: "13:00", nextDay: false };
    if (slot && slot < "15:00") return { name: "Tournée 3", slot: "15:00", nextDay: false };
    if (slot && slot < "17:30") return { name: "Tournée 4", slot: "17:30", nextDay: false };
    return { name: "Tournée 1", slot: "10:00", nextDay: true };
  }
  const later = slot ? daySlots(schedule, date).find((s) => s.slot > slot) : undefined;
  if (later) return { name: later.name, slot: later.slot, nextDay: false, date };
  const day = nextOpenDay(addDays(date, 1), schedule);
  const first = daySlots(schedule, day)[0] ?? STANDARD_TOURS[0];
  return { name: first.name, slot: first.slot, nextDay: true, date: day };
}

/**
 * The next standard tournée from a moment: the next departure today, else the
 * first one of the next tour day (never a Sunday). Where a validated garage
 * return is handed to the livreur.
 */
export function nextTourFromNow(now: Date = new Date(), schedule: TourSchedule = DEFAULT_TOUR_SCHEDULE): { date: string; name: string; slot: string } {
  const today = parisDate(now);
  const hhmm = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Paris", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(now);
  const upcoming = daySlots(schedule, today).find((tour) => tour.slot > hhmm);
  if (upcoming) return { date: today, name: upcoming.name, slot: upcoming.slot };
  const day = nextOpenDay(addDays(today, 1), schedule);
  const first = daySlots(schedule, day)[0] ?? STANDARD_TOURS[0];
  return { date: day, name: first.name, slot: first.slot };
}

/** The tournée the server would give an order placed right now (same rule as the counter). */
export async function nextTourFromServer(supabase: SupabaseClient): Promise<{ date: string; name: string; slot: string }> {
  const { data, error } = await supabase.rpc("next_tournee");
  if (error) throw toTourError(error.message, error.code);
  const row = (Array.isArray(data) ? data[0] : data) as Record<string, unknown> | null;
  if (!row?.tour_date) throw new Error("Aucune tournée programmée : réglez les horaires dans Paramètres → Tournées.");
  return { date: String(row.tour_date), name: String(row.tour_name ?? "Tournée"), slot: String(row.tour_slot ?? "").slice(0, 5) };
}

/** Paramètres → Tournées: the magasin's week (the default one before it was ever saved). */
export async function loadTourSchedule(supabase: SupabaseClient): Promise<TourSchedule> {
  const { data, error } = await supabase.from("tour_schedule").select("weekday,name,slot_start,cutoff").order("weekday").order("slot_start");
  if (error) throw new Error(error.message);
  return parseTourSchedule(data);
}

export async function saveTourSchedule(supabase: SupabaseClient, week: TourSchedule): Promise<TourSchedule> {
  const { data, error } = await supabase.rpc("set_tour_schedule", { p_week: week });
  if (error) throw new Error(/administrator/i.test(error.message) ? "Seul l'administrateur du magasin peut modifier les tournées." : error.message);
  return parseTourSchedule(data);
}

export type ReturnStats = { total: number; done: number; left: number };

export function returnStats(returns: TourReturn[], leg?: ReturnLeg): ReturnStats {
  const list = leg ? returns.filter((r) => r.leg === leg) : returns;
  const done = list.filter((r) => r.done).length;
  return { total: list.length, done, left: list.length - done };
}

/**
 * The tournée to put forward: the one in progress, else a departure that
 * is late with parts still to collect, else the next departure, else the
 * last tournée of the day.
 */
export function focusSlot(
  slots: TourSlot[],
  date: string,
  pendingByTour: Map<string, number>,
  now: Date = new Date(),
): TourSlot | null {
  if (slots.length === 0) return null;
  const running = slots.find((s) => s.tour?.status === "EN_COURS");
  if (running) return running;
  const today = parisDate(now);
  if (date > today) return slots.find((s) => s.tour) ?? slots[0];
  if (date < today) return slots[slots.length - 1];
  const t = now.getTime();
  const departs = (s: TourSlot) => (s.slot ? parisDateTime(date, s.slot).getTime() : Number.POSITIVE_INFINITY);
  const late = slots.find(
    (s) => s.tour?.status === "PLANIFIEE" && departs(s) < t && (pendingByTour.get(s.tour.id) ?? 0) > 0,
  );
  if (late) return late;
  const next = slots.find((s) => s.tour?.status !== "TERMINEE" && departs(s) >= t);
  return next ?? slots[slots.length - 1];
}

/** « Départ dans 2 h 06 », « En cours depuis 10:32 », « Terminée à 11:15 »… */
export function departureText(slot: TourSlot, date: string, now: Date = new Date()): string {
  const tour = slot.tour;
  if (tour?.status === "TERMINEE") return tour.completedAt ? `Terminée à ${fmtHour(tour.completedAt)}` : "Terminée";
  if (tour?.status === "EN_COURS") return tour.startedAt ? `En cours depuis ${fmtHour(tour.startedAt)}` : "En cours";
  if (!slot.slot) return "Horaire non défini";
  const minutes = Math.round((parisDateTime(date, slot.slot).getTime() - now.getTime()) / 60_000);
  if (minutes > 0) return `Départ dans ${fmtDuration(minutes)}`;
  if (minutes === 0) return "Départ maintenant";
  return `Départ prévu il y a ${fmtDuration(-minutes)}`;
}

/* ------------------------------------------------------------------ */
/*  Counter board grid: tournée × vendeur rows, one column / supplier */
/* ------------------------------------------------------------------ */

export type TourFilters = {
  vendeur: string;
  supplierId: string;
  query: string;
};

function normalize(v: string): string {
  return v
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .trim();
}

export function vendeurKey(line: Pick<TourLine, "vendeurId" | "vendeur">): string {
  return line.vendeurId ?? line.vendeur;
}

export function filterTourLines(lines: TourLine[], f: TourFilters): TourLine[] {
  const q = normalize(f.query);
  return lines.filter(
    (l) =>
      (!f.vendeur || vendeurKey(l) === f.vendeur) &&
      (!f.supplierId || l.supplierId === f.supplierId) &&
      (!q ||
        [l.reference, l.referenceCommande, l.designation, l.orderRef, l.client].some(
          (v) => v && normalize(v).includes(q),
        )),
  );
}

export type GridRow = {
  vendeurKey: string;
  vendeur: string;
  /** supplierId → parts */
  cells: Map<string, TourLine[]>;
  count: number;
};

export type GridSlot = TourSlot & { rows: GridRow[]; stats: TourStats };

export type TourGrid = {
  suppliers: Array<{ id: string; name: string; count: number }>;
  slots: GridSlot[];
  total: number;
};

export function buildTourGrid(slots: TourSlot[], lines: TourLine[]): TourGrid {
  const tourIds = new Set(slots.flatMap((s) => (s.tour ? [s.tour.id] : [])));
  const byTour = new Map<string, TourLine[]>();
  const suppliers = new Map<string, { id: string; name: string; count: number }>();
  let total = 0;
  for (const l of lines) {
    if (!tourIds.has(l.tourId)) continue;
    total += 1;
    const list = byTour.get(l.tourId);
    if (list) list.push(l);
    else byTour.set(l.tourId, [l]);
    const sup = suppliers.get(l.supplierId);
    if (sup) sup.count += 1;
    else suppliers.set(l.supplierId, { id: l.supplierId, name: l.supplier, count: 1 });
  }

  return {
    suppliers: [...suppliers.values()].sort((a, b) => a.name.localeCompare(b.name, "fr")),
    total,
    slots: slots.map((s) => {
      const mine = s.tour ? byTour.get(s.tour.id) ?? [] : [];
      const rows = new Map<string, GridRow>();
      for (const l of mine) {
        const key = vendeurKey(l);
        let row = rows.get(key);
        if (!row) {
          row = { vendeurKey: key, vendeur: l.vendeur, cells: new Map(), count: 0 };
          rows.set(key, row);
        }
        const cell = row.cells.get(l.supplierId);
        if (cell) cell.push(l);
        else row.cells.set(l.supplierId, [l]);
        row.count += 1;
      }
      return {
        ...s,
        rows: [...rows.values()].sort((a, b) => a.vendeur.localeCompare(b.vendeur, "fr")),
        stats: tourStats(mine),
      };
    }),
  };
}

/** Vendeur colours: team order first (stable from day to day), then anyone else by name. */
export function vendeurColors(teamOrder: string[], lines: TourLine[]): Map<string, string> {
  const keys = [...teamOrder];
  const others = new Map<string, string>();
  for (const l of lines) {
    const key = vendeurKey(l);
    if (!keys.includes(key)) others.set(key, l.vendeur);
  }
  keys.push(...[...others.entries()].sort((a, b) => a[1].localeCompare(b[1], "fr")).map(([k]) => k));
  return new Map(keys.map((k, i) => [k, VENDEUR_COLORS[i % VENDEUR_COLORS.length]]));
}

/* ------------------------------------------------------------------ */
/*  Livreur view: one stop per supplier                                */
/* ------------------------------------------------------------------ */

export type SupplierStop = {
  supplierId: string;
  supplier: string;
  lines: TourLine[];
  /** Parts still to collect at this supplier. */
  left: number;
};

/** Suppliers by name, parts by reference — the list never jumps while ticking. */
export function supplierStops(lines: TourLine[]): SupplierStop[] {
  const stops = new Map<string, SupplierStop>();
  for (const l of lines) {
    let stop = stops.get(l.supplierId);
    if (!stop) {
      stop = { supplierId: l.supplierId, supplier: l.supplier, lines: [], left: 0 };
      stops.set(l.supplierId, stop);
    }
    stop.lines.push(l);
    if (pickupState(l) === "pending") stop.left += 1;
  }
  return [...stops.values()]
    .map((s) => ({ ...s, lines: [...s.lines].sort((a, b) => a.reference.localeCompare(b.reference, "fr")) }))
    .sort((a, b) => a.supplier.localeCompare(b.supplier, "fr"));
}

/* ------------------------------------------------------------------ */
/*  Livreur day overview: tournées down, suppliers across, a count/cell */
/* ------------------------------------------------------------------ */

export type OverviewCell = TourStats & { tourId: string; supplierId: string };

export type OverviewColumn = {
  id: string;
  name: string;
  /** Column head that fits a phone cell: « AZ », « OTTO », « CODI »… */
  short: string;
  count: number;
};

export type OverviewRow = {
  slot: TourSlot;
  /** supplierId → the parts of this tournée at this supplier. */
  cells: Map<string, OverviewCell>;
  stats: TourStats;
};

export type DayOverview = {
  suppliers: OverviewColumn[];
  rows: OverviewRow[];
  total: number;
};

/** What a cell says at a glance. */
export type OverviewCellKind = "empty" | "todo" | "partial" | "done" | "unavailable";

export function overviewCellKind(
  cell: Pick<TourStats, "total" | "pending" | "done" | "unavailable"> | undefined,
): OverviewCellKind {
  if (!cell || cell.total === 0) return "empty";
  if (cell.pending > 0) return cell.done > 0 || cell.unavailable > 0 ? "partial" : "todo";
  return cell.unavailable > 0 ? "unavailable" : "done";
}

/**
 * Column heads short enough for a phone: the first 4 letters of each name,
 * lengthened only when two suppliers would otherwise read the same.
 */
export function shortSupplierLabels(names: string[]): string[] {
  const compact = names.map((n) => normalize(n).replace(/[^a-z0-9]/g, "").toUpperCase() || "?");
  const labels = compact.map((c) => c.slice(0, 4));
  for (let len = 5; ; len += 1) {
    const seen = new Map<string, number>();
    for (const l of labels) seen.set(l, (seen.get(l) ?? 0) + 1);
    let grew = false;
    labels.forEach((l, i) => {
      if ((seen.get(l) ?? 0) > 1 && compact[i].length >= len) {
        labels[i] = compact[i].slice(0, len);
        grew = true;
      }
    });
    if (!grew) break;
  }
  return labels;
}

/** The day as the legacy sheet showed it, with a count per cell instead of the references. */
export function buildDayOverview(slots: TourSlot[], lines: TourLine[]): DayOverview {
  const rows: OverviewRow[] = slots.map((slot) => ({ slot, cells: new Map(), stats: tourStats([]) }));
  const rowByTour = new Map<string, OverviewRow>();
  for (const r of rows) if (r.slot.tour) rowByTour.set(r.slot.tour.id, r);
  const suppliers = new Map<string, OverviewColumn>();
  let total = 0;
  for (const l of lines) {
    const row = rowByTour.get(l.tourId);
    if (!row) continue;
    total += 1;
    const sup = suppliers.get(l.supplierId);
    if (sup) sup.count += 1;
    else suppliers.set(l.supplierId, { id: l.supplierId, name: l.supplier, short: "", count: 1 });
    let cell = row.cells.get(l.supplierId);
    if (!cell) {
      cell = { ...tourStats([]), tourId: l.tourId, supplierId: l.supplierId };
      row.cells.set(l.supplierId, cell);
    }
    const state = pickupState(l);
    for (const s of [cell, row.stats]) {
      s.total += 1;
      s[state] += 1;
      s.done = s.picked + s.received;
    }
  }
  const columns = [...suppliers.values()].sort((a, b) => a.name.localeCompare(b.name, "fr"));
  shortSupplierLabels(columns.map((c) => c.name)).forEach((short, i) => {
    columns[i].short = short;
  });
  return { suppliers: columns, rows, total };
}

type QueuedTourAction = {
  kind: string;
  lineId?: string;
  pickupStatus?: PickupStatus | null;
  tourId?: string;
  tourStatus?: TourStatus;
  returnId?: string;
  returnDone?: boolean;
};

/** Show what the livreur ticked offline on top of the last board loaded. */
export function applyQueuedTourActions(board: SupplierTourBoard, items: QueuedTourAction[]): SupplierTourBoard {
  let { lines, tours, returns } = board;
  for (const item of items) {
    const { lineId, tourId, tourStatus, returnId } = item;
    if (item.kind === "pickup" && lineId) {
      const status = item.pickupStatus ?? null;
      lines = lines.map((l) => (l.id === lineId ? { ...l, pickupStatus: status } : l));
    } else if (item.kind === "tour" && tourId && tourStatus) {
      tours = tours.map((t) => (t.id === tourId ? { ...t, status: tourStatus } : t));
    } else if (item.kind === "return" && returnId && returns.some((r) => r.id === returnId)) {
      const done = item.returnDone !== false;
      returns = returns.map((r) => (r.id === returnId ? { ...r, done, doneAt: done ? new Date().toISOString() : null } : r));
    }
  }
  return lines === board.lines && tours === board.tours && returns === board.returns ? board : { ...board, lines, tours, returns };
}

/* ------------------------------------------------------------------ */
/*  Changement de fournisseur — a part the livreur could not get is    */
/*  re-ordered elsewhere (migration 20261018020000)                    */
/* ------------------------------------------------------------------ */

/** What change_line_supplier() answers: where the part now goes. */
export type ChangedLineSupplier = {
  lineId: string;
  supplierId: string;
  supplier: string;
  /** The supplier brings the part to the magasin itself — no tournée. */
  ownDelivery: boolean;
  tourId: string | null;
  tourName: string | null;
  /** yyyy-mm-dd */
  tourDate: string | null;
  /** Departure "HH:MM" (Paris). */
  tourSlot: string | null;
  /** When the part is expected at the magasin (ISO). */
  prevueLe: string | null;
};

/** change_line_supplier() JSON → result; anything missing reads as null. */
export function parseChangedLineSupplier(json: unknown): ChangedLineSupplier {
  const r = (json && typeof json === "object" ? json : {}) as Record<string, unknown>;
  const tourSlot = text(r.tour_slot)?.slice(0, 5) ?? null;
  return {
    lineId: String(r.line_id ?? ""),
    supplierId: String(r.supplier_id ?? ""),
    supplier: text(r.supplier) ?? "Fournisseur",
    ownDelivery: r.own_delivery === true,
    tourId: text(r.tour_id),
    tourName: text(r.tour_name),
    tourDate: text(r.tour_date)?.slice(0, 10) ?? null,
    tourSlot: tourSlot && HHMM.test(tourSlot) ? tourSlot : null,
    prevueLe: text(r.prevue_le),
  };
}

/** The supplier's own reference as it is stored: trimmed, uppercase, nothing → null. */
export function normalizeReferenceCommande(value: string | null | undefined): string | null {
  const v = (value ?? "").trim().toUpperCase();
  return v ? v.slice(0, 60) : null;
}

/** « aujourd'hui », « demain », else « lundi 20/10 » — how the counter says when a tournée leaves. */
function tourDayWord(ymd: string, today: string): string {
  if (ymd === today) return "aujourd'hui";
  if (ymd === addDays(today, 1)) return "demain";
  const [y, m, d] = ymd.split("-").map(Number);
  if (!y || !m || !d) return ymd;
  return new Date(Date.UTC(y, m - 1, d, 12)).toLocaleDateString("fr-FR", {
    weekday: "long",
    day: "2-digit",
    month: "2-digit",
    timeZone: "UTC",
  });
}

/** "20/10" of an ISO instant, Paris calendar. */
function fmtShortDate(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? iso
    : d.toLocaleDateString("fr-FR", { day: "2-digit", month: "2-digit", timeZone: "Europe/Paris" });
}

/**
 * Toast after a part was re-ordered elsewhere — where it will now come from:
 * « GDB1322 recommandée chez Bosch — Tournée 2 · 13h00 demain », or, when the
 * supplier delivers, « … — livrée par le fournisseur, prévue le 20/10 ».
 */
export function supplierChangeLabel(reference: string, r: ChangedLineSupplier, today: string): string {
  const head = `${reference} recommandée chez ${r.supplier}`;
  const due = r.prevueLe ? `prévue le ${fmtShortDate(r.prevueLe)}` : "";
  if (r.ownDelivery) return `${head} — livrée par le fournisseur${due ? `, ${due}` : ""}`;
  if (r.tourName) {
    const when = [r.tourSlot ? slotLabel(r.tourSlot).toLowerCase() : "", r.tourDate ? tourDayWord(r.tourDate, today) : ""]
      .filter(Boolean)
      .join(" ");
    return when ? `${head} — ${r.tourName} · ${when}` : `${head} — ${r.tourName}`;
  }
  return due ? `${head} — ${due}` : head;
}

/* ------------------------------------------------------------------ */
/*  Reporter la tournée (comptoir, 2026-10-19)                        */
/* ------------------------------------------------------------------ */

/** An upcoming tournée the counter can move a part to. */
export type TourChoice = {
  /** "yyyy-mm-dd|name" */
  key: string;
  date: string;
  name: string;
  /** Departure "HH:MM". */
  slot: string;
  /** « Aujourd'hui · Tournée 2 (13h00) », « Demain · Tournée 1 (10h00) », « Lundi 20/10 · … ». */
  label: string;
};

/**
 * The tournées a part can be reported to: today's departures still to come,
 * then the next open days (Paramètres → Tournées, Sundays skipped) — the
 * tournée the part is on now left out. Up to `days` days ahead.
 */
export function tourMoveChoices(
  now: Date,
  schedule: TourSchedule,
  current?: { date: string; name: string } | null,
  days = 7,
): TourChoice[] {
  const today = parisDate(now);
  const hhmm = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Paris", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(now);
  const out: TourChoice[] = [];
  for (let i = 0; i <= days; i++) {
    const date = addDays(today, i);
    const dayWord = i === 0 ? "aujourd'hui" : tourDayWord(date, today);
    const head = dayWord.charAt(0).toUpperCase() + dayWord.slice(1);
    for (const t of daySlots(schedule, date)) {
      if (i === 0 && t.slot <= hhmm) continue;
      if (current && current.date === date && current.name === t.name) continue;
      out.push({ key: `${date}|${t.name}`, date, name: t.name, slot: t.slot, label: `${head} · ${t.name} (${t.slot.replace(":", "h")})` });
    }
  }
  return out;
}

export type MovedLine = {
  lineId: string;
  tourId: string | null;
  tourName: string | null;
  /** yyyy-mm-dd */
  tourDate: string | null;
  /** Departure "HH:MM" (Paris). */
  tourSlot: string | null;
  /** When the part is now expected at the magasin (ISO). */
  prevueLe: string | null;
  previousTourName: string | null;
  previousTourDate: string | null;
};

/** move_line_to_tour() JSON → result; anything missing reads as null. */
export function parseMovedLine(json: unknown): MovedLine {
  const r = (json && typeof json === "object" ? json : {}) as Record<string, unknown>;
  const tourSlot = text(r.tour_slot)?.slice(0, 5) ?? null;
  return {
    lineId: String(r.line_id ?? ""),
    tourId: text(r.tour_id),
    tourName: text(r.tour_name),
    tourDate: text(r.tour_date)?.slice(0, 10) ?? null,
    tourSlot: tourSlot && HHMM.test(tourSlot) ? tourSlot : null,
    prevueLe: text(r.prevue_le),
    previousTourName: text(r.previous_tour_name),
    previousTourDate: text(r.previous_tour_date)?.slice(0, 10) ?? null,
  };
}

/** Toast after a part was moved: « GDB1322 reportée sur Tournée 2 · 13h00 demain (était Tournée 4 aujourd'hui) ». */
export function tourMoveLabel(reference: string, r: MovedLine, today: string): string {
  const when = [r.tourSlot ? slotLabel(r.tourSlot).toLowerCase() : "", r.tourDate ? tourDayWord(r.tourDate, today) : ""]
    .filter(Boolean)
    .join(" ");
  const head = `${reference} reportée sur ${r.tourName ?? "la tournée"}${when ? ` · ${when}` : ""}`;
  if (!r.previousTourName) return head;
  const was = r.previousTourDate && r.previousTourDate !== r.tourDate ? `${r.previousTourName} ${tourDayWord(r.previousTourDate, today)}` : r.previousTourName;
  return `${head} (était ${was})`;
}

/* ------------------------------------------------------------------ */
/*  Server calls                                                      */
/* ------------------------------------------------------------------ */

const SERVER_MESSAGES: Array<[RegExp, string]> = [
  [/already been received/i, "Cette pièce est déjà reçue au magasin."],
  [/assigned to another livreur/i, "Cette tournée est confiée à un autre livreur."],
  [/tour date is not available/i, "Cette date de tournée n'est pas accessible."],
  [/back to planned/i, "Seul le magasin peut remettre une tournée en planifiée."],
  [/has been cancelled/i, "Cette commande a été annulée par le magasin."],
  [/not on a supplier tour/i, "Cette pièce n'est pas sur une tournée fournisseur."],
  [/tour not found/i, "Tournée introuvable."],
  [/order line not found/i, "Pièce introuvable."],
  [/livreur not found or inactive/i, "Ce livreur n'existe pas ou est désactivé."],
  [/staff access is required/i, "Accès refusé : reconnectez-vous."],
  [/no later tour to defer to/i, "Pas de tournée suivante pour reporter cette pièce."],
  [/return not found/i, "Retour introuvable."],
  [/return is not on a tour/i, "Ce retour n'est pas sur une tournée."],
  [/no client to collect from/i, "Ce retour n'a pas de garage où le récupérer."],
  [/no supplier to deliver to/i, "Ce retour n'a pas de fournisseur où le déposer."],
  [/unknown return leg/i, "Trajet de retour inconnu."],
];

/** Server (English) error → French message the counter or the livreur can act on. */
export function tourErrorMessage(raw: string): string {
  for (const [re, fr] of SERVER_MESSAGES) if (re.test(raw)) return fr;
  return raw;
}

/** The database does not have the tournée fournisseurs functions yet. */
export class TourBoardUnavailableError extends Error {
  constructor() {
    super("Cette fonction de la tournée n'est pas encore activée sur la base de données (migration à appliquer).");
    this.name = "TourBoardUnavailableError";
  }
}

function toTourError(message: string, code?: string): Error {
  if (code === "PGRST202" || /could not find the function/i.test(message)) return new TourBoardUnavailableError();
  if (/access is disabled/i.test(message)) return new LivreurDisabledError();
  if (isNetworkError(new Error(message))) return new DeliveryNetworkError(message);
  return new Error(tourErrorMessage(message));
}

export async function loadSupplierTourBoard(supabase: SupabaseClient, date: string): Promise<SupplierTourBoard> {
  const { data, error } = await supabase.rpc("supplier_tour_board", { p_date: date });
  if (error) throw toTourError(error.message, error.code);
  return parseSupplierTourBoard(data);
}

/** Récupérée / indisponible chez le fournisseur, or back to « à récupérer » (null). */
export async function setLinePickup(
  supabase: SupabaseClient,
  lineId: string,
  status: PickupStatus | null,
): Promise<void> {
  const { error } = await supabase.rpc("set_line_pickup", { p_line_id: lineId, p_status: status });
  if (error) throw toTourError(error.message, error.code);
}

export async function setSupplierTourStatus(
  supabase: SupabaseClient,
  tourId: string,
  status: TourStatus,
): Promise<void> {
  const { error } = await supabase.rpc("set_supplier_tour_status", { p_tour_id: tourId, p_status: status });
  if (error) throw toTourError(error.message, error.code);
}

/** The part moves to the following standard tournée (created if needed), back to « à récupérer ». */
export async function deferLineToNextTour(
  supabase: SupabaseClient,
  lineId: string,
): Promise<{ tourId: string; tourName: string; slot: string | null; date: string }> {
  const { data, error } = await supabase.rpc("defer_line_to_next_tour", { p_line_id: lineId });
  if (error) throw toTourError(error.message, error.code);
  const r = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  return {
    tourId: String(r.tour_id ?? ""),
    tourName: String(r.tour_name ?? "Tournée"),
    slot: typeof r.slot === "string" ? r.slot : null,
    date: String(r.date ?? ""),
  };
}

/** change_line_supplier() is not in the database yet — the other tournée RPCs may well be. */
export class SupplierChangeUnavailableError extends Error {
  constructor() {
    super("Le changement de fournisseur demande la migration 20261018020000 : mettez la base à jour.");
    this.name = "SupplierChangeUnavailableError";
  }
}

/**
 * Counter only: the part is re-ordered from another supplier, with that
 * supplier's reference when known. The database refuses in French (« Même
 * fournisseur. », « Pièce déjà reçue au magasin. »…) — shown as is.
 */
export async function changeLineSupplier(
  supabase: SupabaseClient,
  lineId: string,
  supplierId: string,
  referenceCommande: string | null,
): Promise<ChangedLineSupplier> {
  const { data, error } = await supabase.rpc("change_line_supplier", {
    p_line_id: lineId,
    p_supplier_id: supplierId,
    p_reference_commande: normalizeReferenceCommande(referenceCommande),
  });
  if (error) {
    if (error.code === "PGRST202" || /could not find the function/i.test(error.message)) throw new SupplierChangeUnavailableError();
    throw toTourError(error.message, error.code);
  }
  return parseChangedLineSupplier(data);
}

/** move_line_to_tour() is not in the database yet. */
export class TourMoveUnavailableError extends Error {
  constructor() {
    super("Le report de tournée demande la migration 20261019040000 : mettez la base à jour.");
    this.name = "TourMoveUnavailableError";
  }
}

/**
 * Counter only: the part is moved to the chosen tournée (created if needed),
 * back to « à récupérer ». The database refuses in French (« Cette tournée
 * est déjà partie. », « Pièce déjà reçue au magasin. »…) — shown as is.
 */
export async function moveLineToTour(
  supabase: SupabaseClient,
  lineId: string,
  target: { date: string; name: string },
): Promise<MovedLine> {
  const { data, error } = await supabase.rpc("move_line_to_tour", { p_line_id: lineId, p_date: target.date, p_name: target.name });
  if (error) {
    if (error.code === "PGRST202" || /could not find the function/i.test(error.message)) throw new TourMoveUnavailableError();
    throw toTourError(error.message, error.code);
  }
  return parseMovedLine(data);
}

/**
 * Counter: the supplier's own reference for a part — what the livreur asks
 * for at the supplier's counter. A direct update of that single column (the
 * grant is per column, so nothing else is sent and nothing is read back).
 */
export async function setLineReferenceCommande(supabase: SupabaseClient, lineId: string, ref: string | null): Promise<void> {
  const { error } = await supabase
    .from("order_lines")
    .update({ reference_commande: normalizeReferenceCommande(ref) })
    .eq("id", lineId);
  // The column grant (update reference_commande) predates this feature: a refusal here is not a missing migration.
  if (error) throw toTourError(error.message, error.code);
}

/** Livreur or counter: the return leg is done (collected at the garage / dropped at the supplier), or back to « à faire ». */
export async function completeReturnLeg(supabase: SupabaseClient, returnId: string, done = true): Promise<void> {
  const { error } = await supabase.rpc("complete_return_leg", { p_return_id: returnId, p_done: done });
  if (error) throw toTourError(error.message, error.code);
}

/** Counter only: hand a return to a tournée (leg null = take it back from the livreur). */
export async function assignReturnLeg(
  supabase: SupabaseClient,
  input: { returnId: string; leg: ReturnLeg | null; tourId: string | null; slip?: string; note?: string },
): Promise<void> {
  const { error } = await supabase.rpc("assign_return_leg", {
    p_return_id: input.returnId,
    p_leg: input.leg,
    p_tour_id: input.tourId,
    p_slip: input.slip ?? null,
    p_note: input.note ?? null,
  });
  if (error) throw toTourError(error.message, error.code);
}

/**
 * Counter only: the delivery_tours row of a tournée on a date, created when no
 * order has opened it yet — so a livreur or a consigne can be set in advance.
 */
export async function ensureSupplierTour(
  supabase: SupabaseClient,
  input: { date: string; name: string; slot: string | null },
): Promise<string> {
  const { data, error } = await supabase.rpc("ensure_supplier_tour", {
    p_date: input.date,
    p_name: input.name,
    p_slot: input.slot,
  });
  if (error) throw toTourError(error.message, error.code);
  const id = typeof data === "string" ? data : "";
  if (!id) throw new Error("La tournée n'a pas pu être créée.");
  return id;
}

/**
 * Counter only: who runs the tournée and the instruction they get.
 * `remember`: true = this livreur runs this tournée every day from now on,
 * false = no more attitré, undefined = leave the default alone.
 */
export async function updateSupplierTour(
  supabase: SupabaseClient,
  tourId: string,
  input: { livreurId: string | null; note: string; remember?: boolean },
): Promise<void> {
  const { error } = await supabase.rpc("update_supplier_tour", {
    p_tour_id: tourId,
    p_livreur_id: input.livreurId,
    p_note: input.note,
    p_remember: input.remember ?? null,
  });
  if (error) throw toTourError(error.message, error.code);
}

/** Counter team in a stable order — gives every vendeur the same colour each day. */
export async function loadTeamOrder(supabase: SupabaseClient, orgId: string): Promise<string[]> {
  const { data, error } = await supabase
    .from("profiles")
    .select("user_id,created_at")
    .eq("organization_id", orgId)
    .is("client_id", null)
    .is("livreur_id", null)
    .order("created_at", { ascending: true });
  if (error) return [];
  return (data ?? []).map((r) => String((r as Record<string, unknown>).user_id));
}
