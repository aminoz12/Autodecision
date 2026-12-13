import { describe, expect, it } from "vitest";
import {
  addDays,
  applyQueuedTourActions,
  buildDayOverview,
  buildTourGrid,
  departureText,
  filterTourLines,
  fmtRelativeDay,
  focusSlot,
  nextStandardTour,
  nextTourFromNow,
  nextOpenDay,
  nextDayWord,
  normalizeReferenceCommande,
  daySlots,
  parseChangedLineSupplier,
  parseMovedLine,
  tourMoveChoices,
  tourMoveLabel,
  parseTourSchedule,
  supplierChangeLabel,
  DEFAULT_TOUR_SCHEDULE,
  type TourSchedule,
  parisDate,
  parisDateTime,
  overviewCellKind,
  deliveryTag,
  parseSupplierTourBoard,
  pickupState,
  returnStats,
  scheduleSlots,
  shortSupplierLabels,
  supplierStops,
  tourErrorMessage,
  tourStats,
  VENDEUR_COLORS,
  vendeurColors,
  type SupplierTour,
  type TourLine,
} from "./tournees";

function tour(p: Partial<SupplierTour> & { id: string; name: string }): SupplierTour {
  return {
    slot: null,
    status: "PLANIFIEE",
    startedAt: null,
    completedAt: null,
    note: null,
    livreurId: null,
    livreurName: null,
    ...p,
  };
}

function line(p: Partial<TourLine> & { id: string }): TourLine {
  return {
    tourId: "t1",
    orderId: "o1",
    orderRef: "REQ-2026-00001",
    supplierId: "s-az",
    supplier: "AZ",
    vendeurId: "u1",
    vendeur: "Karim",
    reference: p.id,
    referenceCommande: null,
    designation: "Filtre",
    quantity: 1,
    received: 0,
    receptionStatus: "PENDING",
    pickupStatus: null,
    pickupAt: null,
    pickupBy: null,
    isRestock: false,
    kind: null,
    client: null,
    deliveryLivreurId: null,
    deliveryLivreur: null,
    ...p,
  };
}

describe("parseSupplierTourBoard", () => {
  it("maps the RPC JSON and drops malformed rows", () => {
    const board = parseSupplierTourBoard({
      date: "2026-09-15",
      defaults: [{ tour_name: "Tournée 1", livreur_id: "lv1", livreur_name: "Rachid" }, { tour_name: "x" }],
      tours: [
        { id: "t1", name: "Tournée 1", slot: "10:00", status: "EN_COURS", livreur_name: "Rachid" },
        { id: "t2", name: "Tournée 2", status: "WHATEVER" },
        { name: "sans id" },
      ],
      lines: [
        {
          id: "l1",
          tour_id: "t1",
          supplier_id: "s1",
          supplier: "AZ",
          reference: "K1125",
          quantity: "2",
          pickup_status: "PICKED_UP",
          reception_status: "PENDING",
          vendeur: "Karim",
        },
        { id: "l2", tour_id: "t1", supplier_id: "s1", pickup_status: "LOST" },
        { id: "l3", supplier_id: "s1" },
        null,
      ],
    });
    expect(board.date).toBe("2026-09-15");
    expect(board.tours.map((t) => [t.id, t.status])).toEqual([
      ["t1", "EN_COURS"],
      ["t2", "PLANIFIEE"],
    ]);
    expect(board.tours[0].livreurName).toBe("Rachid");
    expect(board.lines.map((l) => l.id)).toEqual(["l1", "l2"]);
    expect(board.lines[0]).toMatchObject({ reference: "K1125", quantity: 2, pickupStatus: "PICKED_UP", supplier: "AZ" });
    expect(board.lines[1].pickupStatus).toBeNull();
    expect(board.lines[0]).toMatchObject({ deliveryLivreurId: null, deliveryLivreur: null });
    expect(board.defaults).toEqual({ "Tournée 1": { livreurId: "lv1", livreurName: "Rachid" } });
    expect(parseSupplierTourBoard(null)).toEqual({ date: "", tours: [], lines: [], defaults: {}, upcoming: [], returns: [], schedule: DEFAULT_TOUR_SCHEDULE, returnMinutes: 20 });
  });

  it("keeps the upcoming days with parts, in date order", () => {
    const board = parseSupplierTourBoard({
      upcoming: [
        { date: "2026-09-17", count: "2" },
        { date: "2026-09-16", count: 4 },
        { date: "2026-09-18", count: 0 },
        { count: 3 },
      ],
    });
    expect(board.upcoming).toEqual([
      { date: "2026-09-16", count: 4 },
      { date: "2026-09-17", count: 2 },
    ]);
  });
});

describe("pickupState", () => {
  it("puts the magasin reception first, then the pickup", () => {
    expect(pickupState({ receptionStatus: "RECEIVED", pickupStatus: "UNAVAILABLE" })).toBe("received");
    expect(pickupState({ receptionStatus: "PENDING", pickupStatus: "PICKED_UP" })).toBe("picked");
    expect(pickupState({ receptionStatus: "NOT_RECEIVED", pickupStatus: "PICKED_UP" })).toBe("picked");
    expect(pickupState({ receptionStatus: "NOT_RECEIVED", pickupStatus: null })).toBe("unavailable");
    expect(pickupState({ receptionStatus: "BACKORDER", pickupStatus: "UNAVAILABLE" })).toBe("unavailable");
    expect(pickupState({ receptionStatus: "PARTIAL", pickupStatus: null })).toBe("pending");
  });

  it("counts the day", () => {
    const s = tourStats([
      line({ id: "a" }),
      line({ id: "b", pickupStatus: "PICKED_UP" }),
      line({ id: "c", receptionStatus: "RECEIVED" }),
      line({ id: "d", pickupStatus: "UNAVAILABLE" }),
    ]);
    expect(s).toEqual({ total: 4, pending: 1, picked: 1, unavailable: 1, received: 1, done: 2 });
  });
});

describe("Paris dates", () => {
  it("uses the Paris calendar day", () => {
    expect(parisDate(new Date("2026-09-14T22:30:00Z"))).toBe("2026-09-15");
    expect(parisDate(new Date("2026-09-14T21:30:00Z"))).toBe("2026-09-14");
  });

  it("turns a Paris wall-clock time into the right instant, summer and winter", () => {
    expect(parisDateTime("2026-09-15", "10:00").toISOString()).toBe("2026-09-15T08:00:00.000Z");
    expect(parisDateTime("2026-01-15", "17:30").toISOString()).toBe("2026-01-15T16:30:00.000Z");
  });

  it("moves across months", () => {
    expect(addDays("2026-08-31", 1)).toBe("2026-09-01");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
  });

  it("names the following days", () => {
    expect(fmtRelativeDay("2026-09-16", "2026-09-15")).toBe("Demain");
    expect(fmtRelativeDay("2026-09-17", "2026-09-15")).toBe("Après-demain");
    expect(fmtRelativeDay("2026-09-18", "2026-09-15")).toMatch(/^ven\.? 18\/09$/);
  });
});

describe("schedule", () => {
  const t1 = tour({ id: "t1", name: "Tournée 1", slot: "10:00" });
  const t2 = tour({ id: "t2", name: "Tournée 2", slot: "13:00" });
  const t3 = tour({ id: "t3", name: "Tournée 3", slot: "15:00" });
  const extra = tour({ id: "t9", name: "Tournée spéciale", slot: "18:00" });
  const date = "2026-09-15";
  const at = (hhmm: string) => parisDateTime(date, hhmm);

  it("shows the four tournées at the counter, real ones merged in", () => {
    const slots = scheduleSlots([extra, t2], true);
    expect(slots.map((s) => [s.name, s.slot, s.tour?.id ?? null, s.index])).toEqual([
      ["Tournée 1", "10:00", null, 0],
      ["Tournée 2", "13:00", "t2", 1],
      ["Tournée 3", "15:00", null, 2],
      ["Tournée 4", "17:30", null, 3],
      ["Tournée spéciale", "18:00", "t9", 4],
    ]);
  });

  it("shows the livreur only the tours they were given", () => {
    expect(scheduleSlots([extra, t2], false).map((s) => s.key)).toEqual(["t2", "t9"]);
  });

  it("puts forward the tour in progress, else a late one with parts left, else the next departure", () => {
    const slots = scheduleSlots([t1, t2, t3], true);
    expect(focusSlot(slots, date, new Map(), at("12:10"))?.name).toBe("Tournée 2");
    expect(focusSlot(slots, date, new Map([["t1", 2]]), at("12:10"))?.name).toBe("Tournée 1");
    const running = scheduleSlots([t1, { ...t3, status: "EN_COURS" }], true);
    expect(focusSlot(running, date, new Map([["t1", 2]]), at("12:10"))?.name).toBe("Tournée 3");
    expect(focusSlot(slots, date, new Map(), at("20:00"))?.name).toBe("Tournée 4");
    expect(focusSlot(slots, "2026-09-16", new Map(), at("12:10"))?.name).toBe("Tournée 1");
  });

  it("says when the tour leaves", () => {
    const [slot] = scheduleSlots([t2], false);
    expect(departureText(slot, date, at("12:10"))).toBe("Départ dans 50 min");
    expect(departureText(slot, date, at("10:54"))).toBe("Départ dans 2 h 06");
    expect(departureText(slot, date, at("13:20"))).toBe("Départ prévu il y a 20 min");
    const [running] = scheduleSlots([{ ...t2, status: "EN_COURS", startedAt: "2026-09-15T11:05:00Z" }], false);
    expect(departureText(running, date, at("13:20"))).toBe("En cours depuis 13:05");
  });
});

describe("counter grid", () => {
  const slots = scheduleSlots([tour({ id: "t1", name: "Tournée 1", slot: "10:00" })], true);
  const lines = [
    line({ id: "a" }),
    line({ id: "b" }),
    line({ id: "c", supplierId: "s-cal", supplier: "CAL", vendeurId: "u2", vendeur: "Amine", designation: "Filtre à huile" }),
    line({ id: "x", tourId: "other", vendeurId: "u3", vendeur: "Karim" }),
  ];

  it("groups by tournée, vendeur and supplier with the totals", () => {
    const grid = buildTourGrid(slots, lines);
    expect(grid.total).toBe(3);
    expect(grid.suppliers).toEqual([
      { id: "s-az", name: "AZ", count: 2 },
      { id: "s-cal", name: "CAL", count: 1 },
    ]);
    const [first, second] = grid.slots;
    expect(first.rows.map((r) => [r.vendeur, r.count])).toEqual([
      ["Amine", 1],
      ["Karim", 2],
    ]);
    expect(first.rows[1].cells.get("s-az")?.map((l) => l.id)).toEqual(["a", "b"]);
    expect(first.stats.total).toBe(3);
    expect(second.rows).toEqual([]);
  });

  it("filters by vendeur, supplier and a search without accents", () => {
    const ids = (f: Parameters<typeof filterTourLines>[1]) => filterTourLines(lines, f).map((l) => l.id);
    expect(ids({ vendeur: "u1", supplierId: "", query: "" })).toEqual(["a", "b"]);
    expect(ids({ vendeur: "", supplierId: "s-cal", query: "" })).toEqual(["c"]);
    expect(ids({ vendeur: "", supplierId: "", query: "FILTRE A HUILE" })).toEqual(["c"]);
  });

  it("keeps each vendeur's colour from the team order", () => {
    const colors = vendeurColors(["u2", "u1"], [...lines, line({ id: "z", vendeurId: null, vendeur: "Garage Martin" })]);
    expect(colors.get("u2")).toBe(VENDEUR_COLORS[0]);
    expect(colors.get("u1")).toBe(VENDEUR_COLORS[1]);
    expect(colors.get("Garage Martin")).toBe(VENDEUR_COLORS[2]);
    expect(colors.get("u3")).toBe(VENDEUR_COLORS[3]);
  });
});

describe("livreur view", () => {
  it("makes one stop per supplier with the parts left", () => {
    const stops = supplierStops([
      line({ id: "1", supplierId: "s-cal", supplier: "CAL", reference: "PG10210" }),
      line({ id: "2", reference: "K1125", pickupStatus: "PICKED_UP" }),
      line({ id: "3", reference: "A300" }),
    ]);
    expect(stops.map((s) => [s.supplier, s.left, s.lines.map((l) => l.reference)])).toEqual([
      ["AZ", 1, ["A300", "K1125"]],
      ["CAL", 1, ["PG10210"]],
    ]);
  });

  it("sums the day per tournée and supplier for the overview grid", () => {
    const slots = scheduleSlots(
      [tour({ id: "t1", name: "Tournée 1", slot: "10:00" }), tour({ id: "t2", name: "Tournée 2", slot: "13:00" })],
      false,
    );
    const ov = buildDayOverview(slots, [
      line({ id: "1" }),
      line({ id: "2", pickupStatus: "PICKED_UP" }),
      line({ id: "3", supplierId: "s-cal", supplier: "CAL", pickupStatus: "UNAVAILABLE" }),
      line({ id: "4", tourId: "t2", supplierId: "s-cal", supplier: "CAL", receptionStatus: "RECEIVED" }),
      line({ id: "5", tourId: "elsewhere" }),
    ]);
    expect(ov.total).toBe(4);
    expect(ov.suppliers.map((s) => [s.short, s.count])).toEqual([
      ["AZ", 2],
      ["CAL", 2],
    ]);
    expect(ov.rows.map((r) => [r.slot.name, r.stats.total, r.stats.done])).toEqual([
      ["Tournée 1", 3, 1],
      ["Tournée 2", 1, 1],
    ]);
    const [t1, t2] = ov.rows;
    expect(t1.cells.get("s-az")).toMatchObject({ total: 2, pending: 1, picked: 1, done: 1 });
    expect(overviewCellKind(t1.cells.get("s-az"))).toBe("partial");
    expect(overviewCellKind(t1.cells.get("s-cal"))).toBe("unavailable");
    expect(overviewCellKind(t2.cells.get("s-cal"))).toBe("done");
    expect(overviewCellKind(t2.cells.get("s-az"))).toBe("empty");
    expect(overviewCellKind({ total: 2, pending: 2, done: 0, unavailable: 0 })).toBe("todo");
  });

  it("shortens supplier names into column heads that stay unique", () => {
    expect(shortSupplierLabels(["AZ", "Ottogo", "Codifa", "Auto Plus", "Autodistribution", "Éts Codi"])).toEqual([
      "AZ",
      "OTTO",
      "CODI",
      "AUTOP",
      "AUTOD",
      "ETSC",
    ]);
  });

  it("reads the kind of each part and the returns handed to the livreur", () => {
    const board = parseSupplierTourBoard({
      date: "2026-09-19",
      tours: [{ id: "t1", name: "Tournée 1", slot: "10:00", status: "PLANIFIEE" }],
      lines: [
        { id: "l1", tour_id: "t1", order_id: "o1", supplier_id: "s1", supplier: "AZ", reference: "A", kind: "GARAGE" },
        { id: "l2", tour_id: "t1", order_id: "o2", supplier_id: "s1", supplier: "AZ", reference: "B", kind: "weird" },
      ],
      returns: [
        { id: "r1", tour_id: "t1", leg: "GARAGE_TO_STORE", status: "A_FAIRE", ref: "RET-1", designation: "Étrier", destination: "Garage Meca", address: "12 rue X", city: "Nanterre", phone: "06" },
        { id: "r2", tour_id: "t1", leg: "STORE_TO_SUPPLIER", status: "FAIT", designation: "Alternateur", destination: "ACR", slip: "BR-1842", done_at: "2026-09-19T10:00:00Z", done_by: "Rachid" },
        { id: "r3", tour_id: "t1", leg: "SIDEWAYS", status: "A_FAIRE" },
      ],
    });
    expect(board.lines.map((l) => l.kind)).toEqual(["GARAGE", null]);
    expect(board.returns.map((r) => [r.leg, r.done, r.destination, r.slip ?? r.address])).toEqual([
      ["GARAGE_TO_STORE", false, "Garage Meca", "12 rue X"],
      ["STORE_TO_SUPPLIER", true, "ACR", "BR-1842"],
    ]);
    expect(returnStats(board.returns)).toEqual({ total: 2, done: 1, left: 1 });
    expect(returnStats(board.returns, "GARAGE_TO_STORE")).toEqual({ total: 1, done: 0, left: 1 });
  });

  it("names the tournée a part is deferred to, like the database does", () => {
    expect(nextStandardTour("10:00")).toEqual({ name: "Tournée 2", slot: "13:00", nextDay: false });
    expect(nextStandardTour("13:00")).toEqual({ name: "Tournée 3", slot: "15:00", nextDay: false });
    expect(nextStandardTour("15:00")).toEqual({ name: "Tournée 4", slot: "17:30", nextDay: false });
    expect(nextStandardTour("17:30")).toEqual({ name: "Tournée 1", slot: "10:00", nextDay: true });
    expect(nextStandardTour(null)).toEqual({ name: "Tournée 1", slot: "10:00", nextDay: true });
  });

  it("never defers a part to a Sunday: Saturday's last tournée goes to Monday morning", () => {
    expect(nextStandardTour("17:30", "2026-10-03")).toEqual({ name: "Tournée 1", slot: "10:00", nextDay: true, date: "2026-10-05" });
    expect(nextStandardTour("17:30", "2026-10-02")).toEqual({ name: "Tournée 1", slot: "10:00", nextDay: true, date: "2026-10-03" });
    expect(nextStandardTour("13:00", "2026-10-03")).toEqual({ name: "Tournée 3", slot: "15:00", nextDay: false, date: "2026-10-03" });
    expect(nextOpenDay("2026-10-04")).toBe("2026-10-05");
    expect(nextOpenDay("2026-10-03")).toBe("2026-10-03");
    expect(nextDayWord("2026-10-04", "2026-10-03")).toBe("demain");
    expect(nextDayWord("2026-10-05", "2026-10-03")).toBe("lundi");
  });

  it("hands a garage return to the next tournée, Monday after a Saturday evening or a Sunday", () => {
    // Paris is UTC+2 in early October.
    expect(nextTourFromNow(new Date("2026-10-03T12:30:00Z"))).toEqual({ date: "2026-10-03", name: "Tournée 3", slot: "15:00" });
    expect(nextTourFromNow(new Date("2026-10-03T16:00:00Z"))).toEqual({ date: "2026-10-05", name: "Tournée 1", slot: "10:00" });
    expect(nextTourFromNow(new Date("2026-10-04T09:00:00Z"))).toEqual({ date: "2026-10-05", name: "Tournée 1", slot: "10:00" });
    expect(nextTourFromNow(new Date("2026-10-02T16:00:00Z"))).toEqual({ date: "2026-10-03", name: "Tournée 1", slot: "10:00" });
  });

  it("follows the magasin's own week: two tournées on Saturday, nothing on Sunday, a late one on Monday", () => {
    const week: TourSchedule = parseTourSchedule([
      { weekday: 1, name: "Matin", slot: "09:00", cutoff: "08:30" },
      { weekday: 1, name: "Soir", slot: "19:00", cutoff: "18:30" },
      { weekday: 6, name: "Tournée 1", slot: "10:00", cutoff: "09:30" },
      { weekday: 6, name: "Tournée 2", slot: "13:00", cutoff: "12:00" },
    ]);
    expect(daySlots(week, "2026-10-03").map((s) => s.slot)).toEqual(["10:00", "13:00"]);
    expect(daySlots(week, "2026-10-04")).toEqual([]);
    expect(nextOpenDay("2026-10-04", week)).toBe("2026-10-05");
    // Saturday 14:30 Paris: both Saturday tournées have left → Monday « Matin ».
    expect(nextTourFromNow(new Date("2026-10-03T12:30:00Z"), week)).toEqual({ date: "2026-10-05", name: "Matin", slot: "09:00" });
    expect(nextStandardTour("13:00", "2026-10-03", week)).toEqual({ name: "Matin", slot: "09:00", nextDay: true, date: "2026-10-05" });
    expect(nextStandardTour("09:00", "2026-10-05", week)).toEqual({ name: "Soir", slot: "19:00", nextDay: false, date: "2026-10-05" });
    // Tuesday is closed in this week: Monday evening defers to the next open day.
    expect(nextStandardTour("19:00", "2026-10-05", week)).toEqual({ name: "Tournée 1", slot: "10:00", nextDay: true, date: "2026-10-10" });
    expect(parseTourSchedule([])).toBe(DEFAULT_TOUR_SCHEDULE);
  });

  it("shows a return done offline on top of the last board", () => {
    const board = parseSupplierTourBoard({
      date: "2026-09-19",
      tours: [{ id: "t1", name: "Tournée 1", slot: "10:00", status: "PLANIFIEE" }],
      lines: [],
      returns: [{ id: "r1", tour_id: "t1", leg: "GARAGE_TO_STORE", status: "A_FAIRE", designation: "Étrier", destination: "Garage" }],
    });
    const shown = applyQueuedTourActions(board, [{ kind: "return", returnId: "r1", returnDone: true }]);
    expect(shown.returns[0].done).toBe(true);
    expect(applyQueuedTourActions(board, [{ kind: "return", returnId: "zz", returnDone: true }])).toBe(board);
  });

  it("shows what was ticked offline on top of the last board", () => {
    const board = {
      date: "2026-09-15",
      defaults: {},
      upcoming: [],
      returns: [],
      schedule: DEFAULT_TOUR_SCHEDULE,
      returnMinutes: 20,
      tours: [tour({ id: "t1", name: "Tournée 1" })],
      lines: [line({ id: "a" }), line({ id: "b" })],
    };
    const shown = applyQueuedTourActions(board, [
      { kind: "pickup", lineId: "a", pickupStatus: "PICKED_UP" },
      { kind: "pickup", lineId: "a", pickupStatus: null },
      { kind: "pickup", lineId: "b", pickupStatus: "UNAVAILABLE" },
      { kind: "tour", tourId: "t1", tourStatus: "EN_COURS" },
      { kind: "deliver" },
    ]);
    expect(shown.lines.map((l) => l.pickupStatus)).toEqual([null, "UNAVAILABLE"]);
    expect(shown.tours[0].status).toBe("EN_COURS");
    expect(applyQueuedTourActions(board, [{ kind: "deliver" }])).toBe(board);
  });

  it("translates the server refusals", () => {
    expect(tourErrorMessage("This tour is assigned to another livreur.")).toBe("Cette tournée est confiée à un autre livreur.");
    expect(tourErrorMessage("This part has already been received at the magasin.")).toMatch(/déjà reçue/);
    expect(tourErrorMessage("boom")).toBe("boom");
  });
});

describe("changement de fournisseur", () => {
  const today = "2026-10-18";

  it("reads where the part now goes", () => {
    expect(
      parseChangedLineSupplier({
        line_id: "l1",
        supplier_id: "s-bosch",
        supplier: "Bosch",
        own_delivery: false,
        tour_id: "t2",
        tour_name: "Tournée 2",
        tour_date: "2026-10-19",
        tour_slot: "13:00:00",
        prevue_le: "2026-10-19T11:00:00+00:00",
      }),
    ).toEqual({
      lineId: "l1",
      supplierId: "s-bosch",
      supplier: "Bosch",
      ownDelivery: false,
      tourId: "t2",
      tourName: "Tournée 2",
      tourDate: "2026-10-19",
      tourSlot: "13:00",
      prevueLe: "2026-10-19T11:00:00+00:00",
    });
  });

  it("reads a supplier that delivers itself: no tournée at all", () => {
    const r = parseChangedLineSupplier({
      line_id: "l1",
      supplier_id: "s-ad",
      supplier: "Autodistribution",
      own_delivery: true,
      tour_id: null,
      tour_name: null,
      tour_date: null,
      tour_slot: null,
      prevue_le: "2026-10-20T06:00:00Z",
    });
    expect(r).toEqual({
      lineId: "l1",
      supplierId: "s-ad",
      supplier: "Autodistribution",
      ownDelivery: true,
      tourId: null,
      tourName: null,
      tourDate: null,
      tourSlot: null,
      prevueLe: "2026-10-20T06:00:00Z",
    });
    expect(parseChangedLineSupplier(null)).toMatchObject({ lineId: "", supplier: "Fournisseur", ownDelivery: false, tourId: null, prevueLe: null });
  });

  it("tells the counter where the part now comes from", () => {
    const viaTour = parseChangedLineSupplier({
      line_id: "l1",
      supplier_id: "s-bosch",
      supplier: "Bosch",
      tour_id: "t2",
      tour_name: "Tournée 2",
      tour_date: "2026-10-19",
      tour_slot: "13:00",
    });
    expect(supplierChangeLabel("GDB1322", viaTour, today)).toBe("GDB1322 recommandée chez Bosch — Tournée 2 · 13h00 demain");
    expect(supplierChangeLabel("GDB1322", { ...viaTour, tourDate: today }, today)).toBe("GDB1322 recommandée chez Bosch — Tournée 2 · 13h00 aujourd'hui");
    expect(supplierChangeLabel("GDB1322", { ...viaTour, tourDate: "2026-10-20" }, today)).toBe("GDB1322 recommandée chez Bosch — Tournée 2 · 13h00 mardi 20/10");
    const delivered = parseChangedLineSupplier({ line_id: "l1", supplier_id: "s-ad", supplier: "Bosch", own_delivery: true, prevue_le: "2026-10-20T06:00:00Z" });
    expect(supplierChangeLabel("GDB1322", delivered, today)).toBe("GDB1322 recommandée chez Bosch — livrée par le fournisseur, prévue le 20/10");
    expect(supplierChangeLabel("GDB1322", { ...delivered, prevueLe: null }, today)).toBe("GDB1322 recommandée chez Bosch — livrée par le fournisseur");
    expect(normalizeReferenceCommande("  gdb1322 ")).toBe("GDB1322");
    expect(normalizeReferenceCommande("   ")).toBeNull();
  });
});

describe("reporter la tournée (comptoir)", () => {
  // Monday 2026-10-19 11:30 Paris (09:30 UTC, CEST)
  const monday = new Date("2026-10-19T09:30:00Z");

  it("offers today's later tournées, then the next days, without the current one", () => {
    const choices = tourMoveChoices(monday, DEFAULT_TOUR_SCHEDULE, { date: "2026-10-19", name: "Tournée 2" }, 1);
    expect(choices.map((c) => c.key)).toEqual(["2026-10-19|Tournée 3", "2026-10-19|Tournée 4", "2026-10-20|Tournée 1", "2026-10-20|Tournée 2", "2026-10-20|Tournée 3", "2026-10-20|Tournée 4"]);
    expect(choices[0].label).toBe("Aujourd'hui · Tournée 3 (15h00)");
    expect(choices[2].label).toBe("Demain · Tournée 1 (10h00)");
  });

  it("skips Sunday and names the day beyond tomorrow", () => {
    // Saturday 2026-10-24 18:00 Paris: nothing left today, Sunday closed → Monday
    const saturday = new Date("2026-10-24T16:00:00Z");
    const choices = tourMoveChoices(saturday, DEFAULT_TOUR_SCHEDULE, null, 2);
    expect(choices[0]).toMatchObject({ date: "2026-10-26", name: "Tournée 1" });
    expect(choices[0].label).toBe("Lundi 26/10 · Tournée 1 (10h00)");
    expect(choices.every((c) => c.date !== "2026-10-25")).toBe(true);
  });

  it("reads where the part now goes and says it to the counter", () => {
    const r = parseMovedLine({ line_id: "l1", tour_id: "t2", tour_name: "Tournée 2", tour_date: "2026-10-20", tour_slot: "13:00:00", prevue_le: "2026-10-20T11:00:00+00:00", previous_tour_name: "Tournée 4", previous_tour_date: "2026-10-19" });
    expect(r).toMatchObject({ tourId: "t2", tourName: "Tournée 2", tourDate: "2026-10-20", tourSlot: "13:00", previousTourName: "Tournée 4" });
    expect(tourMoveLabel("GDB1322", r, "2026-10-19")).toBe("GDB1322 reportée sur Tournée 2 · 13h00 demain (était Tournée 4 aujourd'hui)");
    expect(tourMoveLabel("GDB1322", { ...r, previousTourDate: "2026-10-20" }, "2026-10-19")).toBe("GDB1322 reportée sur Tournée 2 · 13h00 demain (était Tournée 4)");
  });
});

describe("étiquette « Livraison » (commande déjà partie avec un livreur)", () => {
  it("reads the dispatched livreur from the RPC JSON", () => {
    const board = parseSupplierTourBoard({
      date: "2026-10-19",
      tours: [{ id: "t1", name: "Tournée 1", slot: "10:00" }],
      lines: [
        { id: "l1", tour_id: "t1", order_id: "o1", supplier_id: "s1", supplier: "AZ", reference: "A", kind: "GARAGE", delivery_livreur_id: "lv1", delivery_livreur: "Rachid" },
        { id: "l2", tour_id: "t1", order_id: "o2", supplier_id: "s1", supplier: "AZ", reference: "B", kind: "GARAGE", delivery_livreur_id: null, delivery_livreur: null },
      ],
    });
    expect(board.lines.map((l) => [l.deliveryLivreurId, l.deliveryLivreur])).toEqual([
      ["lv1", "Rachid"],
      [null, null],
    ]);
  });

  it("labels the part for the livreur who has the delivery, and names a colleague otherwise", () => {
    const mine = line({ id: "A", kind: "GARAGE", deliveryLivreurId: "lv1", deliveryLivreur: "Rachid", client: null });
    expect(deliveryTag(mine, "lv1")).toBe("Livraison");
    expect(deliveryTag(mine, "lv2")).toBe("Livraison · Rachid");
    // The counter (no livreur logged in) just sees that the part is already in delivery.
    expect(deliveryTag(mine, null)).toBe("Livraison");
    // With the client it goes to (2026-12-13).
    const named = { ...mine, deliveryClient: "Garage Dupont" };
    expect(deliveryTag(named, "lv1")).toBe("Livraison · Garage Dupont");
    expect(deliveryTag(named, "lv2")).toBe("Livraison · Garage Dupont (Rachid)");
    expect(deliveryTag({ ...mine, client: "Garage Dupont" }, null)).toBe("Livraison · Garage Dupont");
    expect(deliveryTag(line({ id: "B", kind: "GARAGE" }), "lv1")).toBeNull();
    // Dispatched to a livreur whose name is unknown: the plain tag, nothing broken.
    expect(deliveryTag(line({ id: "C", deliveryLivreurId: "lv9", deliveryLivreur: null }), "lv1")).toBe("Livraison");
  });
});
