import { describe, expect, it } from "vitest";
import type { SupplierTour, TourLine } from "@/lib/data/tournees";
import { addMinutes, countdownText, departureGate, hhmm, parseTourReturns, reminderAt, returnPhase, tourPartsHref } from "./tour-return";

const tour = (p: Partial<SupplierTour> = {}): SupplierTour => ({
  id: "t2",
  name: "Tournée 2",
  slot: "13:00",
  status: "EN_COURS",
  startedAt: null,
  completedAt: null,
  note: null,
  livreurId: "lv1",
  livreurName: "Rachid",
  cutoffAt: "2026-12-11T11:30:00Z", // 12h30 Paris
  ...p,
});

const line = (id: string, p: Partial<TourLine> = {}): TourLine =>
  ({
    id,
    tourId: "t2",
    orderId: "o1",
    orderRef: "REQ-2026-00001",
    supplierId: "s1",
    supplier: "AD",
    vendeurId: null,
    vendeur: "Samy",
    reference: id,
    referenceCommande: null,
    designation: "Pièce",
    quantity: 1,
    received: 0,
    receptionStatus: "PENDING",
    pickupStatus: null,
    pickupAt: null,
    pickupBy: null,
    isRestock: true,
    kind: "STOCK",
    client: null,
    ...p,
  }) as TourLine;

const at = (iso: string) => Date.parse(iso);

describe("Je rentre au magasin (livreur)", () => {
  const lines = [line("7PK1103"), line("ELH4385"), line("GDB1322", { pickupStatus: "PICKED_UP" })];

  it("locked before the cutoff with parts to treat, and says why", () => {
    const g = departureGate(tour(), lines, at("2026-12-11T09:30:00Z"));
    expect(g).toMatchObject({ canLeave: false, toTreat: 2, cutoffPassed: false, reason: "Cutoff non atteint · 2 références à traiter" });
    expect(countdownText(g.untilCutoff)).toBe("2 h 00");
  });

  it("after the cutoff, only untreated parts keep it locked", () => {
    const now = at("2026-12-11T11:35:00Z");
    expect(departureGate(tour(), lines, now)).toMatchObject({ canLeave: false, reason: "2 références à traiter" });
    const treated = lines.map((l) => ({ ...l, pickupStatus: l.pickupStatus ?? ("UNAVAILABLE" as const) }));
    expect(departureGate(tour(), treated, now).canLeave).toBe(true);
  });

  it("an early departure allowed by the magasin lifts the cutoff, not the parts", () => {
    const early = tour({ earlyRequestedAt: "2026-12-11T09:00:00Z", earlyApprovedAt: "2026-12-11T09:05:00Z" });
    const now = at("2026-12-11T09:30:00Z");
    expect(departureGate(early, lines, now)).toMatchObject({ canLeave: false, reason: "2 références à traiter", earlyApproved: true });
    const done = lines.map((l) => ({ ...l, pickupStatus: "PICKED_UP" as const }));
    expect(departureGate(early, done, now).canLeave).toBe(true);
    expect(departureGate(tour({ earlyRequestedAt: "2026-12-11T09:00:00Z" }), done, now)).toMatchObject({ earlyRequested: true, canLeave: false });
  });

  it("a database without cutoffs only checks the parts", () => {
    expect(departureGate(tour({ cutoffAt: null }), [], at("2026-12-11T05:00:00Z")).canLeave).toBe(true);
  });

  it("countdown: hours above an hour, minutes:seconds below", () => {
    expect(countdownText(80 * 60_000)).toBe("1 h 20");
    expect(countdownText(14 * 60_000 + 32_000)).toBe("14:32");
    expect(countdownText(-5)).toBe("00:00");
  });
});

describe("Réception des tournées (magasin)", () => {
  const data = parseTourReturns({
    return_minutes: 20,
    returning: [
      { tour_id: "t2", tour_name: "Tournée 2", tour_date: "2026-12-11", livreur: "Rachid", departed_at: "2026-12-11T11:35:00Z", eta: "2026-12-11T11:55:00Z", picked: 6, unavailable: 2 },
      { tour_id: "bad" },
    ],
    requests: [{ tour_id: "t3", tour_name: "Tournée 3", livreur: "Rachid", cutoff_at: "2026-12-11T13:30:00Z", picked: 3, pending: 1 }],
  });

  it("reads departures and early requests", () => {
    expect(data.returning).toHaveLength(1);
    expect(data.returning[0]).toMatchObject({ livreur: "Rachid", picked: 6, unavailable: 2 });
    expect(data.requests[0]).toMatchObject({ tourName: "Tournée 3", pending: 1 });
    expect(parseTourReturns(null)).toEqual({ returnMinutes: 20, returning: [], requests: [] });
  });

  it("departure 12h35, arrival 12h55, reminder 12h50 (Paris)", () => {
    const r = data.returning[0];
    expect(hhmm(r.departedAt)).toBe("12h35");
    expect(hhmm(r.eta)).toBe("12h55");
    expect(hhmm(reminderAt(r))).toBe("12h50");
    expect(addMinutes("2026-12-11T11:35:00Z", 20)).toBe("2026-12-11T11:55:00.000Z");
  });

  it("phases: on the way, reminder due, late", () => {
    const r = data.returning[0];
    expect(returnPhase(r, at("2026-12-11T11:40:00Z"))).toBe("EN_ROUTE");
    expect(returnPhase(r, at("2026-12-11T11:51:00Z"))).toBe("IMMINENT");
    expect(returnPhase(r, at("2026-12-11T12:00:00Z"))).toBe("LATE");
  });

  it("« Voir les pièces de la tournée » opens Suivi des commandes on that tournée", () => {
    expect(tourPartsHref("Tournée 2")).toBe("/dashboard/commandes?tournee=Tourn%C3%A9e%202");
  });
});
