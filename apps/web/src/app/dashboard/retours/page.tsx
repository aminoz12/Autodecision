"use client";

import {
  Ban,
  Banknote,
  Check,
  Clock,
  FileText,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Truck,
  Wallet,
  X,
  ShieldCheck,
} from "lucide-react";
import type { SupabaseClient } from "@supabase/supabase-js";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Suspense, useCallback, useEffect, useMemo, useState, useRef } from "react";
import { useAuth } from "@/components/providers/AuthProvider";
import { PAYMENT_MODES, PAYMENT_MODE_LABEL, type PaymentMode } from "@/lib/data/payments";
import { SearchParamEffect } from "@/components/ui/SearchParamEffect";
import { Toast } from "@/components/ui/Toast";
import { createClient } from "@/lib/supabase/client";
import {
  createWalkInReturn,
  deductionMessage,
  fmtDate,
  fmtMoney,
  loadDeduction,
  loadRefundableOrders,
  validateGarageReturn,
  loadReturns,
  settleClientReturn,
  updateReturnTreatment,
  type RefundableOrder,
  type ReturnRow,
  type ReturnTreatment,
} from "@/lib/data/saas";
import { addDays, assignReturnLeg, daySlots, DEFAULT_TOUR_SCHEDULE, ensureSupplierTour, loadTourSchedule, nextDayWord, nextOpenDay, parisDate, type ReturnLeg, type TourSchedule, nextTourFromNow } from "@/lib/data/tournees";
import { OpenCaseDialog, type OpenCasePreset } from "@/components/sav/OpenCaseDialog";
import { ReceiveReturnDialog } from "@/components/returns/ReceiveReturnDialog";
import { loadReturnQualifications, loadSavSettingsSafe, qualifyReturns } from "@/lib/data/sav";
import { PART_CONDITIONS, RETURN_MOTIFS, RETURN_MOTIF_BY_CODE, daysBetween, motifLabel, parisToday, parseDay } from "@/lib/sav";
import { RETURN_CONDITIONS_LINES, feeAmount, netRefund, returnConditions, type ReturnConditions } from "@/lib/return-conditions";

const TREATMENT_LABEL: Record<string, string> = {
  A_TRAITER: "À traiter",
  DEMANDE_ENVOYEE: "Demande envoyée",
  A_RECUPERER: "À récupérer",
  ACCEPTE: "Accepté",
  REFUSE: "Refusé",
  REMBOURSE: "Remboursé",
  AVOIR: "Avoir émis",
};

const FILTER_CHIPS: { id: string; label: string }[] = [
  { id: "TOUS", label: "Tous" },
  { id: "A_VALIDER", label: "Garage à valider" },
  { id: "A_TRAITER", label: "À traiter" },
  { id: "DEMANDE_ENVOYEE", label: "Demande envoyée" },
  { id: "A_RECUPERER", label: "À récupérer" },
  { id: "ACCEPTE", label: "Acceptés" },
  { id: "REFUSE", label: "Refusés" },
  { id: "REMBOURSE", label: "Remboursés" },
  { id: "AVOIR", label: "Avoirs" },
];

/** Next steps of the supplier-return pipeline, keyed by current treatment. */
const NEXT_STEPS: Record<
  string,
  { to: ReturnTreatment; label: string; cls: string }[]
> = {
  A_TRAITER: [{ to: "DEMANDE_ENVOYEE", label: "Envoyer la demande", cls: "send" }],
  DEMANDE_ENVOYEE: [{ to: "A_RECUPERER", label: "À récupérer", cls: "pickup" }],
  A_RECUPERER: [
    { to: "ACCEPTE", label: "Accepté", cls: "accept" },
    { to: "REFUSE", label: "Refusé", cls: "refuse" },
  ],
  ACCEPTE: [{ to: "REMBOURSE", label: "Remboursé", cls: "accept" }],
};

/** A return the garage asked for from its portal, or any garage return handled by the magasin. */
function isGarageFlow(row: ReturnRow): boolean {
  return row.isGarage && !row.hasSupplier;
}

/** The label the counter reads: the garage flow words for garage returns, the pipeline words otherwise. */
function treatmentLabelFor(row: ReturnRow): string {
  if (row.compensation === "REMPLACEMENT") return "Remplacé";
  // An avoir that paid what the client owed right away (migration 20261005010000).
  if (row.compensation === "DEDUCTION" && row.treatment === "AVOIR") return "Déduit de l'encours";
  if (isGarageFlow(row)) {
    if (row.treatment === "A_TRAITER") return "Retour demandé";
    if (row.treatment === "A_RECUPERER") return row.legDone ? "Récupéré — à réceptionner" : "À récupérer";
    if (row.treatment === "ACCEPTE") return "Retourné";
  }
  return TREATMENT_LABEL[row.treatment] ?? row.treatment;
}

function treatmentTone(status: string) {
  if (status === "ACCEPTE" || status === "REMBOURSE" || status === "AVOIR") return "green";
  if (status === "REFUSE") return "red";
  if (status === "DEMANDE_ENVOYEE") return "blue";
  if (status === "A_RECUPERER") return "violet";
  return "amber";
}

type TourChoice = { key: string; label: string; date: string; name: string; slot: string };

/** Today's and the next open day's tournées (Paramètres → Tournées), the next departure first (today's gone tours last). */
function tourChoicesFrom(now: Date, schedule: TourSchedule): TourChoice[] {
  const today = parisDate(now);
  const next = nextOpenDay(addDays(today, 1), schedule);
  const nextWord = nextDayWord(next, today);
  const hhmm = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Paris", hour: "2-digit", minute: "2-digit", hour12: false }).format(now);
  const all = [today, next].flatMap((date) =>
    daySlots(schedule, date).map((t) => ({
      key: `${date}|${t.name}`,
      date,
      name: t.name,
      slot: t.slot,
      label: `${date === today ? "Aujourd'hui" : nextWord.charAt(0).toUpperCase() + nextWord.slice(1)} · ${t.name} (${t.slot.replace(":", "h")})`,
    })),
  );
  const upcoming = all.filter((c) => c.date !== today || c.slot > hhmm);
  const gone = all.filter((c) => c.date === today && c.slot <= hhmm);
  return [...upcoming, ...gone];
}

/** The gross value a refund starts from: a garage request or a bare line value; 0 for a counter return that already holds its net amount. */
function grossOf(row: ReturnRow): number {
  if (row.requestedByGarage) return row.amount > 0 ? row.amount : row.lineValue;
  return row.amount > 0 ? 0 : row.lineValue;
}

/** A return the livreur can handle: collect at a garage, or drop at the supplier. */
function canHandToLivreur(row: ReturnRow): boolean {
  return Boolean((row.isGarage && row.clientId) || row.hasSupplier);
}

/** What the counter gives back for a return: DEDUCTION takes it off what the client owes (migration 20261005010000). */
type Compensation = "REMBOURSEMENT" | "AVOIR" | "REMPLACEMENT" | "DEDUCTION";
type SettleMode = "REMBOURSEMENT" | "AVOIR" | "DEDUCTION";

const SETTLE_MODES: { id: SettleMode; label: string }[] = [
  { id: "REMBOURSEMENT", label: "Rembourser" },
  { id: "AVOIR", label: "Faire un avoir" },
  { id: "DEDUCTION", label: "Déduire de l'encours" },
];

/** The magasin's clients PRO (clients.account_type): they buy on account like garages. None on a database without the column. */
async function loadProClientIds(sb: SupabaseClient, orgId: string): Promise<Set<string>> {
  try {
    const { data, error } = await sb.from("clients").select("id").eq("organization_id", orgId).eq("account_type", "PRO");
    if (error) return new Set();
    return new Set(((data ?? []) as unknown as { id: string }[]).map((c) => String(c.id)));
  } catch {
    return new Set();
  }
}

/** The picked order's client is a garage, and what is still to pay on the order: « Déduire de l'encours » is then the default. */
async function loadOrderAccount(sb: SupabaseClient, orderId: string): Promise<{ garage: boolean; due: number } | null> {
  try {
    const { data, error } = await sb.from("orders").select("solde_restant,clients(is_garage)").eq("id", orderId).maybeSingle();
    if (error || !data) return null;
    const row = data as unknown as Record<string, unknown>;
    const client = (Array.isArray(row.clients) ? row.clients[0] : row.clients) as { is_garage?: boolean } | null | undefined;
    return { garage: client?.is_garage === true, due: Math.max(0, Number(row.solde_restant) || 0) };
  } catch {
    return null;
  }
}

/** How a return type reads on screen (the database keeps the code). */
const RETURN_TYPE_LABEL: Record<string, string> = {
  RETOURNABLE: "Retournable",
  NON_RETOURNABLE: "Non retournable",
  RETOUR_IMPOSSIBLE: "Retour impossible",
  CONSIGNE: "Consigne",
  DELAI_DEPASSE: "Délai dépassé",
};
const RETURN_TYPE_TONE: Record<string, string> = {
  RETOURNABLE: "green",
  NON_RETOURNABLE: "red",
  RETOUR_IMPOSSIBLE: "red",
  CONSIGNE: "amber",
  DELAI_DEPASSE: "red",
};

export default function RetoursPage() {
  const { profile } = useAuth();
  const [rows, setRows] = useState<ReturnRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  /* ---- Table filters & row actions ---- */
  const [tableSearch, setTableSearch] = useState("");
  const [treatFilter, setTreatFilter] = useState("TOUS");
  const [actingId, setActingId] = useState<string | null>(null);

  /* ---- Walk-in refund modal ---- */
  const [modalOpen, setModalOpen] = useState(false);
  const [refundOrders, setRefundOrders] = useState<RefundableOrder[]>([]);
  const [refundLoading, setRefundLoading] = useState(false);
  const [search, setSearch] = useState("");
  /** ?order=<ref> (from a garage / client account): open the form on that order (2026-10-19). */
  const wantedOrder = useRef<string | null>(null);
  const [wantedTick, setWantedTick] = useState(0);
  const onWantedOrder = useCallback((v: string) => {
    wantedOrder.current = v;
    setWantedTick((n) => n + 1);
  }, []);
  const [selectedOrderId, setSelectedOrderId] = useState<string | null>(null);
  const [selectedLineIds, setSelectedLineIds] = useState<Set<string>>(new Set());
  const [reason, setReason] = useState("");
  // null = not chosen yet: the default follows the picked order (see defaultCompensation).
  const [compensationChoice, setCompensation] = useState<Compensation | null>(null);
  /** Garage client and amount still to pay, per picked order. */
  const [orderAccounts, setOrderAccounts] = useState<Map<string, { garage: boolean; due: number }>>(new Map());
  const [proClientIds, setProClientIds] = useState<Set<string>>(new Set());

  // Après-vente : motif codé, état de la pièce, fenêtre fournisseur, bascule en dossier.
  const router = useRouter();
  type Qualification = Awaited<ReturnType<typeof loadReturnQualifications>> extends Map<string, infer V> ? V : never;
  const [quals, setQuals] = useState<Map<string, Qualification>>(new Map());
  const [savAvailable, setSavAvailable] = useState(false);
  const [motifCode, setMotifCode] = useState<string>("");
  const [etat, setEtat] = useState<string>("NEUVE_EMBALLEE");
  const [qualifyRow, setQualifyRow] = useState<ReturnRow | null>(null);
  const [qualifyBusy, setQualifyBusy] = useState(false);
  const [casePreset, setCasePreset] = useState<OpenCasePreset | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  /* ---- Settle a client return: refund, avoir, or deduction from what the client owes ---- */
  const [settle, setSettle] = useState<{ row: ReturnRow; mode: SettleMode } | null>(null);
  const [settleAmount, setSettleAmount] = useState("");
  const [settleReason, setSettleReason] = useState("");
  const [settleRefundMode, setSettleRefundMode] = useState<PaymentMode>("ESPECES");
  const [settleBusy, setSettleBusy] = useState(false);
  const [settleError, setSettleError] = useState<string | null>(null);


  const load = useCallback(async () => {
    if (!profile?.organization_id) return;
    setLoading(true);
    setError(null);
    try {
      const sb = createClient();
      setRows(await loadReturns(sb, profile.organization_id));
      void loadTourSchedule(sb).then(setSchedule).catch(() => {});
      void loadProClientIds(sb, profile.organization_id).then(setProClientIds);
      void Promise.all([loadReturnQualifications(sb, profile.organization_id), loadSavSettingsSafe(sb)])
        .then(([q, s]) => {
          setQuals(q);
          setSavAvailable(s.available);
        })
        .catch(() => {});
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [profile?.organization_id]);

  useEffect(() => {
    void load();
  }, [load]);


  const act = useCallback(
    async (row: ReturnRow, to: ReturnTreatment) => {
      if (!profile?.organization_id) return;
      setActingId(row.id);
      setError(null);
      try {
        const sb = createClient();
        await updateReturnTreatment(sb, profile.organization_id, row.id, to);
        setRows((prev) =>
          prev.map((r) => (r.id === row.id ? { ...r, treatment: to } : r)),
        );
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setActingId(null);
      }
    },
    [profile?.organization_id],
  );

  /* ---- Retours garage : valider (→ livreur) / refuser, puis réceptionner ---- */
  const [flowBusy, setFlowBusy] = useState<string | null>(null);
  const validateRequest = useCallback(
    async (row: ReturnRow, accept: boolean) => {
      setFlowBusy(row.id);
      setError(null);
      try {
        const sb = createClient();
        let tourId: string | null = null;
        if (accept) {
          const next = nextTourFromNow(new Date(), schedule);
          tourId = await ensureSupplierTour(sb, { date: next.date, name: next.name, slot: next.slot });
        }
        await validateGarageReturn(sb, row.id, accept, tourId);
        setNotice(accept ? `${row.ref} validé : à récupérer chez ${row.client}, confié au livreur.` : `${row.ref} refusé.`);
        await load();
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setFlowBusy(null);
      }
    },
    [load],
  );
  // « Réceptionner » opens a dialog: the part goes back in stock and the counter says
  // what happens to the money (déduire de l'encours, avoir, remplacement).
  const [receiveRow, setReceiveRow] = useState<ReturnRow | null>(null);

  /* ---- Confier un retour au livreur : un trajet sur une tournée ---- */
  const [legModal, setLegModal] = useState<ReturnRow | null>(null);
  const [legLeg, setLegLeg] = useState<ReturnLeg | null>(null);
  const [legTour, setLegTour] = useState("");
  const [legSlip, setLegSlip] = useState("");
  const [legNote, setLegNote] = useState("");
  const [legBusy, setLegBusy] = useState(false);
  const [legError, setLegError] = useState<string | null>(null);
  const [schedule, setSchedule] = useState<TourSchedule>(DEFAULT_TOUR_SCHEDULE);
  const tourChoices = useMemo(() => tourChoicesFrom(new Date(), schedule), [schedule]);

  const openLeg = (row: ReturnRow) => {
    setLegModal(row);
    setLegLeg(row.leg ?? (row.isGarage && row.clientId ? "GARAGE_TO_STORE" : row.hasSupplier ? "STORE_TO_SUPPLIER" : null));
    const current = row.legTourDate && row.legTourName ? `${row.legTourDate}|${row.legTourName}` : "";
    setLegTour(tourChoices.some((c) => c.key === current) ? current : (tourChoices[0]?.key ?? ""));
    setLegSlip(row.legSlip ?? "");
    setLegNote(row.legNote ?? "");
    setLegError(null);
  };

  const submitLeg = async (remove = false) => {
    if (!legModal) return;
    setLegBusy(true);
    setLegError(null);
    try {
      const sb = createClient();
      if (remove) {
        await assignReturnLeg(sb, { returnId: legModal.id, leg: null, tourId: null });
        setNotice(`${legModal.ref} retiré de la tournée du livreur.`);
      } else {
        const choice = tourChoices.find((c) => c.key === legTour);
        if (!legLeg || !choice) throw new Error("Choisissez le trajet et la tournée.");
        const tourId = await ensureSupplierTour(sb, { date: choice.date, name: choice.name, slot: choice.slot });
        await assignReturnLeg(sb, { returnId: legModal.id, leg: legLeg, tourId, slip: legSlip, note: legNote });
        setNotice(`${legModal.ref} confié au livreur : ${choice.label}.`);
      }
      setLegModal(null);
      await load();
    } catch (e) {
      setLegError(e instanceof Error ? e.message : String(e));
    } finally {
      setLegBusy(false);
    }
  };

  /** Conditions de retour of an existing return: origin and sale date from its line, motif from its qualification. */
  const conditionsOf = useCallback(
    (row: ReturnRow) => {
      const q = quals.get(row.id);
      return returnConditions({
        saleDate: q?.saleDate ?? row.saleDate ?? row.createdAt.slice(0, 10),
        origin: row.fromStock === false ? "COMMANDE" : "STOCK",
        designation: row.designation || row.reference,
        motifCode: q?.motifCode ?? null,
      });
    },
    [quals],
  );
  const openSettle = useCallback(
    (row: ReturnRow, mode: SettleMode) => {
      const cond = conditionsOf(row);
      // A counter return already carries its net amount; a garage request (montant = quantity × price) and a bare line value are gross.
      const gross = grossOf(row);
      const base = gross > 0 ? (cond.waived ? gross : netRefund(gross, cond.feePct)) : row.amount;
      setSettle({ row, mode });
      setSettleAmount(base > 0 ? String(base) : "");
      setSettleReason("");
      setSettleError(null);
    },
    [conditionsOf],
  );
  const settleCond = useMemo(() => (settle ? conditionsOf(settle.row) : null), [settle, conditionsOf]);
  const settleGross = settle ? grossOf(settle.row) : 0;

  const submitSettle = useCallback(async () => {
    if (!settle) return;
    const amount = Number(String(settleAmount).replace(",", "."));
    if (!Number.isFinite(amount) || amount <= 0) {
      setSettleError(settle.mode === "DEDUCTION" ? "Indiquez le montant à déduire." : "Indiquez le montant remboursé au client.");
      return;
    }
    if (settleCond && !settleCond.allowed && !settleReason.trim()) {
      setSettleError("Reprise hors conditions : indiquez pourquoi le magasin fait une exception.");
      return;
    }
    setSettleBusy(true);
    setSettleError(null);
    try {
      const sb = createClient();
      const avoirNum = await settleClientReturn(sb, settle.row.id, {
        mode: settle.mode,
        refundMode: settleRefundMode,
        amount,
        reason: settleReason,
      });
      setNotice(
        settle.mode === "DEDUCTION"
          ? deductionMessage(await loadDeduction(sb, avoirNum))
          : settle.mode === "AVOIR"
            ? `Avoir ${avoirNum ?? ""} de ${fmtMoney(amount)} émis pour ${settle.row.client} (valable 1 an).`
            : `${fmtMoney(amount)} remboursés à ${settle.row.client}.`,
      );
      setSettle(null);
      await load();
    } catch (e) {
      setSettleError(e instanceof Error ? e.message : String(e));
    } finally {
      setSettleBusy(false);
    }
  }, [settle, settleAmount, settleReason, settleRefundMode, load, settleCond]);

  const visibleRows = useMemo(() => {
    const q = tableSearch.trim().toLowerCase();
    return rows.filter((row) => {
      if (treatFilter === "A_VALIDER") {
        if (!(isGarageFlow(row) && row.treatment === "A_TRAITER")) return false;
      } else if (treatFilter !== "TOUS" && row.treatment !== treatFilter) return false;
      if (!q) return true;
      return [row.ref, row.supplier, row.client, row.reference, row.reason]
        .some((v) => v.toLowerCase().includes(q));
    });
  }, [rows, tableSearch, treatFilter]);

  const chipCounts = useMemo(() => {
    const counts = new Map<string, number>([["TOUS", rows.length]]);
    for (const row of rows) {
      counts.set(row.treatment, (counts.get(row.treatment) ?? 0) + 1);
    }
    counts.set("A_VALIDER", rows.filter((r) => isGarageFlow(r) && r.treatment === "A_TRAITER").length);
    return counts;
  }, [rows]);

  const openModal = useCallback(async () => {
    setModalOpen(true);
    setSearch("");
    setSelectedOrderId(null);
    setSelectedLineIds(new Set());
    setReason("");
    setCompensation(null);
    // Balances change with every return: read them again for this form.
    setOrderAccounts(new Map());
    setModalError(null);
    setNotice(null);
    if (!profile?.organization_id) return;
    setRefundLoading(true);
    try {
      const sb = createClient();
      setRefundOrders(await loadRefundableOrders(sb, profile.organization_id));
    } catch (e) {
      setModalError(e instanceof Error ? e.message : String(e));
    } finally {
      setRefundLoading(false);
    }
  }, [profile?.organization_id]);

  useEffect(() => {
    if (!wantedTick || !wantedOrder.current || !profile?.organization_id) return;
    const ref = wantedOrder.current;
    wantedOrder.current = null;
    void openModal().then(() => setSearch(ref));
  }, [wantedTick, profile?.organization_id, openModal]);

  const selectedOrder = useMemo(
    () => refundOrders.find((o) => o.id === selectedOrderId) ?? null,
    [refundOrders, selectedOrderId],
  );
  const selectedAccount = selectedOrder ? (orderAccounts.get(selectedOrder.id) ?? null) : null;

  /** « Déduire de l'encours » by default for a garage / client PRO, or an order the client has not fully paid. */
  const defaultCompensation = useMemo<Compensation>(() => {
    if (!selectedOrder?.clientId) return "REMBOURSEMENT";
    const onAccount = proClientIds.has(selectedOrder.clientId) || selectedAccount?.garage === true;
    return onAccount || (selectedAccount?.due ?? 0) > 0.005 ? "DEDUCTION" : "REMBOURSEMENT";
  }, [selectedOrder, selectedAccount, proClientIds]);
  const compensation: Compensation = compensationChoice ?? defaultCompensation;

  const filteredOrders = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return refundOrders;
    return refundOrders.filter(
      (o) =>
        o.ref.toLowerCase().includes(q) || o.client.toLowerCase().includes(q),
    );
  }, [refundOrders, search]);

  /** Conditions de retour of each line of the picked order, for the motif chosen so far. */
  const lineConditions = useMemo(() => {
    const map = new Map<string, ReturnConditions>();
    if (!selectedOrder) return map;
    for (const l of selectedOrder.lines) {
      map.set(
        l.id,
        returnConditions({ saleDate: selectedOrder.date, origin: l.fromStock ? "STOCK" : "COMMANDE", designation: l.designation, motifCode: motifCode || null }),
      );
    }
    return map;
  }, [selectedOrder, motifCode]);
  const selectedLines = useMemo(
    () => (selectedOrder ? selectedOrder.lines.filter((l) => selectedLineIds.has(l.id)) : []),
    [selectedOrder, selectedLineIds],
  );
  const refundTotal = useMemo(
    () => selectedLines.reduce((s, l) => s + netRefund(l.lineTotal, lineConditions.get(l.id)?.feePct ?? 0), 0),
    [selectedLines, lineConditions],
  );
  const refundFees = useMemo(
    () => selectedLines.reduce((s, l) => s + feeAmount(l.lineTotal, lineConditions.get(l.id)?.feePct ?? 0), 0),
    [selectedLines, lineConditions],
  );
  /** Ticked lines the conditions do not provide for: the counter is making an exception. */
  const exceptionLines = useMemo(() => selectedLines.filter((l) => lineConditions.get(l.id)?.allowed === false), [selectedLines, lineConditions]);

  const pickOrder = useCallback((order: RefundableOrder) => {
    setSelectedOrderId(order.id);
    // A new order, a new default compensation (its client may not buy on account).
    setCompensation(null);
    if (order.clientId) {
      void loadOrderAccount(createClient(), order.id).then((account) => {
        if (account) setOrderAccounts((prev) => new Map(prev).set(order.id, account));
      });
    }
    // Pre-select every line the conditions allow today (the counter can still tick the others).
    setSelectedLineIds(
      new Set(
        order.lines
          .filter((l) => !l.retourImpossible && !l.alreadyReturned)
          .filter((l) => returnConditions({ saleDate: order.date, origin: l.fromStock ? "STOCK" : "COMMANDE", designation: l.designation }).allowed)
          .map((l) => l.id),
      ),
    );
  }, []);

  const toggleLine = useCallback((lineId: string) => {
    setSelectedLineIds((prev) => {
      const next = new Set(prev);
      if (next.has(lineId)) next.delete(lineId);
      else next.add(lineId);
      return next;
    });
  }, []);

  const submitRefund = useCallback(async () => {
    if (!profile?.organization_id || !selectedOrder) return;
    const lines = selectedOrder.lines.filter((l) => selectedLineIds.has(l.id));
    if (lines.length === 0) {
      setModalError("Sélectionnez au moins une ligne à rembourser.");
      return;
    }
    if (savAvailable && !motifCode) {
      setModalError("Choisissez le motif du retour : un retour sans motif codé est une donnée perdue.");
      return;
    }
    if (exceptionLines.length > 0 && !reason.trim()) {
      setModalError("Reprise hors conditions : indiquez pourquoi le magasin fait une exception.");
      return;
    }
    setSubmitting(true);
    setModalError(null);
    try {
      const sb = createClient();
      const { avoirNum, feesApplied, deduction } = await createWalkInReturn(sb, profile.organization_id, {
        orderId: selectedOrder.id,
        clientId: selectedOrder.clientId,
        reason: [motifCode ? motifLabel(motifCode) : "", reason.trim()].filter(Boolean).join(" — "),
        lines,
        compensation,
        feePcts: compensation === "REMPLACEMENT" ? {} : Object.fromEntries(lines.map((l) => [l.id, lineConditions.get(l.id)?.feePct ?? 0])),
      });
      if (savAvailable && motifCode) {
        await qualifyReturns(sb, { lineIds: lines.map((l) => l.id), motifCode, etat }).catch(() => {});
      }
      setNotice(
        [
          compensation === "DEDUCTION"
            ? deductionMessage(deduction)
            : avoirNum
              ? `Avoir ${avoirNum} créé — valable 1 an, utilisable sur une prochaine commande.`
              : null,
          compensation === "REMPLACEMENT" ? `Remplacement enregistré pour ${lines.length} pièce${lines.length > 1 ? "s" : ""}.` : null,
          compensation !== "REMPLACEMENT" && refundFees > 0 && !feesApplied ? `Frais de retour non retenus (${fmtMoney(refundFees)}) : la base attend la migration 20260930020000.` : null,
        ]
          .filter(Boolean)
          .join(" ") || null,
      );
      setModalOpen(false);
      await load();
    } catch (e) {
      setModalError(e instanceof Error ? e.message : String(e));
    } finally {
      setSubmitting(false);
    }
  }, [profile?.organization_id, selectedOrder, selectedLineIds, reason, compensation, load, savAvailable, motifCode, etat, lineConditions, exceptionLines, refundFees]);

  /** Code after the fact a return that came in without a reason (garage request, older rows). */
  const submitQualify = useCallback(async () => {
    if (!qualifyRow || !motifCode) return;
    setQualifyBusy(true);
    try {
      await qualifyReturns(createClient(), { returnIds: [qualifyRow.id], motifCode, etat });
      setQualifyRow(null);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setQualifyBusy(false);
    }
  }, [qualifyRow, motifCode, etat, load]);

  const openCaseFromReturn = useCallback(
    (row: ReturnRow, type: "GARANTIE" | "LITIGE") => {
      const q = quals.get(row.id);
      setCasePreset({
        type,
        returnId: row.id,
        orderLineId: q?.orderLineId ?? null,
        orderId: row.orderId,
        clientId: row.clientId,
        designation: row.reference,
        description: row.reason === "-" ? "" : row.reason,
        clientName: row.client,
        orderRef: row.ref,
        partLocation: "MAGASIN",
      });
    },
    [quals],
  );

  const stats = useMemo(() => {
    const byStatus = (status: string) => rows.filter((row) => row.treatment === status).length;
    const sum = (status: string) => rows.filter((r) => r.treatment === status).reduce((s, r) => s + r.amount, 0);
    const open = rows.filter((r) => !["REMBOURSE", "AVOIR", "REFUSE"].includes(r.treatment)).length;
    return [
      { label: "À traiter", value: String(open), icon: Clock, color: "#983705", bg: "#FCEDB9" },
      { label: "Demandes garage à valider", value: String(rows.filter((r) => isGarageFlow(r) && r.treatment === "A_TRAITER").length), icon: Truck, color: "#4B2FD8", bg: "#EEEDFF" },
      { label: `Remboursés (${byStatus("REMBOURSE")})`, value: fmtMoney(sum("REMBOURSE")), icon: Banknote, color: "#0E6245", bg: "#D7F7C2" },
      { label: `Avoirs émis (${byStatus("AVOIR")})`, value: fmtMoney(sum("AVOIR")), icon: FileText, color: "#4B2FD8", bg: "#EEEDFF" },
      { label: "Total retours", value: String(rows.length), icon: RotateCcw, color: "#0055BC", bg: "#D6ECFF" },
    ];
  }, [rows]);

  return (
    <>
    {/* The bell links here with ?filter=A_VALIDER, also while the page is already open. */}
    <Suspense fallback={null}>
      <SearchParamEffect name="filter" onValue={setTreatFilter} />
      <SearchParamEffect name="order" onValue={onWantedOrder} />
    </Suspense>
    <div className="rt-layout">
      <div className="rt-main">
        <header className="rt-header">
          <div className="rt-title-wrap">
            <span className="rt-title-icon"><RotateCcw className="h-6 w-6" /></span>
            <div>
              <h1 className="rt-title rl-title--upper">Retours &amp; remboursements</h1>
              <p className="rt-subtitle">Pièces rendues par les clients et garages, suivi des retours fournisseur et des remboursements.</p>
            </div>
          </div>
          <div className="rt-header-actions">
            <button type="button" className="od-btn od-btn--ghost" onClick={() => void load()}>
              <RefreshCw className="h-4 w-4" />
              Actualiser
            </button>
            <button type="button" className="od-btn od-btn--primary" onClick={() => void openModal()}>
              <Plus className="h-4 w-4" />
              Nouveau retour / remboursement
            </button>
          </div>
        </header>

        {error && <p className="stat-change" style={{ color: "var(--clr-danger)" }}>{error}</p>}
        <Toast message={notice} onClose={() => setNotice(null)} duration={8000} />

        <div className="rt-stats">
          {stats.map((stat) => {
            const Icon = stat.icon;
            return (
              <div key={stat.label} className="rt-stat">
                <span className="rt-stat-icon" style={{ background: stat.bg, color: stat.color }}><Icon className="h-5 w-5" /></span>
                <p className="rt-stat-value">{stat.value}</p>
                <p className="rt-stat-label">{stat.label}</p>
              </div>
            );
          })}
        </div>

        <section className="od-card rt-table-card">
          <div className="rt-filterbar">
            <div className="rt-search">
              <Search className="h-4 w-4" />
              <input
                className="od-input"
                placeholder="Rechercher (ref, fournisseur, client, motif)…"
                value={tableSearch}
                onChange={(e) => setTableSearch(e.target.value)}
              />
            </div>
            <div className="rt-chips">
              {FILTER_CHIPS.map((chip) => {
                const count = chipCounts.get(chip.id) ?? 0;
                if (chip.id !== "TOUS" && count === 0) return null;
                return (
                  <button
                    key={chip.id}
                    type="button"
                    className={`rt-chip${treatFilter === chip.id ? " rt-chip--active" : ""}`}
                    onClick={() => setTreatFilter(chip.id)}
                  >
                    {chip.label}
                    <span className="rt-chip-count">{count}</span>
                  </button>
                );
              })}
            </div>
          </div>
          <div className="rt-table-wrap">
            <table className="rt-table">
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Retour</th>
                  <th>Client / Garage</th>
                  <th>Pièce</th>
                  <th>Motif</th>
                  <th>Type</th>
                  <th>Traitement</th>
                  <th className="rl-th-center">Montant</th>
                  <th className="rl-th-center">Actions</th>
                </tr>
              </thead>
              <tbody>
                {visibleRows.map((row) => {
                  const steps = NEXT_STEPS[row.treatment] ?? [];
                  const busy = actingId === row.id;
                  return (
                    <tr key={row.id}>
                      <td className="rt-cell-date">{fmtDate(row.createdAt)}</td>
                      <td className="rt-cell-ref">
                        {row.orderId ? <Link href={`/dashboard/commandes/${row.orderId}`} className="rc-cmd">{row.ref}</Link> : row.ref}
                      </td>
                      <td>
                        {row.clientId && !row.isGarage ? (
                          <Link href={`/dashboard/clients/${row.clientId}`} className="av-client-link">{row.client}</Link>
                        ) : (
                          <span className="rl-client">{row.client}</span>
                        )}
                        {row.isGarage && <span className="rc-type rc-type--garage rc-type--inline">Garage</span>}
                        {row.hasSupplier && <p className="rl-muted">Retour fournisseur · {row.supplier}</p>}
                        {row.leg && (
                          <p className={`rl-muted rt-leg${row.legDone ? " rt-leg--done" : ""}`}>
                            <Truck className="h-3.5 w-3.5" />
                            {row.legDone
                              ? `${row.leg === "GARAGE_TO_STORE" ? "Récupéré par le livreur" : "Déposé par le livreur"}${row.legDoneAt ? ` le ${fmtDate(row.legDoneAt)}` : ""}`
                              : `Livreur · ${row.legTourName ?? "tournée"}${row.legTourDate ? ` du ${fmtDate(row.legTourDate)}` : ""} · ${row.leg === "GARAGE_TO_STORE" ? "à récupérer" : "à déposer"}${row.legSlip ? ` · bon ${row.legSlip}` : ""}`}
                          </p>
                        )}
                      </td>
                      <td className="rt-cell-motif" title={row.reference}>{row.quantity > 1 ? `${row.quantity} × ` : ""}{row.reference}</td>
                      <td className="rt-cell-motif" title={row.reason}>
                        {(() => {
                          const q = quals.get(row.id);
                          const deadline = parseDay(q?.supplierDeadline);
                          const left = deadline ? daysBetween(parisToday(), deadline) : null;
                          const open = ["A_TRAITER", "DEMANDE_ENVOYEE", "A_RECUPERER"].includes(row.treatment) && !row.legDone;
                          return (
                            <>
                              {q?.motifCode ? (
                                <span className="rt-badge rt-badge--violet" title={RETURN_MOTIF_BY_CODE[q.motifCode]?.action}>{motifLabel(q.motifCode)}</span>
                              ) : savAvailable && row.type !== "CONSIGNE" ? (
                                <button
                                  type="button"
                                  className="rc-act rc-act--quiet"
                                  onClick={() => {
                                    setMotifCode("");
                                    setEtat("NEUVE_EMBALLEE");
                                    setQualifyRow(row);
                                  }}
                                >
                                  Coder le motif
                                </button>
                              ) : null}
                              <p className="rl-muted">{row.reason}</p>
                              {row.hasSupplier && open && left != null && (
                                <p className={`sav-promise${left <= 5 ? " sav-promise--late" : ""}`}>
                                  {left < 0 ? `Délai ${row.supplier} dépassé depuis ${-left} j` : `À renvoyer à ${row.supplier} avant le ${fmtDate(q?.supplierDeadline ?? null)} (${left} j)`}
                                </p>
                              )}
                            </>
                          );
                        })()}
                      </td>
                      <td><span className={`rt-badge rt-badge--${RETURN_TYPE_TONE[row.type] ?? "gray"}`}>{RETURN_TYPE_LABEL[row.type] ?? row.type}</span></td>
                      <td><span className={`rt-badge rt-badge--${treatmentTone(row.treatment)}`}>{treatmentLabelFor(row)}</span></td>
                      <td className="rt-decote">{row.amount > 0 ? fmtMoney(row.amount) : <span className="rl-muted">—</span>}</td>
                      <td>
                        {(() => {
                          const settled = ["REMBOURSE", "AVOIR", "REFUSE"].includes(row.treatment) || row.compensation === "REMPLACEMENT";
                          const garageFlow = isGarageFlow(row);
                          const awaitingValidation = garageFlow && row.treatment === "A_TRAITER";
                          const toReceive = garageFlow && row.treatment === "A_RECUPERER";
                          // A garage request is settled only once the part is back (retourné).
                          const money = !row.hasSupplier && !settled && !(garageFlow && row.requestedByGarage && row.treatment !== "ACCEPTE");
                          const pipeline = row.hasSupplier && steps.length > 0;
                          const livreur = canHandToLivreur(row) && !awaitingValidation;
                          const qual = quals.get(row.id);
                          const canCase = savAvailable && row.type !== "CONSIGNE";
                          const suggested = RETURN_MOTIF_BY_CODE[qual?.motifCode ?? ""]?.bascule ?? null;
                          if (!money && !pipeline && !livreur && !canCase && !awaitingValidation && !toReceive) return <span className="rt-dash">—</span>;
                          return (
                            <div className="rt-acts">
                              {awaitingValidation && (
                                <>
                                  <button type="button" className="rc-act rc-act--recu" disabled={flowBusy === row.id} onClick={() => void validateRequest(row, true)} title="Valider : la pièce passe « à récupérer » et le livreur la voit sur sa prochaine tournée">
                                    {flowBusy === row.id ? <Loader2 className="h-3.5 w-3.5 nc-spin" /> : <Check className="h-3.5 w-3.5" />} Valider
                                  </button>
                                  <button type="button" className="rc-act rc-act--nonrecu" disabled={flowBusy === row.id} onClick={() => void validateRequest(row, false)}>
                                    <X className="h-3.5 w-3.5" /> Refuser
                                  </button>
                                </>
                              )}
                              {toReceive && (
                                <button
                                  type="button"
                                  className={`rc-act ${row.legDone ? "rc-act--recu" : "rc-act--quiet"}`}
                                  disabled={flowBusy === row.id}
                                  onClick={() => setReceiveRow(row)}
                                  title={row.legDone ? "La pièce est revenue avec le livreur : la remettre en stock" : "Le livreur n\u2019a pas encore marqué la pièce récupérée"}
                                >
                                  {flowBusy === row.id ? <Loader2 className="h-3.5 w-3.5 nc-spin" /> : <Check className="h-3.5 w-3.5" />} Réceptionner
                                </button>
                              )}
                              {money && (
                                <>
                                  {/* A garage / client PRO buys on account: the value comes off what it owes (Rembourser stays in the dialog). */}
                                  {row.clientId && (row.isGarage || proClientIds.has(row.clientId)) ? (
                                    <button type="button" className="rc-act rc-act--recu" onClick={() => openSettle(row, "DEDUCTION")} title="Déduire de l'encours : le montant est retiré de ce que le client doit">
                                      <Wallet className="h-3.5 w-3.5" /> Déduire
                                    </button>
                                  ) : (
                                    <button type="button" className="rc-act rc-act--recu" onClick={() => openSettle(row, "REMBOURSEMENT")}>
                                      <Banknote className="h-3.5 w-3.5" /> Rembourser
                                    </button>
                                  )}
                                  <button type="button" className="rc-act rc-act--retour" onClick={() => openSettle(row, "AVOIR")}>
                                    <FileText className="h-3.5 w-3.5" /> Avoir
                                  </button>
                                </>
                              )}
                              {pipeline && busy && <Loader2 className="h-4 w-4 nc-spin" />}
                              {pipeline &&
                                !busy &&
                                steps.map((step) => (
                                  <button
                                    key={step.to}
                                    type="button"
                                    className={`rt-act rt-act--${step.cls}`}
                                    disabled={actingId !== null}
                                    onClick={() => void act(row, step.to)}
                                  >
                                    {step.label}
                                  </button>
                                ))}
                              {livreur && (
                                <button
                                  type="button"
                                  className={`rc-act ${row.leg ? "rc-act--quiet" : "rc-act--retour"}`}
                                  title={row.leg ? "Modifier le trajet confié au livreur" : "Confier ce retour au livreur"}
                                  onClick={() => openLeg(row)}
                                >
                                  <Truck className="h-3.5 w-3.5" /> {row.leg ? "Livreur ✓" : "Livreur"}
                                </button>
                              )}
                              {canCase &&
                                (qual?.savCaseId ? (
                                  <Link href={`/dashboard/sav/${qual.savCaseId}`} className="rc-act rc-act--quiet">
                                    <ShieldCheck className="h-3.5 w-3.5" /> Dossier
                                  </Link>
                                ) : (
                                  <button
                                    type="button"
                                    className={`rc-act ${suggested ? "rc-act--retour" : "rc-act--quiet"}`}
                                    title={suggested === "LITIGE" ? "Basculer en litige fournisseur (sans ressaisie)" : "Basculer en dossier garantie (sans ressaisie)"}
                                    aria-label={suggested === "LITIGE" ? "Basculer en litige" : "Basculer en garantie"}
                                    onClick={() => openCaseFromReturn(row, suggested ?? "GARANTIE")}
                                  >
                                    <ShieldCheck className="h-3.5 w-3.5" /> {suggested === "LITIGE" ? "Litige" : "Garantie"}
                                  </button>
                                ))}
                            </div>
                          );
                        })()}
                      </td>
                    </tr>
                  );
                })}
                {!loading && visibleRows.length === 0 && (
                  <tr>
                    <td colSpan={9} className="rc-empty-cell">
                      {rows.length === 0 ? "Aucun retour." : "Aucun retour ne correspond au filtre."}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          <div className="av-foot">
            <span className="av-foot-count">{visibleRows.length} résultat(s)</span>
          </div>
        </section>

      </div>
    </div>

      {legModal && (
        <div className="ga-modal-overlay" onClick={() => !legBusy && setLegModal(null)}>
          <div className="ga-modal" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
            <div className="ga-modal-head">
              <span className="ga-modal-title"><Truck className="h-4 w-4" /> Confier au livreur — {legModal.ref}</span>
              <button type="button" className="ga-modal-close" onClick={() => setLegModal(null)} aria-label="Fermer" disabled={legBusy}>
                <X className="h-4 w-4" />
              </button>
            </div>
            <form
              className="ga-modal-form"
              onSubmit={(e) => {
                e.preventDefault();
                void submitLeg();
              }}
            >
              {legError && <div className="nc-error">{legError}</div>}
              <p className="st-cmd-hint">
                {legModal.reference} · {legModal.client}
                {legModal.hasSupplier ? ` · retour fournisseur ${legModal.supplier}` : ""}
              </p>
              <div className="od-field">
                <span className="od-label">Trajet</span>
                <div className="lp-reasons" role="radiogroup">
                  {legModal.isGarage && legModal.clientId && (
                    <button
                      type="button"
                      role="radio"
                      aria-checked={legLeg === "GARAGE_TO_STORE"}
                      className={`nc-chip${legLeg === "GARAGE_TO_STORE" ? " nc-chip--on" : ""}`}
                      onClick={() => setLegLeg("GARAGE_TO_STORE")}
                    >
                      Récupérer chez {legModal.client}
                    </button>
                  )}
                  {legModal.hasSupplier && (
                    <button
                      type="button"
                      role="radio"
                      aria-checked={legLeg === "STORE_TO_SUPPLIER"}
                      className={`nc-chip${legLeg === "STORE_TO_SUPPLIER" ? " nc-chip--on" : ""}`}
                      onClick={() => setLegLeg("STORE_TO_SUPPLIER")}
                    >
                      Déposer chez {legModal.supplier}
                    </button>
                  )}
                </div>
              </div>
              <div className="od-field">
                <span className="od-label">Tournée</span>
                <select className="od-input" value={legTour} onChange={(e) => setLegTour(e.target.value)}>
                  {tourChoices.map((c) => (
                    <option key={c.key} value={c.key}>
                      {c.label}
                    </option>
                  ))}
                </select>
              </div>
              {legLeg === "STORE_TO_SUPPLIER" && (
                <div className="od-field">
                  <span className="od-label">N° de bon de retour</span>
                  <input className="od-input" value={legSlip} onChange={(e) => setLegSlip(e.target.value)} placeholder="BR-1842" />
                </div>
              )}
              <div className="od-field">
                <span className="od-label">Consigne pour le livreur</span>
                <input className="od-input" value={legNote} onChange={(e) => setLegNote(e.target.value)} placeholder="Demander le bon au chef d'atelier…" />
              </div>
              <div className="ga-modal-actions">
                {legModal.leg && (
                  <button type="button" className="od-btn od-btn--ghost" onClick={() => void submitLeg(true)} disabled={legBusy}>
                    Retirer du livreur
                  </button>
                )}
                <button type="button" className="od-btn od-btn--ghost" onClick={() => setLegModal(null)} disabled={legBusy}>
                  Annuler
                </button>
                <button type="submit" className="od-btn od-btn--primary" disabled={legBusy || !legLeg || !legTour}>
                  {legBusy ? <Loader2 className="h-4 w-4 nc-spin" /> : <Truck className="h-4 w-4" />} Confier
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

    {settle && (
      <div className="ga-modal-overlay" onClick={() => !settleBusy && setSettle(null)}>
        <div className="ga-modal" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
          <div className="ga-modal-head">
            <span className="ga-modal-title">
              {settle.mode === "AVOIR" ? <FileText className="h-4 w-4" /> : settle.mode === "DEDUCTION" ? <Wallet className="h-4 w-4" /> : <Banknote className="h-4 w-4" />}
              {settle.mode === "AVOIR" ? "Émettre un avoir" : settle.mode === "DEDUCTION" ? "Déduire de l'encours" : "Rembourser le client"}
            </span>
            <button type="button" className="ga-modal-close" onClick={() => setSettle(null)} aria-label="Fermer" disabled={settleBusy}>
              <X className="h-4 w-4" />
            </button>
          </div>
          <div className="ga-modal-form">
            {settleError && <div className="nc-error">{settleError}</div>}
            <div className="rt-picked">
              <div>
                <p className="rt-order-ref">{settle.row.ref} · {settle.row.client}</p>
                <p className="rt-order-client">{settle.row.reference} — {settle.row.reason}</p>
              </div>
            </div>
            {settleCond && (
              <div className={`rt-cond rt-cond--${settleCond.allowed ? (settleCond.feePct > 0 && !settleCond.waived ? "fee" : "ok") : "no"}`}>
                {settleCond.allowed ? <Check /> : <Ban />}
                <span>
                  <strong>Conditions de retour.</strong> {settleCond.reason}
                  {settleGross > 0 && settleCond.feePct > 0 && !settleCond.waived && (
                    <span className="rt-cond-sum">
                      <span>Valeur {fmtMoney(settleGross)}</span>
                      <span>Frais {fmtMoney(feeAmount(settleGross, settleCond.feePct))}</span>
                      <span>Rendu {fmtMoney(netRefund(settleGross, settleCond.feePct))}</span>
                    </span>
                  )}
                  {!settleCond.allowed && " Reprise exceptionnelle possible : indiquez le motif ci-dessous."}
                </span>
              </div>
            )}
            <div className="od-field">
              <span className="od-label">Compensation</span>
              <div className="nc-pay-quick" role="radiogroup" aria-label="Compensation du retour">
                {SETTLE_MODES.filter((m) => m.id !== "DEDUCTION" || settle.row.clientId).map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    role="radio"
                    aria-checked={settle.mode === m.id}
                    className={`nc-chip${settle.mode === m.id ? " nc-chip--on" : ""}${m.id === "DEDUCTION" ? " nc-chip--account" : ""}`}
                    onClick={() => setSettle((s) => (s ? { ...s, mode: m.id } : s))}
                    disabled={settleBusy}
                  >
                    {m.label}
                  </button>
                ))}
              </div>
            </div>
            <div className="ga-modal-row">
              <div className="od-field">
                <span className="od-label">{settle.mode === "AVOIR" ? "Montant de l'avoir" : settle.mode === "DEDUCTION" ? "Montant déduit" : "Montant remboursé"} <span className="od-req">*</span></span>
                <div className="nc-pay-input">
                  <input className="od-input nc-pay-amount" type="number" min={0} step="0.01" value={settleAmount} onChange={(e) => setSettleAmount(e.target.value)} autoFocus />
                  <span className="nc-pay-unit">€</span>
                </div>
                {settle.row.lineValue > 0 && (
                  <span className="st-cmd-hint">Valeur de la pièce sur la commande : {fmtMoney(settle.row.lineValue)}.</span>
                )}
              </div>
              <div className="od-field">
                <span className="od-label">Motif</span>
                <input className="od-input" value={settleReason} onChange={(e) => setSettleReason(e.target.value)} placeholder={settle.row.reason} />
              </div>
            </div>
            {settle.mode === "REMBOURSEMENT" && (
              <div className="od-field">
                <span className="od-label">Mode de remboursement</span>
                <div className="nc-pay-quick" role="radiogroup" aria-label="Mode de remboursement">
                  {PAYMENT_MODES.map((m) => (
                    <button
                      key={m}
                      type="button"
                      role="radio"
                      aria-checked={settleRefundMode === m}
                      className={`nc-chip${settleRefundMode === m ? " nc-chip--on" : ""}`}
                      onClick={() => setSettleRefundMode(m)}
                    >
                      {PAYMENT_MODE_LABEL[m]}
                    </button>
                  ))}
                </div>
              </div>
            )}
            <div className="od-note">
              <Wallet className="h-4 w-4" />
              <p>
                {settle.mode === "AVOIR"
                  ? "Un avoir valable 1 an est créé pour ce client ; il pourra le déduire sur une prochaine commande."
                  : settle.mode === "DEDUCTION"
                    ? "Le montant est retiré de ce que le client doit : cette commande d'abord, puis ses autres commandes à régler. S'il ne doit plus rien, le reste devient un avoir. Rien ne sort de la caisse."
                    : "Le client est remboursé : le retour passe en « Remboursé » et la sortie d'argent est inscrite au journal de caisse."}
              </p>
            </div>
            <div className="ga-modal-actions">
              <button type="button" className="od-btn od-btn--ghost" onClick={() => setSettle(null)} disabled={settleBusy}>Annuler</button>
              <button type="button" className="od-btn od-btn--primary" onClick={() => void submitSettle()} disabled={settleBusy}>
                {settleBusy ? <Loader2 className="h-4 w-4 nc-spin" /> : <Check className="h-4 w-4" />}
                {settle.mode === "AVOIR" ? "Émettre l'avoir" : settle.mode === "DEDUCTION" ? "Déduire de l'encours" : "Valider le remboursement"}
              </button>
            </div>
          </div>
        </div>
      </div>
    )}

    {modalOpen && (
      <div className="ga-modal-overlay" onClick={() => !submitting && setModalOpen(false)}>
        <div
          className="ga-modal ga-modal--wide"
          role="dialog"
          aria-modal="true"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="ga-modal-head">
            <span className="ga-modal-title">
              <RotateCcw className="h-4 w-4" style={{ verticalAlign: "-2px", marginRight: 6 }} />
              Retour / remboursement comptoir
            </span>
            <button
              type="button"
              className="ga-modal-close"
              onClick={() => setModalOpen(false)}
              aria-label="Fermer"
              disabled={submitting}
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="ga-modal-form">
            {modalError && <div className="nc-error">{modalError}</div>}

            {!selectedOrder ? (
              <>
                <div className="od-field">
                  <span className="od-label">Rechercher une commande</span>
                  <div className="rt-search">
                    <Search className="h-4 w-4" />
                    <input
                      className="od-input"
                      placeholder="Référence ou client…"
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                      autoFocus
                    />
                  </div>
                </div>
                {refundLoading ? (
                  <p className="text-muted">Chargement des commandes…</p>
                ) : (
                  <div className="rt-order-list">
                    {filteredOrders.map((o) => (
                      <button
                        key={o.id}
                        type="button"
                        className="rt-order-item"
                        onClick={() => pickOrder(o)}
                      >
                        <span className="rt-order-ref">{o.ref}</span>
                        <span className="rt-order-client">{o.client}</span>
                        <span className="rt-order-meta">
                          {fmtDate(o.date)} · {fmtMoney(o.total)}
                        </span>
                      </button>
                    ))}
                    {filteredOrders.length === 0 && (
                      <p className="text-muted">Aucune commande trouvée.</p>
                    )}
                  </div>
                )}
              </>
            ) : (
              <>
                <div className="rt-picked">
                  <div>
                    <p className="rt-order-ref">{selectedOrder.ref}</p>
                    <p className="rt-order-client">{selectedOrder.client}</p>
                  </div>
                  <button
                    type="button"
                    className="od-btn od-btn--ghost"
                    onClick={() => setSelectedOrderId(null)}
                  >
                    Changer
                  </button>
                </div>

                <div className="rt-line-list">
                  {selectedOrder.lines.map((l) => {
                    const blocked = l.retourImpossible || l.alreadyReturned;
                    return (
                      <label
                        key={l.id}
                        className={`rt-line-item${blocked ? " rt-line-item--blocked" : ""}${!blocked && selectedLineIds.has(l.id) && lineConditions.get(l.id)?.allowed === false ? " rt-line-item--exception" : ""}`}
                      >
                        <input
                          type="checkbox"
                          disabled={blocked}
                          checked={selectedLineIds.has(l.id)}
                          onChange={() => toggleLine(l.id)}
                        />
                        <span className="rt-line-desc">
                          <strong>{l.designation || l.reference}</strong>
                          <em>
                            {l.reference} · {l.quantity}× {fmtMoney(l.unitPrice)}
                          </em>
                          {!blocked && (() => {
                            const c = lineConditions.get(l.id);
                            if (!c) return null;
                            return <span className={`rt-line-cond rt-line-cond--${c.allowed ? (c.feePct > 0 ? "fee" : "ok") : "no"}`}>{c.reason}</span>;
                          })()}
                        </span>
                        {l.retourImpossible ? (
                          <span className="rt-badge rt-badge--red">
                            <Ban className="h-3.5 w-3.5" /> Retour impossible
                          </span>
                        ) : l.alreadyReturned ? (
                          <span className="rt-badge rt-badge--blue">Déjà remboursé</span>
                        ) : (
                          <span className="rt-line-amount">
                            {(() => {
                              const pct = lineConditions.get(l.id)?.feePct ?? 0;
                              if (pct <= 0) return fmtMoney(l.lineTotal);
                              return (
                                <>
                                  {fmtMoney(netRefund(l.lineTotal, pct))}
                                  <span className="rt-line-net">{fmtMoney(l.lineTotal)} − {pct} %</span>
                                </>
                              );
                            })()}
                          </span>
                        )}
                      </label>
                    );
                  })}
                </div>

                {exceptionLines.length > 0 ? (
                  <div className="rt-cond rt-cond--no">
                    <Ban />
                    <span>
                      <strong>Reprise hors conditions</strong> pour {exceptionLines.length} pièce{exceptionLines.length > 1 ? "s" : ""} : les conditions de retour ne la prévoient pas. Indiquez la raison de l&apos;exception ; les frais maximaux s&apos;appliquent.
                    </span>
                  </div>
                ) : (
                  <ul className="rt-cond-list">
                    {RETURN_CONDITIONS_LINES.map((t) => (
                      <li key={t}>{t}</li>
                    ))}
                  </ul>
                )}

                {savAvailable && (
                  <div className="od-field">
                    <span className="od-label">
                      Motif du retour <span className="od-req">*</span>
                    </span>
                    <select className="od-input" value={motifCode} onChange={(e) => setMotifCode(e.target.value)} aria-label="Motif du retour">
                      <option value="">— Choisir le motif —</option>
                      {RETURN_MOTIFS.map((m) => (
                        <option key={m.code} value={m.code}>
                          {m.label}
                        </option>
                      ))}
                    </select>
                    {RETURN_MOTIF_BY_CODE[motifCode] && (
                      <dl className="sav-rule">
                        <div><dt>Reprise</dt><dd>{RETURN_MOTIF_BY_CODE[motifCode].reprise}</dd></div>
                        <div><dt>Frais</dt><dd>{RETURN_MOTIF_BY_CODE[motifCode].frais}</dd></div>
                        <div><dt>À faire</dt><dd>{RETURN_MOTIF_BY_CODE[motifCode].action}</dd></div>
                      </dl>
                    )}
                  </div>
                )}
                {savAvailable && (
                  <div className="od-field">
                    <span className="od-label">État de la pièce</span>
                    <select className="od-input" value={etat} onChange={(e) => setEtat(e.target.value)}>
                      {PART_CONDITIONS.map((c) => (
                        <option key={c.code} value={c.code}>{c.label}</option>
                      ))}
                    </select>
                    {PART_CONDITIONS.find((c) => c.code === etat)?.hint && (
                      <p className="sav-hint sav-hint--warn">{PART_CONDITIONS.find((c) => c.code === etat)?.hint}</p>
                    )}
                  </div>
                )}
                <div className="od-field">
                  <span className="od-label">{savAvailable ? "Précision (facultatif)" : "Motif du remboursement"}</span>
                  <input
                    className="od-input"
                    placeholder="Pièce non utilisée, erreur de référence…"
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                  />
                </div>

                <div className="od-field">
                  <span className="od-label">Compensation</span>
                  <div className="od-toggle-group">
                    <button
                      type="button"
                      className={`od-toggle${compensation === "REMBOURSEMENT" ? " od-toggle--on" : ""}`}
                      onClick={() => setCompensation("REMBOURSEMENT")}
                    >
                      <Banknote className="h-5 w-5" />
                      <span>
                        <strong>Remboursement</strong>
                        <em>Le client est remboursé immédiatement</em>
                      </span>
                    </button>
                    <button
                      type="button"
                      className={`od-toggle${compensation === "AVOIR" ? " od-toggle--on" : ""}`}
                      onClick={() => setCompensation("AVOIR")}
                    >
                      <FileText className="h-5 w-5" />
                      <span>
                        <strong>Avoir</strong>
                        <em>Bon d&apos;achat valable 1 an</em>
                      </span>
                    </button>
                    {selectedOrder.clientId && (
                      <button
                        type="button"
                        className={`od-toggle${compensation === "DEDUCTION" ? " od-toggle--on" : ""}`}
                        onClick={() => setCompensation("DEDUCTION")}
                      >
                        <Wallet className="h-5 w-5" />
                        <span>
                          <strong>Déduire de l&apos;encours</strong>
                          <em>Retiré de ce que le client doit</em>
                        </span>
                      </button>
                    )}
                    <button
                      type="button"
                      className={`od-toggle${compensation === "REMPLACEMENT" ? " od-toggle--on" : ""}`}
                      onClick={() => setCompensation("REMPLACEMENT")}
                    >
                      <RefreshCw className="h-5 w-5" />
                      <span>
                        <strong>Remplacement</strong>
                        <em>Le client repart avec une pièce, sans remboursement</em>
                      </span>
                    </button>
                  </div>
                  {compensation === "DEDUCTION" && (
                    <span className="st-cmd-hint">
                      {selectedAccount && selectedAccount.due > 0 ? `Reste à régler sur cette commande : ${fmtMoney(selectedAccount.due)}. ` : ""}
                      Le montant est retiré de ce que le client doit : cette commande d&apos;abord, puis ses autres commandes à régler. S&apos;il ne doit plus rien, le reste devient un avoir.
                    </span>
                  )}
                </div>

                {compensation === "REMPLACEMENT" ? (
                  <div className="rt-refund-total">
                    Montant remboursé <strong>{fmtMoney(0)}</strong>
                    <span className="rt-refund-fees">
                      Échange pièce pour pièce : une pièce rentre, une pièce sort — le stock n&apos;est pas modifié.
                    </span>
                  </div>
                ) : (
                  <div className="rt-refund-total">
                    {compensation === "AVOIR" ? "Montant de l'avoir" : compensation === "DEDUCTION" ? "Montant déduit" : "Montant remboursé"}{" "}
                    <strong>{fmtMoney(refundTotal)}</strong>
                    {refundFees > 0 && <span className="rt-refund-fees">dont frais de retour retenus : {fmtMoney(refundFees)}</span>}
                  </div>
                )}
              </>
            )}

            <div className="ga-modal-actions">
              <button
                type="button"
                className="od-btn od-btn--ghost"
                onClick={() => setModalOpen(false)}
                disabled={submitting}
              >
                Annuler
              </button>
              <button
                type="button"
                className="od-btn od-btn--primary"
                onClick={() => void submitRefund()}
                disabled={submitting || !selectedOrder || selectedLineIds.size === 0}
              >
                {submitting ? <Loader2 className="h-4 w-4 nc-spin" /> : <Check className="h-4 w-4" />}
                {submitting
                  ? "Enregistrement…"
                  : compensation === "REMPLACEMENT"
                    ? "Enregistrer le remplacement"
                    : compensation === "AVOIR"
                    ? "Émettre l'avoir"
                    : compensation === "DEDUCTION"
                    ? "Déduire de l'encours"
                    : "Valider le remboursement"}
              </button>
            </div>
          </div>
        </div>
      </div>
    )}
      {receiveRow && (
        <ReceiveReturnDialog
          ret={{
            id: receiveRow.id,
            ref: receiveRow.ref,
            designation: receiveRow.reference,
            quantity: receiveRow.quantity,
            // montant = returned units × unit price (set by the garage request); lineValue covers the whole order line.
            amount: receiveRow.amount > 0 ? receiveRow.amount : receiveRow.lineValue,
            orderId: receiveRow.orderId,
            orderRef: null,
            legDone: receiveRow.legDone,
          }}
          supabase={createClient()}
          onClose={() => setReceiveRow(null)}
          onDone={(message) => {
            setReceiveRow(null);
            setNotice(message);
            void load();
          }}
        />
      )}
      {qualifyRow && (
        <div className="ga-modal-overlay" onClick={() => !qualifyBusy && setQualifyRow(null)}>
          <div className="ga-modal" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
            <div className="ga-modal-head">
              <span className="ga-modal-title">Coder le motif — {qualifyRow.ref}</span>
              <button type="button" className="ga-modal-close" onClick={() => setQualifyRow(null)} aria-label="Fermer" disabled={qualifyBusy}>
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="ga-modal-form">
              <p className="st-cmd-hint">{qualifyRow.reference} · {qualifyRow.client} — « {qualifyRow.reason} »</p>
              <div className="od-field">
                <span className="od-label">Motif du retour <span className="od-req">*</span></span>
                <select className="od-input" value={motifCode} onChange={(e) => setMotifCode(e.target.value)} aria-label="Motif du retour" autoFocus>
                  <option value="">— Choisir le motif —</option>
                  {RETURN_MOTIFS.map((m) => (
                    <option key={m.code} value={m.code}>
                      {m.label}
                    </option>
                  ))}
                </select>
                {RETURN_MOTIF_BY_CODE[motifCode] && <span className="st-cmd-hint">{RETURN_MOTIF_BY_CODE[motifCode].action}</span>}
              </div>
              <div className="od-field">
                <span className="od-label">État de la pièce</span>
                <select className="od-input" value={etat} onChange={(e) => setEtat(e.target.value)}>
                  {PART_CONDITIONS.map((c) => (
                    <option key={c.code} value={c.code}>{c.label}</option>
                  ))}
                </select>
              </div>
              <div className="ga-modal-actions">
                <button type="button" className="od-btn od-btn--ghost" onClick={() => setQualifyRow(null)} disabled={qualifyBusy}>
                  Annuler
                </button>
                <button type="button" className="od-btn od-btn--primary" onClick={() => void submitQualify()} disabled={qualifyBusy || !motifCode}>
                  {qualifyBusy ? <Loader2 className="h-4 w-4 nc-spin" /> : <Check className="h-4 w-4" />} Enregistrer
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
      <OpenCaseDialog preset={casePreset} onClose={() => setCasePreset(null)} onCreated={(id) => router.push(`/dashboard/sav/${id}`)} />
    </>
  );
}
