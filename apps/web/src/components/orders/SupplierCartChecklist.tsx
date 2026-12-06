"use client";

import { AlertTriangle, Check, ExternalLink, Lock, ShoppingBasket } from "lucide-react";
import { useState } from "react";

/*
 * « Valide le panier chez ton fournisseur » (2026-12-06, user's mockup).
 *
 * Saving a client order in the app does not order the part: the cashier must
 * still validate the cart on each supplier's website, and used to forget.
 * Right after the order is saved, this popup lists the suppliers of its lines,
 * opens their site, and only closes once every cart is ticked as validated.
 * Without a supplier (parts from the stock) it is a plain confirmation.
 */

export type CartSupplier = { id: string; name: string; website: string | null };

/** The distinct suppliers of the lines just ordered, in the order they appear. */
export function cartSuppliersOf(
  lines: { supplierId: string | null | undefined }[],
  suppliers: { id: string; name: string; website?: string | null }[],
): CartSupplier[] {
  const seen = new Set<string>();
  const out: CartSupplier[] = [];
  for (const l of lines) {
    const id = l.supplierId ?? "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const s = suppliers.find((x) => x.id === id);
    out.push({ id, name: s?.name ?? "Fournisseur", website: s?.website ?? null });
  }
  return out;
}

/** A website typed without its scheme still opens. */
export function supplierHref(website: string | null): string | null {
  const v = (website ?? "").trim();
  if (!v) return null;
  return /^https?:\/\//i.test(v) ? v : `https://${v}`;
}

export function SupplierCartChecklist({
  orderRef,
  vendeur,
  suppliers,
  onDone,
}: {
  orderRef: string;
  vendeur: string | null;
  suppliers: CartSupplier[];
  onDone: () => void;
}) {
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const allChecked = suppliers.every((s) => checked.has(s.id));
  const toggle = (id: string) =>
    setChecked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  if (suppliers.length === 0) {
    return (
      <div className="ga-modal-overlay" onClick={onDone}>
        <div className="ga-modal nc-ack" role="alertdialog" aria-modal="true" aria-labelledby="nc-ack-title" onClick={(e) => e.stopPropagation()}>
          <div className="ga-modal-form nc-ack-body">
            <span className="nc-success-icon">
              <Check className="h-8 w-8" />
            </span>
            <h2 className="nc-success-title" id="nc-ack-title">Commande enregistrée</h2>
            <p className="nc-success-sub">
              <strong>{orderRef}</strong> — aucune commande fournisseur à valider : les pièces viennent du stock.
            </p>
            <button type="button" className="od-btn od-btn--primary nc-ack-btn" autoFocus onClick={onDone}>
              <Check className="h-4 w-4" /> OK
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="ga-modal-overlay">
      <div className="ga-modal sc-modal" role="alertdialog" aria-modal="true" aria-labelledby="sc-title">
        <div className="ga-modal-form sc-body">
          <p className="sc-saved">
            <Check className="h-4 w-4" /> Commande client enregistrée
          </p>
          <div className="sc-head">
            <ShoppingBasket className="sc-head-icon" />
            <div>
              <h2 className="sc-title" id="sc-title">
                Valide le panier chez {suppliers.length > 1 ? "tes fournisseurs" : "ton fournisseur"}
              </h2>
              <p className="sc-sub">L&apos;enregistrement client ne commande pas la pièce.</p>
            </div>
          </div>

          {suppliers.map((s) => {
            const href = supplierHref(s.website);
            return (
              <div key={s.id} className="sc-supplier">
                <div className="sc-supplier-name">
                  <span>Fournisseur</span>
                  <strong>{s.name}</strong>
                </div>
                {href ? (
                  <a href={href} target="_blank" rel="noreferrer" className="od-btn od-btn--primary sc-open">
                    <ExternalLink className="h-4 w-4" /> Ouvrir le fournisseur
                  </a>
                ) : (
                  <span className="sc-nosite">Site non renseigné — à ajouter dans Fournisseurs</span>
                )}
              </div>
            );
          })}

          <p className="sc-warn">
            <AlertTriangle className="h-5 w-5" />
            <span>
              Sans validation du panier fournisseur, <strong>la commande n&apos;est pas envoyée.</strong>
            </span>
          </p>

          {suppliers.map((s) => (
            <label key={s.id} className="sc-check">
              <input type="checkbox" checked={checked.has(s.id)} onChange={() => toggle(s.id)} />
              <span>
                J&apos;ai validé le panier chez <strong>{s.name}</strong> et reçu la confirmation.
              </span>
            </label>
          ))}

          <button type="button" className="od-btn od-btn--primary sc-confirm" disabled={!allChecked} onClick={onDone}>
            {allChecked ? <Check className="h-5 w-5" /> : <Lock className="h-5 w-5" />} Confirmer et terminer
          </button>
          <p className="sc-hint">
            {allChecked ? "Tout est validé : vous pouvez terminer." : `Coche${suppliers.length > 1 ? "z chaque case" : " la case"} après avoir vérifié l'envoi.`}
          </p>

          <div className="sc-foot">
            <span>
              Vendeur : <strong>{vendeur ?? "—"}</strong>
            </span>
            <span>{orderRef}</span>
          </div>
        </div>
      </div>
    </div>
  );
}
