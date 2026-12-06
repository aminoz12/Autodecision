/*
 * Étiquettes « REF STOCK » (2026-12-06, user: « lors du pointage, retour en
 * stock, lorsqu'on valide Tout reçu : impression étiquette REF STOCK pour
 * coller sur la pièce »). When the units of a réappro line are pointed
 * received, one label per unit comes out of the ticket printer — the
 * reference, big, with its barcode — to stick on the part before it goes on
 * the shelf. Beyond MAX_PER_LINE units, a single label marked « × N » keeps
 * the roll from running out on a box of screws.
 */

export const MAX_PER_LINE = 10;

export type StockLabelLine = {
  id: string;
  reference: string;
  designation: string;
  supplierName: string | null;
  orderRef: string;
  isRestock: boolean;
};

export type StockLabelData = {
  reference: string;
  designation: string;
  supplier: string | null;
  orderRef: string;
  /** « 2/3 »: this label among the units of the line; `count` units in all. */
  index: number;
  count: number;
  /** When one label stands for all the units (count > MAX_PER_LINE). */
  bundle: boolean;
};

/**
 * The labels to print for what was just pointed: `units` = line id → units
 * received now. Lines of a client order never get one (the parts go to the
 * client, not on the shelf).
 */
export function stockLabelsFor(lines: StockLabelLine[], units: ReadonlyMap<string, number>): StockLabelData[] {
  const out: StockLabelData[] = [];
  for (const l of lines) {
    if (!l.isRestock) continue;
    const n = Math.max(0, Math.floor(units.get(l.id) ?? 0));
    if (n === 0) continue;
    const base = { reference: l.reference, designation: l.designation, supplier: l.supplierName, orderRef: l.orderRef };
    if (n > MAX_PER_LINE) {
      out.push({ ...base, index: 1, count: n, bundle: true });
      continue;
    }
    for (let i = 1; i <= n; i++) out.push({ ...base, index: i, count: n, bundle: false });
  }
  return out;
}

/** Units received by « Tout reçu » / « Reçu » on a line: everything still missing. */
export function missingUnits(lines: { id: string; quantity: number; received: number }[]): Map<string, number> {
  return new Map(lines.map((l) => [l.id, Math.max(0, l.quantity - l.received)]));
}
