import { describe, expect, it } from "vitest";
import { MAX_PER_LINE, missingUnits, stockLabelsFor, type StockLabelLine } from "./stock-labels";

const line = (p: Partial<StockLabelLine> & { id: string }): StockLabelLine => ({
  reference: "GDB1322",
  designation: "Plaquettes",
  supplierName: "AD",
  orderRef: "REQ-2026-00001",
  isRestock: true,
  ...p,
});

describe("étiquettes REF STOCK", () => {
  it("prints one label per unit of a réappro line, numbered", () => {
    const labels = stockLabelsFor([line({ id: "a" })], new Map([["a", 3]]));
    expect(labels.map((l) => `${l.index}/${l.count}`)).toEqual(["1/3", "2/3", "3/3"]);
    expect(labels[0]).toMatchObject({ reference: "GDB1322", supplier: "AD", orderRef: "REQ-2026-00001", bundle: false });
  });

  it("never prints for a client order, nor for a line with nothing received now", () => {
    const labels = stockLabelsFor([line({ id: "a", isRestock: false }), line({ id: "b" })], new Map([["a", 2], ["b", 0]]));
    expect(labels).toEqual([]);
  });

  it("bundles a big quantity on a single « × N » label", () => {
    const labels = stockLabelsFor([line({ id: "a" })], new Map([["a", MAX_PER_LINE + 5]]));
    expect(labels).toHaveLength(1);
    expect(labels[0]).toMatchObject({ bundle: true, count: MAX_PER_LINE + 5 });
  });

  it("« Tout reçu » prints what was still missing on each line", () => {
    const units = missingUnits([
      { id: "a", quantity: 4, received: 1 },
      { id: "b", quantity: 2, received: 2 },
    ]);
    expect([...units.entries()]).toEqual([["a", 3], ["b", 0]]);
  });
});
