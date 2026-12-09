"use client";

import { useEffect, useRef } from "react";
import type { StockLabelData } from "@/lib/stock-labels";
import { printTicket } from "@/lib/print-ticket";

/*
 * Étiquette « REF STOCK » (2026-12-06): one short 80 mm label per unit of a
 * réappro line pointed received, to stick on the part. The reference as big
 * as the roll allows, then the order and the date — no supplier name (user,
 * 2026-12-09). Black only, like every ticket.
 */
/**
 * The reference as big as the 72 mm of the roll allow (user, 2026-12-06: no
 * « STOCK 1/2 » tag, no barcode, the reference three times bigger). Lucida
 * Console is about 0.62 em wide per character: the size follows the length,
 * from 54 pt for a short reference down to 18 pt for a very long one.
 */
function referenceSizePt(reference: string): number {
  const n = Math.max(1, reference.trim().length);
  return Math.max(18, Math.min(54, Math.floor(200 / (0.62 * n))));
}

export function StockLabel({ data }: { data: StockLabelData }) {
  const des = data.designation.trim();
  const same = !des || des.toLowerCase() === data.reference.trim().toLowerCase();
  const today = new Date().toLocaleDateString("fr-FR");
  return (
    <div className="tk-doc tk-label">
      <p className="tk-label-ref" style={{ fontSize: `${referenceSizePt(data.reference)}pt` }}>
        {data.reference}
      </p>
      {data.bundle && <p className="tk-label-count">× {data.count}</p>}
      {!same && <p className="tk-label-des">{des}</p>}
      <p className="tk-label-meta">
        {[data.orderRef, today].filter(Boolean).join(" · ")}
      </p>
    </div>
  );
}

/**
 * Prints a batch of labels as soon as it is mounted (one page each, the
 * printer cuts between them), like AutoPrintTicket. `onDone` fires once the
 * print dialog closes so the parent can unmount it.
 */
export function AutoPrintLabels({ labels, title, onDone }: { labels: StockLabelData[]; title: string; onDone: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const done = useRef(onDone);
  useEffect(() => {
    done.current = onDone;
  }, [onDone]);

  useEffect(() => {
    const finish = () => {
      window.removeEventListener("afterprint", finish);
      done.current();
    };
    window.addEventListener("afterprint", finish);
    const frame = window.requestAnimationFrame(() => {
      // A label is short: no 60 mm minimum page.
      printTicket(title, ref.current, { minHeightMm: 28 });
    });
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener("afterprint", finish);
    };
  }, [title]);

  return (
    <div className="tk-print-only" ref={ref}>
      {labels.map((l, i) => (
        <StockLabel key={`${l.reference}-${i}`} data={l} />
      ))}
    </div>
  );
}
