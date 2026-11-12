"use client";

import { Check, ListTodo, Loader2, Plus, RefreshCw, RotateCcw, Search, Trash2, X } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAuth } from "@/components/providers/AuthProvider";
import { Toast } from "@/components/ui/Toast";
import { createClient } from "@/lib/supabase/client";
import {
  addStockReminder,
  countStockReminders,
  deleteStockReminder,
  loadStockReminders,
  REMINDER_COUNT_EVENT,
  setStockReminderDone,
  type StockReminder,
} from "@/lib/data/stock-reminders";

function fmtWhen(value: string | null): string {
  if (!value) return "—";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString("fr-FR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
}

/**
 * « À réintégrer pour le stock » (2026-11-13): the reminder list of parts to
 * order. Type a reference, it stays on the list until the order is placed
 * and the line is ticked « Commandée ».
 */
export default function ReintegrerPage() {
  const { profile } = useAuth();
  const orgId = profile?.organization_id;

  const [rows, setRows] = useState<StockReminder[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [showDone, setShowDone] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<Set<string>>(new Set());

  // The add row.
  const [reference, setReference] = useState("");
  const [designation, setDesignation] = useState("");
  const [quantity, setQuantity] = useState("1");
  const [note, setNote] = useState("");
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  const refInput = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    if (!orgId) return;
    setLoading(true);
    setError(null);
    try {
      setRows(await loadStockReminders(createClient(), orgId, { includeDone: showDone }));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [orgId, showDone]);

  useEffect(() => {
    void load();
  }, [load]);

  const open = useMemo(() => rows.filter((r) => !r.doneAt), [rows]);
  const done = useMemo(() => rows.filter((r) => r.doneAt), [rows]);

  // The menu counter follows the list right away.
  useEffect(() => {
    if (loading || error) return;
    window.dispatchEvent(new CustomEvent(REMINDER_COUNT_EVENT, { detail: open.length }));
  }, [open.length, loading, error]);

  const matches = useCallback(
    (r: StockReminder) => {
      const q = search.trim().toLowerCase();
      if (!q) return true;
      return [r.reference, r.designation ?? "", r.note ?? "", r.createdBy ?? ""].some((v) => v.toLowerCase().includes(q));
    },
    [search],
  );
  const openShown = useMemo(() => open.filter(matches), [open, matches]);
  const doneShown = useMemo(() => done.filter(matches), [done, matches]);

  async function add(e: React.FormEvent) {
    e.preventDefault();
    if (!orgId || adding) return;
    const ref = reference.trim();
    if (!ref) {
      setAddError("Indiquez la référence de la pièce.");
      refInput.current?.focus();
      return;
    }
    setAdding(true);
    setAddError(null);
    try {
      const sb = createClient();
      await addStockReminder(sb, orgId, { reference: ref, designation, quantity: Number(quantity) || 1, note });
      setReference("");
      setDesignation("");
      setQuantity("1");
      setNote("");
      setNotice(`${ref.toUpperCase()} notée : à commander.`);
      setRows(await loadStockReminders(sb, orgId, { includeDone: showDone }));
      // Straight to the next part.
      refInput.current?.focus();
    } catch (err) {
      setAddError(err instanceof Error ? err.message : String(err));
    } finally {
      setAdding(false);
    }
  }

  async function mark(r: StockReminder, isDone: boolean) {
    setBusy((prev) => new Set(prev).add(r.id));
    setError(null);
    try {
      await setStockReminderDone(createClient(), r.id, isDone);
      setRows((prev) =>
        prev.map((x) => (x.id === r.id ? { ...x, doneAt: isDone ? new Date().toISOString() : null } : x)),
      );
      setNotice(isDone ? `${r.reference} : commandée, retirée du rappel.` : `${r.reference} : remise dans le rappel.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy((prev) => {
        const next = new Set(prev);
        next.delete(r.id);
        return next;
      });
    }
  }

  async function remove(r: StockReminder) {
    setBusy((prev) => new Set(prev).add(r.id));
    setError(null);
    try {
      await deleteStockReminder(createClient(), r.id);
      setRows((prev) => prev.filter((x) => x.id !== r.id));
      setNotice(`${r.reference} : rappel supprimé.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy((prev) => {
        const next = new Set(prev);
        next.delete(r.id);
        return next;
      });
    }
  }

  // Keep the menu counter honest after a reload elsewhere.
  useEffect(() => {
    if (!orgId) return;
    void countStockReminders(createClient(), orgId).then(
      (n) => window.dispatchEvent(new CustomEvent(REMINDER_COUNT_EVENT, { detail: n })),
      () => {},
    );
  }, [orgId]);

  const renderRow = (r: StockReminder) => (
    <tr key={r.id} className={r.doneAt ? "sr-row--done" : undefined}>
      <td>
        <p className="od-ref">{r.reference}</p>
        {r.designation && <p className="rl-muted">{r.designation}</p>}
      </td>
      <td className="stk-th-center"><strong>{r.quantity}</strong></td>
      <td>{r.note ?? <span className="rl-muted">—</span>}</td>
      <td>
        {fmtWhen(r.createdAt)}
        {r.createdBy && <p className="rl-muted">{r.createdBy}</p>}
      </td>
      <td className="stk-th-center">
        <div className="sr-actions">
          {r.doneAt ? (
            <button type="button" className="rc-act" disabled={busy.has(r.id)} onClick={() => void mark(r, false)} title="Remettre dans le rappel">
              {busy.has(r.id) ? <Loader2 className="h-3.5 w-3.5 nc-spin" /> : <RotateCcw className="h-3.5 w-3.5" />} Remettre
            </button>
          ) : (
            <button type="button" className="rc-act rc-act--remise" disabled={busy.has(r.id)} onClick={() => void mark(r, true)} title="La commande est passée">
              {busy.has(r.id) ? <Loader2 className="h-3.5 w-3.5 nc-spin" /> : <Check className="h-3.5 w-3.5" />} Commandée
            </button>
          )}
          <button type="button" className="rc-act rc-act--quiet" disabled={busy.has(r.id)} onClick={() => void remove(r)} title="Supprimer ce rappel" aria-label={`Supprimer ${r.reference}`}>
            <Trash2 className="h-3.5 w-3.5" />
          </button>
        </div>
      </td>
    </tr>
  );

  return (
    <div className="stk-page">
      <header className="stk-header">
        <div>
          <h1 className="stk-title">À réintégrer pour le stock</h1>
          <p className="stk-sub">
            Le pense-bête des pièces à commander pour le stock : notez la référence pour ne pas l&apos;oublier, cochez-la une fois
            la commande passée.
          </p>
        </div>
        <div className="stk-header-actions">
          <Link href="/dashboard/stock" className="od-btn od-btn--ghost">
            Pièces à recommander
          </Link>
          <button type="button" className="od-btn od-btn--ghost" onClick={() => void load()} disabled={loading}>
            {loading ? <Loader2 className="h-4 w-4 nc-spin" /> : <RefreshCw className="h-4 w-4" />}
            Actualiser
          </button>
        </div>
      </header>

      {error && <div className="nc-error">{error}</div>}

      <form className="stk-card sr-add" onSubmit={(e) => void add(e)}>
        <div className="stk-card-head">
          <span className="stk-card-titles">
            <span className="stk-card-title"><Plus className="h-4 w-4" /> Noter une pièce à commander</span>
            <span className="stk-card-sub">La référence suffit ; le reste est facultatif. Entrée pour ajouter.</span>
          </span>
        </div>
        <div className="sr-add-row">
          <label className="od-field sr-add-ref">
            <span className="od-label">Référence <span className="od-req">*</span></span>
            <input
              ref={refInput}
              className="od-input"
              value={reference}
              onChange={(e) => setReference(e.target.value)}
              placeholder="GDB1322"
              autoFocus
              autoComplete="off"
              spellCheck={false}
            />
          </label>
          <label className="od-field sr-add-des">
            <span className="od-label">Désignation</span>
            <input className="od-input" value={designation} onChange={(e) => setDesignation(e.target.value)} placeholder="Plaquettes avant…" autoComplete="off" />
          </label>
          <label className="od-field sr-add-qty">
            <span className="od-label">Qté</span>
            <input className="od-input" type="number" min={1} step={1} value={quantity} onChange={(e) => setQuantity(e.target.value)} />
          </label>
          <label className="od-field sr-add-note">
            <span className="od-label">Note</span>
            <input className="od-input" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Fournisseur, client qui l'attend…" autoComplete="off" />
          </label>
          <button type="submit" className="od-btn od-btn--primary sr-add-btn" disabled={adding || !orgId}>
            {adding ? <Loader2 className="h-4 w-4 nc-spin" /> : <Plus className="h-4 w-4" />} Ajouter
          </button>
        </div>
        {addError && <div className="nc-error">{addError}</div>}
      </form>

      <div className="stk-search">
        <Search className="stk-search-icon" />
        <input
          className="stk-search-input"
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Rechercher : référence, désignation, note…"
          aria-label="Rechercher dans le rappel"
        />
        {search && (
          <button type="button" className="stk-search-clear" onClick={() => setSearch("")} aria-label="Effacer la recherche">
            <X />
          </button>
        )}
      </div>

      <section className="stk-card">
        <div className="stk-card-head">
          <span className="stk-card-titles">
            <span className="stk-card-title"><ListTodo className="h-4 w-4" /> À commander</span>
            <span className="stk-card-sub">{open.length === 0 ? "Rien en attente." : `${open.length} référence${open.length > 1 ? "s" : ""} à commander.`}</span>
          </span>
          {open.length > 0 && <span className="stk-card-badge">{search.trim() ? `${openShown.length} / ${open.length}` : open.length}</span>}
          <label className="rc-check rc-check--label sr-show-done">
            <input type="checkbox" checked={showDone} onChange={(e) => setShowDone(e.target.checked)} />
            Voir les commandées (30 jours)
          </label>
        </div>
        <div className="rl-table-wrap">
          <table className="stk-table">
            <thead>
              <tr>
                <th>Référence / Désignation</th>
                <th className="stk-th-center">Qté</th>
                <th>Note</th>
                <th>Notée le</th>
                <th className="stk-th-center">Action</th>
              </tr>
            </thead>
            <tbody>
              {loading && rows.length === 0 ? (
                <tr>
                  <td colSpan={5} className="rc-empty-cell"><Loader2 className="h-5 w-5 nc-spin" /> Chargement…</td>
                </tr>
              ) : openShown.length === 0 ? (
                <tr>
                  <td colSpan={5} className="rc-empty-cell">
                    <ListTodo className="h-5 w-5" /> {open.length === 0 ? "Rien à commander : notez une référence ci-dessus." : "Aucune référence ne correspond à la recherche."}
                  </td>
                </tr>
              ) : (
                openShown.map(renderRow)
              )}
            </tbody>
          </table>
        </div>
      </section>

      {showDone && (
        <section className="stk-card">
          <div className="stk-card-head">
            <span className="stk-card-titles">
              <span className="stk-card-title"><Check className="h-4 w-4" /> Commandées</span>
              <span className="stk-card-sub">Cochées ces 30 derniers jours.</span>
            </span>
            {done.length > 0 && <span className="stk-card-badge">{done.length}</span>}
          </div>
          <div className="rl-table-wrap">
            <table className="stk-table">
              <thead>
                <tr>
                  <th>Référence / Désignation</th>
                  <th className="stk-th-center">Qté</th>
                  <th>Note</th>
                  <th>Notée le</th>
                  <th className="stk-th-center">Action</th>
                </tr>
              </thead>
              <tbody>
                {doneShown.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="rc-empty-cell">Aucune référence commandée ces 30 derniers jours.</td>
                  </tr>
                ) : (
                  doneShown.map(renderRow)
                )}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {notice && <Toast message={notice} onClose={() => setNotice(null)} />}
    </div>
  );
}
