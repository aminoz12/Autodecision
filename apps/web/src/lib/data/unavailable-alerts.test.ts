import { describe, expect, it } from "vitest";
import { alertTime, alertToPopUp, alertsSummary, parseUnavailableAlerts, tourLineHref } from "./unavailable-alerts";

const raw = [
  {
    line_id: "l2",
    order_id: "o2",
    order_ref: "REQ-2026-00412",
    reference: "ELH4439",
    reference_commande: "DP1110.11.0336",
    designation: "Filtre à huile MECAFILTER",
    quantity: 1,
    supplier: "AD",
    tour_date: "2026-12-11",
    tour_name: "Tournée 2",
    kind: "STOCK",
    client: null,
    vendeur: "SAMY",
    reported_by: "Rachid",
    reported_at: "2026-12-11T10:48:00Z",
    claimed_by_id: null,
    claimed_by: null,
    claimed_at: null,
  },
  {
    line_id: "l1",
    order_id: "o1",
    order_ref: "REQ-2026-00398",
    reference: "GDB1322",
    designation: "Plaquettes",
    quantity: 2,
    kind: "WHATEVER",
    reported_at: "2026-12-11T09:10:00Z",
    claimed_by_id: "u-karim",
    claimed_by: "Karim",
    claimed_at: "2026-12-11T09:15:00Z",
  },
  { line_id: "" },
];

describe("alerte « Pièce indisponible »", () => {
  const alerts = parseUnavailableAlerts(raw);

  it("reads the RPC rows, skipping broken ones; unknown kinds are counter parts", () => {
    expect(alerts.map((a) => a.lineId)).toEqual(["l2", "l1"]);
    expect(alerts[0]).toMatchObject({ reference: "ELH4439", kind: "STOCK", referenceCommande: "DP1110.11.0336", reportedBy: "Rachid", vendeur: "SAMY" });
    expect(alerts[1]).toMatchObject({ kind: "COMPTOIR", referenceCommande: null, claimedBy: "Karim" });
    expect(parseUnavailableAlerts(null)).toEqual([]);
  });

  it("banner: how many to re-order and who is on it", () => {
    expect(alertsSummary(alerts.slice(0, 1))).toEqual({ title: "1 référence à recommander", status: "Aucune prise en charge", unclaimed: 1 });
    expect(alertsSummary(alerts.slice(1))).toMatchObject({ status: "Prise en charge par Karim", unclaimed: 0 });
    expect(alertsSummary(alerts)).toMatchObject({ title: "2 références à recommander", status: "1 prise en charge sur 2" });
  });

  it("pops up the newest report nobody took, once per tab", () => {
    expect(alertToPopUp(alerts, new Set())?.lineId).toBe("l2");
    expect(alertToPopUp(alerts, new Set(["l2"]))).toBeNull(); // l1 is already taken over
  });

  it("links to the line on its tournée day", () => {
    expect(tourLineHref(alerts[0])).toBe("/dashboard/tournees?date=2026-12-11&ligne=l2");
    expect(tourLineHref({ tourDate: null, lineId: "l1" })).toBe("/dashboard/tournees?ligne=l1");
  });

  it("time in Paris, with the day when it is not today", () => {
    const now = new Date("2026-12-11T15:00:00Z");
    expect(alertTime("2026-12-11T10:48:00Z", now)).toBe("11:48");
    expect(alertTime("2026-12-09T10:48:00Z", now)).toBe("09/12 11:48");
    expect(alertTime(null, now)).toBe("");
  });
});
