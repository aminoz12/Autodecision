"use client";

import { useEffect, useRef } from "react";
import type { StockLabelData } from "@/lib/stock-labels";
import { printTicket } from "@/lib/print-ticket";
import { Barcode } from "./OrderTicket";

/*
 * Étiquette « REF STOCK » (2026-12-06): one short 80 mm label per unit of a
 * réappro line pointed received, to stick on the part. The reference, big,
 * its barcode, then where it comes from. Black only, like every ticket.
 */
export function StockLabel({ data }: { data: StockLabelData }) {
  const des = data.designation.trim();
  const same = !des || des.toLowerCase() === data.reference.trim().toLowerCase();
  const today = new Date().toLocaleDateString("fr-FR");
  return (
    <div className="tk-doc tk-label">
      <p className="tk-label-tag">Stock{data.bundle ? ` · × ${data.count}` : data.count > 1 ? ` · ${data.index}/${data.count}` : ""}</p>
      <p className="tk-label-ref">{data.reference}</p>
      {!same && <p className="tk-label-des">{des}</p>}
      <Barcode value={data.reference} />
      <p className="tk-label-meta">
        {[data.supplier, data.orderRef, today].filter(Boolean).join(" · ")}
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
