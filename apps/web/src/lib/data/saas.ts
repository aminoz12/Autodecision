import type { SupabaseClient } from "@supabase/supabase-js";
import { pageAll } from "./paging";
import { duplicateInsertError } from "@/lib/data/client-duplicates";
import { phoneEntryError } from "@/lib/sms";

type Embedded<T> = T | T[] | null | undefined;

function first<T>(value: Embedded<T>): T | null {
  if (!value) return null;
  return Array.isArray(value) ? value[0] ?? null : value;
}

export function toNumber(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

export function fmtMoney(value: number | string | null | undefined): string {
  return `${toNumber(value).toLocaleString("fr-FR", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })} €`;
}

export function fmtDate(value: string | null | undefined): string {
  if (!value) return "-";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "-";
  return d.toLocaleDateString("fr-FR");
}

export function fmtDateTime(value: string | null | undefined): string {
  if (!value) return "-";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "-";
  return d.toLocaleString("fr-FR", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export type SupplierSummary = {
  id: string;
  name: string;
  code: string | null;
  /** The supplier delivers with its own driver (no magasin tournée). */
  ownDelivery: boolean;
  /** Expected delay in days: 0 = J (same day), 1 = J+1 … */
  leadDays: number;
  /** Site or ordering portal, opened from the « panier fournisseur » checklist (2026-12-06). */
  website: string | null;
  pendingLines: number;
  pendingPieces: number;
  createdAt: string;
};

export type SupplierInput = {
  name: string;
  code?: string | null;
  ownDelivery?: boolean;
  leadDays?: number;
  website?: string | null;
};

/** "J", "J+1", "J+2" … */
export function leadLabel(days: number): string {
  return days <= 0 ? "J" : `J+${days}`;
}

export async function loadSuppliers(
  supabase: SupabaseClient,
  orgId: string,
): Promise<SupplierSummary[]> {
  // `website` arrived with migration 20261206010000: read without it on an older database.
  const selectSuppliers = (withWebsite: boolean) =>
    supabase
      .from("suppliers")
      .select((withWebsite ? "id,name,code,own_delivery,lead_days,created_at,website" : "id,name,code,own_delivery,lead_days,created_at") as string)
      .eq("organization_id", orgId)
      .order("name");
  const [suppliersFirst, linesRes] = await Promise.all([
    selectSuppliers(true),
    supabase
      .from("order_lines")
      .select("supplier_id,quantity,qte_recue,reception_status")
      .eq("organization_id", orgId)
      .neq("reception_status", "RECEIVED")
      .not("supplier_id", "is", null),
  ]);
  const suppliersRes = suppliersFirst.error && /website/i.test(suppliersFirst.error.message) ? await selectSuppliers(false) : suppliersFirst;

  if (suppliersRes.error) throw new Error(suppliersRes.error.message);
  if (linesRes.error) throw new Error(linesRes.error.message);

  const pending = new Map<string, { lines: number; pieces: number }>();
  for (const raw of linesRes.data ?? []) {
    const row = raw as Record<string, unknown>;
    const supplierId = String(row.supplier_id ?? "");
    if (!supplierId) continue;
    const qty = Math.max(toNumber(row.quantity) - toNumber(row.qte_recue), 0);
    const current = pending.get(supplierId) ?? { lines: 0, pieces: 0 };
    pending.set(supplierId, {
      lines: current.lines + 1,
      pieces: current.pieces + qty,
    });
  }

  return (suppliersRes.data ?? []).map((raw) => {
    const row = raw as unknown as Record<string, unknown>;
    const p = pending.get(String(row.id)) ?? { lines: 0, pieces: 0 };
    return {
      id: String(row.id),
      name: String(row.name ?? ""),
      code: (row.code as string | null) ?? null,
      ownDelivery: row.own_delivery === true,
      leadDays: Math.max(0, toNumber(row.lead_days)),
      website: (row.website as string | null) || null,
      pendingLines: p.lines,
      pendingPieces: p.pieces,
      createdAt: String(row.created_at ?? ""),
    };
  });
}

function supplierRow(input: Partial<SupplierInput>): Record<string, unknown> {
  const row: Record<string, unknown> = {};
  if (input.name !== undefined) row.name = input.name.trim();
  if (input.code !== undefined) row.code = input.code?.trim() || null;
  if (input.ownDelivery !== undefined) row.own_delivery = input.ownDelivery;
  if (input.leadDays !== undefined) row.lead_days = Math.min(30, Math.max(0, Math.floor(input.leadDays)));
  if (input.website !== undefined) row.website = input.website?.trim() || null;
  return row;
}

export async function createSupplier(
  supabase: SupabaseClient,
  orgId: string,
  input: SupplierInput,
): Promise<void> {
  if (!input.name.trim()) throw new Error("Le nom du fournisseur est obligatoire.");
  const { error } = await supabase.from("suppliers").insert({
    organization_id: orgId,
    ...supplierRow({ ownDelivery: false, leadDays: 0, ...input }),
  });
  if (error) {
    if (error.code === "23505") throw new Error(`Le fournisseur « ${input.name.trim()} » existe déjà.`);
    throw new Error(error.message);
  }
}

export async function updateSupplier(
  supabase: SupabaseClient,
  orgId: string,
  id: string,
  patch: Partial<SupplierInput>,
): Promise<void> {
  const { error } = await supabase
    .from("suppliers")
    .update({ ...supplierRow(patch), updated_at: new Date().toISOString() })
    .eq("id", id)
    .eq("organization_id", orgId);
  if (error) {
    if (error.code === "23505") throw new Error("Un fournisseur porte déjà ce nom.");
    throw new Error(error.message);
  }
}

export type ClientOption = {
  id: string;
  name: string;
  phone: string | null;
  email: string | null;
  immatriculation: string | null;
  vehicleModel: string | null;
};

export async function loadClients(
  supabase: SupabaseClient,
  orgId: string,
): Promise<ClientOption[]> {
  // Every client, page by page: phone recognition and the pickers (Fusionner,
  // Changer le destinataire) must see the whole file, not its first 1000 names.
  const { data, error } = await pageAll((from, to) =>
    supabase
      .from("clients")
      .select("id,name,phone,email,immatriculation,vehicle_model")
      .eq("organization_id", orgId)
      .order("name")
      .order("id")
      .range(from, to),
  );

  if (error) throw new Error(error.message);

  return (data ?? []).map((raw) => {
    const row = raw as Record<string, unknown>;
    return {
      id: String(row.id),
      name: String(row.name ?? ""),
      phone: (row.phone as string | null) ?? null,
      email: (row.email as string | null) ?? null,
      immatriculation: (row.immatriculation as string | null) ?? null,
      vehicleModel: (row.vehicle_model as string | null) ?? null,
    };
  });
}

export type SupplierOption = {
  id: string;
  name: string;
  /** Site or ordering portal (null when not set, or on a database before migration 20261206010000). */
  website?: string | null;
};

/** Minimal supplier list for pickers — avoids columns the form doesn't need. */
export async function loadSupplierOptions(
  supabase: SupabaseClient,
  orgId: string,
): Promise<SupplierOption[]> {
  const select = (withWebsite: boolean) =>
    supabase
      .from("suppliers")
      .select((withWebsite ? "id,name,website" : "id,name") as string)
      .eq("organization_id", orgId)
      .order("name");
  let { data, error } = await select(true);
  if (error && /website/i.test(error.message)) ({ data, error } = await select(false));

  if (error) throw new Error(error.message);
  return (data ?? []).map((raw) => {
    const row = raw as unknown as Record<string, unknown>;
    return { id: String(row.id), name: String(row.name ?? ""), website: (row.website as string | null) || null };
  });
}

export async function createClientRecord(
  supabase: SupabaseClient,
  orgId: string,
  input: {
    name: string;
    phone?: string;
    email?: string;
    immatriculation?: string;
    vehicleModel?: string;
  },
): Promise<ClientOption> {
  // A walk-in client is reached by SMS: a mobile or nothing (rule of 2026-10-19).
  const phoneProblem = phoneEntryError(input.phone, { mobile: true });
  if (phoneProblem) throw new Error(phoneProblem);
  const { data, error } = await supabase
    .from("clients")
    .insert({
      organization_id: orgId,
      name: input.name.trim(),
      phone: input.phone?.trim() || null,
      email: input.email?.trim() || null,
      immatriculation: input.immatriculation?.trim() || null,
      vehicle_model: input.vehicleModel?.trim() || null,
    })
    .select("id,name,phone,email,immatriculation,vehicle_model")
    .single();

  if (error) throw new Error(duplicateInsertError(error.message) ?? error.message);
  const row = data as Record<string, unknown>;
  return {
    id: String(row.id),
    name: String(row.name ?? ""),
    phone: (row.phone as string | null) ?? null,
    email: (row.email as string | null) ?? null,
    immatriculation: (row.immatriculation as string | null) ?? null,
    vehicleModel: (row.vehicle_model as string | null) ?? null,
  };
}

export type ReceptionLine = {
  id: string;
  orderId: string;
  orderRef: string;
  orderDate: string | null;
  clientName: string;
  clientPhone: string | null;
  reference: string;
  /** Supplier reference used for a stock re-order (alongside `reference`). */
  referenceCommande: string | null;
  designation: string;
  supplierName: string;
  supplierId: string | null;
  quantity: number;
  receivedQuantity: number;
  expectedAt: string | null;
  updatedAt: string | null;
};

export async function loadReceptionLines(
  supabase: SupabaseClient,
  orgId: string,
): Promise<ReceptionLine[]> {
  const { data, error } = await supabase
    .from("order_lines")
    .select(
      "id,order_id,reference,reference_commande,nom_produit,supplier_id,quantity,qte_recue,prevue_le,received_at,reception_status,orders!inner(ref_demande,date_commande,client_phone,devis,is_restock,clients(name,phone)),suppliers(name)",
    )
    .eq("organization_id", orgId)
    .eq("orders.devis", false)
    .is("orders.cancelled_at", null)
    .neq("reception_status", "RECEIVED")
    // Parts served from the magasin stock are not awaited from anyone: they
    // only show up here once re-ordered from a supplier (Stock → Commander).
    .or("depuis_magasin.not.is.true,supplier_id.not.is.null")
    .order("prevue_le", { ascending: true, nullsFirst: false })
    .limit(200);

  if (error) throw new Error(error.message);

  return (data ?? []).map((raw) => {
    const row = raw as Record<string, unknown>;
    const order = first(row.orders as Embedded<Record<string, unknown>>);
    const client = first(order?.clients as Embedded<Record<string, unknown>>);
    const supplier = first(row.suppliers as Embedded<Record<string, unknown>>);
    return {
      id: String(row.id),
      orderId: String(row.order_id),
      orderRef: String(order?.ref_demande ?? row.order_id ?? ""),
      orderDate: (order?.date_commande as string | null) ?? null,
      clientName: String(
        client?.name ?? (order?.is_restock ? "Réappro stock" : "Client comptoir"),
      ),
      clientPhone:
        (client?.phone as string | null) ??
        (order?.is_restock ? null : (order?.client_phone as string | null)) ??
        null,
      reference: String(row.reference ?? ""),
      referenceCommande: (row.reference_commande as string | null) || null,
      designation: String(row.nom_produit ?? ""),
      supplierName: String(supplier?.name ?? "Sans fournisseur"),
      supplierId: (row.supplier_id as string | null) ?? null,
      quantity: toNumber(row.quantity),
      receivedQuantity: toNumber(row.qte_recue),
      expectedAt: (row.prevue_le as string | null) ?? null,
      updatedAt: (row.received_at as string | null) ?? null,
    };
  });
}

/**
 * Receive a supplier line. Without `qty` every missing unit is received;
 * with `qty` only that many (réception partielle — the line stays expected
 * for the rest).
 */
export async function markLineReceived(
  supabase: SupabaseClient,
  _orgId: string,
  line: Pick<ReceptionLine, "id" | "reference" | "designation" | "quantity" | "receivedQuantity">,
  qty?: number,
): Promise<void> {
  const { error } = await supabase.rpc("receive_order_line", {
    p_line_id: line.id,
    p_qty: qty == null ? null : Math.max(1, Math.floor(qty)),
  });
  if (error) throw new Error(error.message);
}

/* ------------------------------------------------------------------ */
/*  Restock alerts — parts taken from stock for a client order that     */
/*  still need to be re-ordered from a supplier to replenish stock.     */
/* ------------------------------------------------------------------ */

export type RestockAlert = {
  id: string;
  reference: string;
  designation: string;
  quantity: number;
  prixAchat: number;
  orderId: string;
  orderRef: string;
  orderDate: string | null;
  clientName: string;
};

/** The sale lines still waiting in « Pièces à recommander » (the list and the menu counter share it). */
function restockAlertsQuery(
  supabase: SupabaseClient,
  orgId: string,
  columns: string,
  withSkipFilter: boolean,
  options?: { count: "exact"; head: true },
) {
  let q = supabase
    .from("order_lines")
    .select(columns, options)
    .eq("organization_id", orgId)
    .eq("depuis_magasin", true)
    .is("supplier_id", null)
    // Already re-ordered → a restock order exists for this sale line.
    .is("restock_line_id", null)
    .eq("retour_stock_fait", false)
    .eq("orders.devis", false)
    .eq("orders.is_restock", false);
  // « Déjà en stock » (migration 20260930010000): the alert was dismissed at the counter.
  if (withSkipFilter) q = q.is("restock_skipped_at", null);
  return q;
}

export async function loadRestockAlerts(
  supabase: SupabaseClient,
  orgId: string,
): Promise<RestockAlert[]> {
  const columns =
    "id,reference,nom_produit,quantity,prix_achat_unitaire,order_id," +
    "orders!inner(ref_demande,date_commande,client_phone,devis,is_restock,clients(name))";
  const query = (withSkipFilter: boolean) =>
    pageAll((from, to) => restockAlertsQuery(supabase, orgId, columns, withSkipFilter).order("id").range(from, to));
  let { data, error } = await query(true);
  if (error && /restock_skipped_at/.test(error.message)) ({ data, error } = await query(false));
  if (error) throw new Error(error.message);

  return (data ?? []).map((raw) => {
    const row = raw as unknown as Record<string, unknown>;
    const order = first(row.orders as Embedded<Record<string, unknown>>);
    const client = first(order?.clients as Embedded<Record<string, unknown>>);
    return {
      id: String(row.id),
      reference: String(row.reference ?? ""),
      designation: String(row.nom_produit ?? ""),
      quantity: toNumber(row.quantity),
      prixAchat: toNumber(row.prix_achat_unitaire),
      orderId: String(row.order_id),
      orderRef: String(order?.ref_demande ?? ""),
      orderDate: (order?.date_commande as string | null) ?? null,
      clientName: String(
        client?.name ?? order?.client_phone ?? "Client comptoir",
      ),
    };
  });
}

/** Window event (detail = count) the stock page fires so the menu counter follows it at once. */
export const RESTOCK_COUNT_EVENT = "restock-alerts-count";

/** How many parts wait in « Pièces à recommander » — the counter next to « Stock » in the menu. */
export async function countRestockAlerts(supabase: SupabaseClient, orgId: string): Promise<number> {
  const columns = "id,orders!inner(devis,is_restock)";
  const query = (withSkipFilter: boolean) =>
    restockAlertsQuery(supabase, orgId, columns, withSkipFilter, { count: "exact", head: true });
  let { count, error } = await query(true);
  // A HEAD answer carries no error text: retry without the « Déjà en stock » filter on any error.
  if (error) ({ count, error } = await query(false));
  if (error) throw new Error(error.message);
  return count ?? 0;
}

/** « Déjà en stock » : the line leaves « Pièces à recommander » without a restock order. */
export async function skipRestockAlert(supabase: SupabaseClient, lineId: string): Promise<void> {
  // order_lines is written through functions only (a direct update is refused: 403).
  const { error } = await supabase.rpc("skip_restock_alert", { p_line_id: lineId });
  if (error) {
    if (/skip_restock_alert|restock_skipped_at/.test(error.message)) {
      throw new Error("« Déjà en stock » demande la migration 20261002013738 (npx supabase db push).");
    }
    throw new Error(error.message);
  }
}

export type RestockHistoryStatus = "COMMANDE" | "RECU" | "RANGE";

export type RestockHistoryRow = {
  id: string;
  reference: string;
  referenceCommande: string | null;
  designation: string;
  quantity: number;
  supplierName: string;
  orderId: string;
  orderRef: string;
  status: RestockHistoryStatus;
  date: string | null;
};

/** History of stock re-orders: stock lines that were ordered from a supplier. */
export async function loadRestockHistory(
  supabase: SupabaseClient,
  orgId: string,
): Promise<RestockHistoryRow[]> {
  const { data, error } = await pageAll((from, to) => supabase
    .from("order_lines")
    .select(
      "id,reference,reference_commande,nom_produit,quantity,reception_status,retour_stock_fait," +
        "received_at,prevue_le,order_id,suppliers(name),orders(ref_demande,date_commande)",
    )
    .eq("organization_id", orgId)
    .eq("depuis_magasin", true)
    .not("supplier_id", "is", null)
    // Most recent first; three pages (3 000 lines) are plenty for a history screen.
    .order("received_at", { ascending: false, nullsFirst: false })
    .order("id")
    .range(from, to), 3);

  if (error) throw new Error(error.message);

  const rows = (data ?? []).map((raw) => {
    const row = raw as unknown as Record<string, unknown>;
    const supplier = first(row.suppliers as Embedded<Record<string, unknown>>);
    const order = first(row.orders as Embedded<Record<string, unknown>>);
    const received = String(row.reception_status) === "RECEIVED";
    const putAway = Boolean(row.retour_stock_fait);
    const status: RestockHistoryStatus = putAway
      ? "RANGE"
      : received
        ? "RECU"
        : "COMMANDE";
    return {
      id: String(row.id),
      reference: String(row.reference ?? ""),
      referenceCommande: (row.reference_commande as string | null) || null,
      designation: String(row.nom_produit ?? ""),
      quantity: toNumber(row.quantity),
      supplierName: String(supplier?.name ?? "Fournisseur"),
      orderId: String(row.order_id),
      orderRef: String(order?.ref_demande ?? ""),
      status,
      date:
        (row.received_at as string | null) ??
        (row.prevue_le as string | null) ??
        (order?.date_commande as string | null) ??
        null,
    };
  });

  return rows.sort((a, b) =>
    String(b.date ?? "").localeCompare(String(a.date ?? "")),
  );
}

export type RestockOrderResult = {
  orderId: string;
  orderRef: string;
  tourName: string;
  deliveryAt: string | null;
};

/**
 * Re-order stock parts from ONE supplier. The database creates a separate
 * restock order (no client — the sale lines stay untouched on the client's
 * order) with one awaited line per part, scheduled on the tournée matching
 * the time of the order. `referenceCommandes` maps sale line id → supplier
 * reference (kept next to the original reference, both searchable).
 */
export async function reorderStockLines(
  supabase: SupabaseClient,
  _orgId: string,
  input: {
    lineIds: string[];
    supplierId: string;
    referenceCommandes?: Record<string, string | null | undefined>;
  },
): Promise<RestockOrderResult> {
  const refs: Record<string, string> = {};
  for (const [id, ref] of Object.entries(input.referenceCommandes ?? {})) {
    const v = ref?.trim();
    if (v) refs[id] = v;
  }
  const { data, error } = await supabase.rpc("reorder_stock_lines", {
    p_line_ids: input.lineIds,
    p_supplier_id: input.supplierId,
    p_reference_commandes: refs,
  });
  if (error) throw new Error(error.message);
  const row = (Array.isArray(data) ? data[0] : data) as
    | { order_id?: string; ref_demande?: string; tour_name?: string; delivery_at?: string | null }
    | null;
  if (!row?.order_id) throw new Error("La commande de réapprovisionnement n'a pas pu être créée.");
  return {
    orderId: String(row.order_id),
    orderRef: String(row.ref_demande ?? ""),
    tourName: String(row.tour_name ?? ""),
    deliveryAt: row.delivery_at ?? null,
  };
}

export type StockItem = {
  id: string;
  sku: string;
  name: string;
  quantity: number;
  updatedAt: string;
};

export async function loadStockItems(
  supabase: SupabaseClient,
  orgId: string,
): Promise<StockItem[]> {
  const { data, error } = await supabase
    .from("stock_items")
    .select("id,sku,name,quantity_on_hand,updated_at")
    .eq("organization_id", orgId)
    .order("sku");

  if (error) throw new Error(error.message);
  return (data ?? []).map((raw) => {
    const row = raw as Record<string, unknown>;
    return {
      id: String(row.id),
      sku: String(row.sku ?? ""),
      name: String(row.name ?? ""),
      quantity: toNumber(row.quantity_on_hand),
      updatedAt: String(row.updated_at ?? ""),
    };
  });
}

export type PartSearchResult = {
  kind: "stock" | "order-line";
  id: string;
  reference: string;
  /** Supplier reference (stock re-orders), when different from `reference`. */
  referenceCommande?: string | null;
  /** Order that holds the line (order-line results only). */
  orderId?: string | null;
  designation: string;
  quantity: number;
  source: string;
};

export async function searchParts(
  supabase: SupabaseClient,
  orgId: string,
  query: string,
): Promise<PartSearchResult[]> {
  const q = query.trim();
  if (q.length < 2) return [];
  const pattern = `%${q}%`;

  const [stockBySku, stockByName, linesByRef, linesByName, linesByRefCmd] = await Promise.all([
    supabase
      .from("stock_items")
      .select("id,sku,name,quantity_on_hand")
      .eq("organization_id", orgId)
      .ilike("sku", pattern)
      .limit(20),
    supabase
      .from("stock_items")
      .select("id,sku,name,quantity_on_hand")
      .eq("organization_id", orgId)
      .ilike("name", pattern)
      .limit(20),
    supabase
      .from("order_lines")
      .select("id,order_id,reference,reference_commande,nom_produit,quantity,orders(ref_demande)")
      .eq("organization_id", orgId)
      .ilike("reference", pattern)
      .limit(20),
    supabase
      .from("order_lines")
      .select("id,order_id,reference,reference_commande,nom_produit,quantity,orders(ref_demande)")
      .eq("organization_id", orgId)
      .ilike("nom_produit", pattern)
      .limit(20),
    supabase
      .from("order_lines")
      .select("id,order_id,reference,reference_commande,nom_produit,quantity,orders(ref_demande)")
      .eq("organization_id", orgId)
      .ilike("reference_commande", pattern)
      .limit(20),
  ]);

  for (const res of [stockBySku, stockByName, linesByRef, linesByName, linesByRefCmd]) {
    if (res.error) throw new Error(res.error.message);
  }

  const seen = new Set<string>();
  const results: PartSearchResult[] = [];

  for (const raw of [...(stockBySku.data ?? []), ...(stockByName.data ?? [])]) {
    const row = raw as Record<string, unknown>;
    const key = `stock:${row.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    results.push({
      kind: "stock",
      id: String(row.id),
      reference: String(row.sku ?? ""),
      designation: String(row.name ?? ""),
      quantity: toNumber(row.quantity_on_hand),
      source: "Stock magasin",
    });
  }

  for (const raw of [
    ...(linesByRef.data ?? []),
    ...(linesByRefCmd.data ?? []),
    ...(linesByName.data ?? []),
  ]) {
    const row = raw as Record<string, unknown>;
    const order = first(row.orders as Embedded<Record<string, unknown>>);
    const key = `line:${row.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    results.push({
      kind: "order-line",
      id: String(row.id),
      orderId: (row.order_id as string | null) ?? null,
      reference: String(row.reference ?? ""),
      referenceCommande: (row.reference_commande as string | null) || null,
      designation: String(row.nom_produit ?? ""),
      quantity: toNumber(row.quantity),
      source: String(order?.ref_demande ?? "Commande"),
    });
  }

  return results.slice(0, 30);
}

/**
 * GARAGE: delivered, on account, may have a portal login.
 * PRO: a professional served at the counter like any client (is_garage = false) —
 * no portal, no delivery — who may also buy on account.
 */
export type AccountKind = "GARAGE" | "PRO";

export type GarageSummary = {
  id: string;
  /** GARAGE, or PRO (clients.account_type ; every row is a garage on a database without the column). */
  kind: AccountKind;
  name: string;
  phone: string | null;
  email: string | null;
  city: string | null;
  rating: number | null;
  active: boolean;
  /** Days the garage has to settle an on-account order (7/10/15/30). */
  paymentTermsDays: number;
  orders: number;
  revenue: number;
  outstanding: number;
};

export async function loadGarages(
  supabase: SupabaseClient,
  orgId: string,
): Promise<GarageSummary[]> {
  const BASE = "id,name,phone,email,city,rating,is_active,payment_terms_days";
  const base = (columns: string) => supabase.from("clients").select(columns).eq("organization_id", orgId);
  const [withKind, totalsRes] = await Promise.all([
    // Garages, plus the counter clients marked PRO.
    base(`${BASE},is_garage,account_type`).or("is_garage.eq.true,account_type.eq.PRO").order("name"),
    // Commandes / CA / encours per client, summed in the database (migration
    // 20261103010000): one row per client with orders, so paged past 1000.
    pageAll((from, to) => supabase.rpc("client_account_totals").order("client_id").range(from, to)),
  ]);

  // Database without the account type yet: every professional account is a garage.
  const clientsRes =
    withKind.error && /account_type/i.test(withKind.error.message) ? await base(BASE).eq("is_garage", true).order("name") : withKind;
  if (clientsRes.error) throw new Error(clientsRes.error.message);

  const totals = new Map<string, { orders: number; revenue: number; outstanding: number }>();
  if (!totalsRes.error) {
    for (const raw of totalsRes.data ?? []) {
      const row = raw as Record<string, unknown>;
      totals.set(String(row.client_id), {
        orders: toNumber(row.orders),
        revenue: toNumber(row.revenue),
        outstanding: toNumber(row.outstanding),
      });
    }
  } else if (/client_account_totals|schema cache/i.test(totalsRes.error.message)) {
    // Database before that migration: read the orders page by page. One
    // unpaged read stopped at the API's 1 000 rows and the encours of the
    // newest orders vanished from the list (Espace Auto 92, 2 300 orders).
    const ordersRes = await pageAll((from, to) =>
      supabase
        .from("orders")
        .select("id,client_id,montant_total,solde_restant")
        .eq("organization_id", orgId)
        .eq("devis", false)
        .is("cancelled_at", null)
        .order("id")
        .range(from, to),
    );
    if (ordersRes.error) throw new Error(ordersRes.error.message);
    for (const raw of ordersRes.data ?? []) {
      const row = raw as Record<string, unknown>;
      const clientId = String(row.client_id ?? "");
      if (!clientId) continue;
      const current = totals.get(clientId) ?? { orders: 0, revenue: 0, outstanding: 0 };
      totals.set(clientId, {
        orders: current.orders + 1,
        revenue: current.revenue + toNumber(row.montant_total),
        outstanding: current.outstanding + Math.max(toNumber(row.solde_restant), 0),
      });
    }
  } else {
    throw new Error(totalsRes.error.message);
  }

  return (clientsRes.data ?? []).map((raw) => {
    const row = raw as unknown as Record<string, unknown>;
    const t = totals.get(String(row.id)) ?? { orders: 0, revenue: 0, outstanding: 0 };
    return {
      id: String(row.id),
      kind: row.account_type === "PRO" ? ("PRO" as const) : ("GARAGE" as const),
      name: String(row.name ?? ""),
      phone: (row.phone as string | null) ?? null,
      email: (row.email as string | null) ?? null,
      city: (row.city as string | null) ?? null,
      rating: row.rating == null ? null : toNumber(row.rating),
      active: row.is_active !== false,
      paymentTermsDays: row.payment_terms_days == null ? 30 : toNumber(row.payment_terms_days),
      ...t,
    };
  });
}

export async function createGarage(
  supabase: SupabaseClient,
  orgId: string,
  input: {
    name: string;
    phone?: string;
    email?: string;
    city?: string;
    /** Street address (delivery + invoices). */
    address?: string;
    /** 7 / 10 / 15 / 30 — defaults to 30 days. */
    paymentTermsDays?: number;
    /** GARAGE (default) or PRO. */
    kind?: AccountKind;
  },
): Promise<string> {
  // A professional account may have a landline; the number must still be a real one.
  const phoneProblem = phoneEntryError(input.phone, { mobile: false });
  if (phoneProblem) throw new Error(phoneProblem);
  const { data, error } = await supabase.from("clients").insert({
    organization_id: orgId,
    name: input.name.trim(),
    phone: input.phone?.trim() || null,
    email: input.email?.trim() || null,
    city: input.city?.trim() || null,
    address: input.address?.trim() || null,
    payment_terms_days: input.paymentTermsDays ?? 30,
    // A client PRO is a counter client (no delivery, no portal) marked as a professional.
    is_garage: input.kind !== "PRO",
    is_professional: true,
    // Only sent for a client PRO, so a garage is still created on a database without the column.
    ...(input.kind === "PRO" ? { account_type: "PRO" } : {}),
  }).select("id").single();
  if (error) {
    throw new Error(
      duplicateInsertError(error.message) ??
        (/account_type/i.test(error.message)
          ? "Les clients PRO demandent la migration 20261002031524 (npx supabase db push)."
          : error.message),
    );
  }
  return String((data as { id: string }).id);
}

export type ReturnRow = {
  id: string;
  ref: string;
  createdAt: string;
  supplier: string;
  /** Stock part going back to a supplier (supplier pipeline) vs. client return. */
  hasSupplier: boolean;
  client: string;
  clientId: string | null;
  isGarage: boolean;
  orderId: string | null;
  reference: string;
  reason: string;
  type: string;
  treatment: string;
  decotePct: number;
  amount: number;
  /** Value of the returned line (qty × unit price) to prefill a refund. */
  lineValue: number;
  /** Sold from the shelf (true), ordered from a supplier (false), unknown (null): drives the return fees. */
  fromStock: boolean | null;
  designation: string;
  saleDate: string | null;
  /** Units returned (garage requests can be partial). */
  quantity: number;
  orderLineId: string | null;
  /** Requested by the garage from its portal (migration 20260930030000): validate → collect → receive. */
  requestedByGarage: boolean;
  receivedAt: string | null;
  /** REMBOURSEMENT / AVOIR / REMPLACEMENT / FOURNISSEUR, as chosen at the counter (migration 20261001020000). */
  compensation: string | null;
  /** Handed to the livreur: collect at the garage, or drop at the supplier (migration 20260919010000). */
  leg: "GARAGE_TO_STORE" | "STORE_TO_SUPPLIER" | null;
  legDone: boolean;
  legDoneAt: string | null;
  legSlip: string | null;
  legNote: string | null;
  legTourName: string | null;
  legTourDate: string | null;
};

export async function loadReturns(
  supabase: SupabaseClient,
  orgId: string,
): Promise<ReturnRow[]> {
  const BASE =
    "id,ref,created_at,order_id,client_id,supplier_id,reason,motif,designation,type_retour,statut_traitement,decote_pct,montant,clients(name,is_garage),suppliers(name)," +
    "orders(ref_demande,date_commande,clients(name,is_garage)),order_lines(depuis_magasin,quantity,prix_vente_unitaire,nom_produit,reference,suppliers(name))";
  // The livreur legs (migration 20260919010000); a database without them still lists the returns.
  const LEGS = ",livreur_leg,leg_status,leg_done_at,leg_slip,leg_note,leg_tour:delivery_tours!sales_returns_leg_tour_id_fkey(name,tour_date,slot_start)";
  const query = (select: string) =>
    supabase.from("sales_returns").select(select).eq("organization_id", orgId).order("created_at", { ascending: false }).limit(200);
  // Garage flow columns (migration 20260930030000); a database without them still lists the returns.
  const FLOW = ",quantity,requested_by,received_at";
  let { data, error } = await query(BASE + LEGS + FLOW + ",compensation");
  // The compensation column (migration 20261001020000) may be missing on its own.
  if (error && /compensation/i.test(error.message)) ({ data, error } = await query(BASE + LEGS + FLOW));
  if (error && /requested_by|received_at|quantity/i.test(error.message)) {
    ({ data, error } = await query(BASE + LEGS));
  }
  if (error && /livreur_leg|leg_tour|delivery_tours|leg_status/i.test(error.message)) {
    ({ data, error } = await query(BASE));
  }

  if (error) throw new Error(error.message);

  return (data ?? []).map((raw) => {
    const row = raw as unknown as Record<string, unknown>;
    const client = first(row.clients as Embedded<Record<string, unknown>>);
    const supplier = first(row.suppliers as Embedded<Record<string, unknown>>);
    const order = first(row.orders as Embedded<Record<string, unknown>>);
    const orderClient = first(order?.clients as Embedded<Record<string, unknown>>);
    // The return's own supplier (supplier-return pipeline) wins; otherwise
    // show where the returned part came from: its line's supplier or the shelf.
    const line = first(row.order_lines as Embedded<Record<string, unknown>>);
    const lineSupplier = first(line?.suppliers as Embedded<Record<string, unknown>>);
    const legTour = first(row.leg_tour as Embedded<Record<string, unknown>>);
    const supplierName =
      (supplier?.name as string | undefined) ??
      (lineSupplier?.name as string | undefined) ??
      (line?.depuis_magasin === true ? "Stock magasin" : null);
    return {
      id: String(row.id),
      ref: String(row.ref ?? order?.ref_demande ?? row.order_id ?? "-"),
      createdAt: String(row.created_at ?? ""),
      supplier: supplierName ?? "—",
      hasSupplier: Boolean(row.supplier_id),
      client: String(client?.name ?? orderClient?.name ?? "Client comptoir"),
      clientId: (row.client_id as string | null) ?? null,
      isGarage: client?.is_garage === true || orderClient?.is_garage === true,
      orderId: (row.order_id as string | null) ?? null,
      lineValue: toNumber(line?.quantity) * toNumber(line?.prix_vente_unitaire),
      fromStock: line ? line.depuis_magasin === true : null,
      designation: String(line?.nom_produit ?? row.designation ?? ""),
      saleDate: (order?.date_commande as string | null) ?? null,
      quantity: Math.max(1, toNumber(row.quantity) || 1),
      orderLineId: (row.order_line_id as string | null) ?? null,
      requestedByGarage: Boolean(row.requested_by),
      receivedAt: (row.received_at as string | null) ?? null,
      compensation: (row.compensation as string | null) ?? null,
      reference: String(row.designation ?? line?.nom_produit ?? line?.reference ?? "—"),
      reason: String(row.motif ?? row.reason ?? "-"),
      type: String(row.type_retour ?? "RETOURNABLE"),
      treatment: String(row.statut_traitement ?? "A_TRAITER"),
      decotePct: toNumber(row.decote_pct),
      amount: toNumber(row.montant),
      leg: row.livreur_leg === "GARAGE_TO_STORE" || row.livreur_leg === "STORE_TO_SUPPLIER" ? row.livreur_leg : null,
      legDone: row.leg_status === "FAIT",
      legDoneAt: (row.leg_done_at as string | null) ?? null,
      legSlip: (row.leg_slip as string | null) ?? null,
      legNote: (row.leg_note as string | null) ?? null,
      legTourName: (legTour?.name as string | undefined) ?? null,
      legTourDate: (legTour?.tour_date as string | undefined) ?? null,
    };
  });
}

export type ReturnTreatment =
  | "A_TRAITER"
  | "DEMANDE_ENVOYEE"
  | "A_RECUPERER"
  | "ACCEPTE"
  | "REFUSE"
  | "REMBOURSE"
  | "AVOIR";

/**
 * Advance a return through its treatment pipeline
 * (A_TRAITER → DEMANDE_ENVOYEE → A_RECUPERER → ACCEPTE/REFUSE → REMBOURSE).
 */
/**
 * Settle a CLIENT return with the magasin: cash refund (REMBOURSEMENT) or an
 * avoir (AVOIR, credit note valid 1 year). Returns the avoir number if one
 * was created. Supplier returns keep the pipeline (updateReturnTreatment).
 */
export async function settleClientReturn(
  supabase: SupabaseClient,
  returnId: string,
  input: {
    /** DEDUCTION = the credit note pays what the client owes right away (migration 20261005010000). */
    mode: "REMBOURSEMENT" | "AVOIR" | "DEDUCTION";
    amount: number;
    reason?: string;
    /** How the client is refunded (cash journal). Default ESPECES. */
    refundMode?: "ESPECES" | "CARTE" | "VIREMENT" | "CHEQUE";
  },
): Promise<string | null> {
  const { data, error } = await supabase.rpc("settle_client_return", {
    p_return_id: returnId,
    p_mode: input.mode,
    p_amount: Math.round(Math.max(0, input.amount) * 100) / 100,
    p_reason: input.reason?.trim() || null,
    p_refund_mode: input.refundMode ?? "ESPECES",
  });
  if (error) {
    throw new Error(input.mode === "DEDUCTION" && /Invalid settlement mode/i.test(error.message) ? DEDUCTION_MIGRATION : offeredPartMessage(error.message));
  }
  return typeof data === "string" ? data : null;
}

/** A part offered to the garage is not refunded (trigger sales_returns_offert_guard, migration 20261001030000). */
function offeredPartMessage(message: string): string {
  if (/A supplier from this organization is required/i.test(message)) return "Ce retour fournisseur n\u2019a pas de fournisseur : choisissez-le, ou enregistrez un retour client.";
  const m = /This part was offered: refund limited to ([\d.,]+) EUR/i.exec(message);
  if (!m) return message;
  const max = Number(m[1].replace(",", "."));
  return max > 0
    ? `Cette pièce a été en partie offerte : le remboursement est limité à ${fmtMoney(max)}.`
    : "Cette pièce a été offerte au garage : il n\u2019y a rien à rembourser.";
}

/** Garage request: accept (→ « à récupérer », handed to the livreur on the tour) or refuse. Migration 20260930030000. */
export async function validateGarageReturn(
  supabase: SupabaseClient,
  returnId: string,
  accept: boolean,
  tourId?: string | null,
): Promise<void> {
  const { error } = await supabase.rpc("validate_garage_return", { p_return_id: returnId, p_accept: accept, p_tour_id: tourId ?? null });
  if (error) {
    throw new Error(
      /validate_garage_return/i.test(error.message)
        ? "La validation des retours garage demande la migration 20260930030000 (npx supabase db push)."
        : error.message,
    );
  }
}

/** The part is back at the magasin: « retourné », put back in stock. */
export async function receiveGarageReturn(
  supabase: SupabaseClient,
  returnId: string,
  /**
   * What happens to the money at reception (migration 20261005010000): DEDUCTION
   * takes the value off what the garage owes, AVOIR keeps it as a credit note,
   * REMPLACEMENT records an exchange. None = nothing, as before.
   */
  opts?: { compensation?: "DEDUCTION" | "AVOIR" | "REMPLACEMENT"; amount?: number | null },
): Promise<void> {
  const args: Record<string, unknown> = { p_return_id: returnId };
  if (opts?.compensation) {
    args.p_compensation = opts.compensation;
    args.p_amount = opts.amount == null ? null : Math.round(Math.max(0, opts.amount) * 100) / 100;
  }
  const { error } = await supabase.rpc("receive_garage_return", args);
  if (error) {
    throw new Error(
      opts?.compensation && /receive_garage_return|p_compensation/i.test(error.message)
        ? "Déduire ou créer un avoir à la réception demande la migration 20261005010000 (npx supabase db push)."
        : /receive_garage_return/i.test(error.message)
          ? "La réception des retours garage demande la migration 20260930030000 (npx supabase db push)."
          : offeredPartMessage(error.message),
    );
  }
}

export async function updateReturnTreatment(
  supabase: SupabaseClient,
  _orgId: string,
  returnId: string,
  treatment: ReturnTreatment,
): Promise<void> {
  const { error } = await supabase.rpc("set_return_treatment", {
    p_return_id: returnId,
    p_treatment: treatment,
  });
  if (error) throw new Error(error.message);
}

/* ------------------------------------------------------------------ */
/*  Walk-in refunds: a client comes back to the magasin and asks for a  */
/*  refund. Each order line can be refunded UNLESS it is flagged        */
/*  retour_impossible, or it was already refunded once.                 */
/* ------------------------------------------------------------------ */

export type RefundableLine = {
  id: string;
  reference: string;
  designation: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
  retourImpossible: boolean;
  alreadyReturned: boolean;
  /** Sold from the shelf: the stock fee schedule applies (else the ordered-part one). */
  fromStock: boolean;
  /** Units not yet taken back (a refused request does not count); lineTotal covers these only. */
  remainingQuantity: number;
};

export type RefundableOrder = {
  id: string;
  ref: string;
  date: string | null;
  clientId: string | null;
  client: string;
  total: number;
  lines: RefundableLine[];
};

export async function loadRefundableOrders(
  supabase: SupabaseClient,
  orgId: string,
): Promise<RefundableOrder[]> {
  const returnsQuery = (select: string) =>
    supabase.from("sales_returns").select(select).eq("organization_id", orgId).not("order_line_id", "is", null);
  const [ordersRes, returnsFirst] = await Promise.all([
    supabase
      .from("orders")
      .select(
        "id,ref_demande,date_commande,client_id,montant_total,clients(name)," +
          "order_lines(id,reference,nom_produit,quantity,prix_vente_unitaire,retour_impossible,depuis_magasin)",
      )
      .eq("organization_id", orgId)
      .eq("devis", false).eq("is_restock", false).is("cancelled_at", null)
      .order("date_commande", { ascending: false })
      .limit(150),
    returnsQuery("order_line_id,statut_traitement,quantity"),
  ]);
  // Units per return (migration 20260930020000); an older database counts one unit per return.
  const returnsRes =
    returnsFirst.error && /quantity/i.test(returnsFirst.error.message) ? await returnsQuery("order_line_id,statut_traitement") : returnsFirst;

  if (ordersRes.error) throw new Error(ordersRes.error.message);
  if (returnsRes.error) throw new Error(returnsRes.error.message);

  const returnedQty = new Map<string, number>();
  for (const raw of returnsRes.data ?? []) {
    const r = raw as unknown as Record<string, unknown>;
    if (r.statut_traitement === "REFUSE") continue;
    const id = String(r.order_line_id);
    returnedQty.set(id, (returnedQty.get(id) ?? 0) + Math.max(1, Number(r.quantity) || 1));
  }

  return (ordersRes.data ?? []).map((raw) => {
    const row = raw as unknown as Record<string, unknown>;
    const client = first(row.clients as Embedded<Record<string, unknown>>);
    const lines = (
      (row.order_lines as Embedded<Record<string, unknown>>) as
        | Record<string, unknown>[]
        | undefined
    )?.map((l) => {
      const qty = toNumber(l.quantity);
      const unit = toNumber(l.prix_vente_unitaire);
      const remaining = Math.max(0, qty - (returnedQty.get(String(l.id)) ?? 0));
      return {
        id: String(l.id),
        reference: String(l.reference ?? ""),
        designation: String(l.nom_produit ?? ""),
        quantity: qty,
        unitPrice: unit,
        lineTotal: remaining * unit,
        retourImpossible: Boolean(l.retour_impossible),
        alreadyReturned: remaining <= 0,
        fromStock: l.depuis_magasin === true,
        remainingQuantity: remaining,
      };
    });
    return {
      id: String(row.id),
      ref: String(row.ref_demande ?? ""),
      date: (row.date_commande as string | null) ?? null,
      clientId: (row.client_id as string | null) ?? null,
      client: String(client?.name ?? row.client_phone ?? "Client comptoir"),
      total: toNumber(row.montant_total),
      lines: lines ?? [],
    };
  });
}

export async function createWalkInReturn(
  supabase: SupabaseClient,
  _orgId: string,
  input: {
    orderId: string;
    clientId: string | null;
    reason: string;
    lines: RefundableLine[];
    /** DEDUCTION = « Déduire de l'encours » : the credit note pays what the client owes (migration 20261005010000). */
    compensation?: "REMBOURSEMENT" | "AVOIR" | "REMPLACEMENT" | "FOURNISSEUR" | "DEDUCTION";
    supplierId?: string | null;
    /** Return fee per line id, in percent (conditions de retour). */
    feePcts?: Record<string, number>;
  },
): Promise<{ avoirNum: string | null; feesApplied: boolean; deduction: Deduction | null }> {
  const refundable = input.lines.filter(
    (line) => !line.retourImpossible && !line.alreadyReturned,
  );
  if (refundable.length === 0) {
    throw new Error("Aucune ligne remboursable selectionnee.");
  }

  const base = {
    p_order_id: input.orderId,
    p_line_ids: refundable.map((line) => line.id),
    p_reason: input.reason,
    p_compensation: input.compensation ?? "REMBOURSEMENT",
    p_supplier_id: input.supplierId ?? null,
  };
  const fees = refundable.map((line) => Math.min(100, Math.max(0, input.feePcts?.[line.id] ?? 0)));
  let feesApplied = fees.some((f) => f > 0);
  let { data, error } = await supabase.rpc("create_walk_in_return", { ...base, p_fee_pcts: fees });
  // Database without migration 20260930020000: the return still goes through, without fees.
  if (error && /p_fee_pcts|create_walk_in_return/i.test(error.message)) {
    feesApplied = false;
    ({ data, error } = await supabase.rpc("create_walk_in_return", base));
  }
  if (error) {
    throw new Error(
      input.compensation === "REMPLACEMENT" && /Invalid return compensation/i.test(error.message)
        ? "Le remplacement demande la migration 20261001020000 (npx supabase db push)."
        : input.compensation === "DEDUCTION" && /Invalid return compensation/i.test(error.message)
          ? DEDUCTION_MIGRATION
          : offeredPartMessage(error.message),
    );
  }
  const avoirNum = typeof data === "string" ? data : null;
  return {
    avoirNum,
    feesApplied,
    deduction: input.compensation === "DEDUCTION" ? await loadDeduction(supabase, avoirNum) : null,
  };
}

const DEDUCTION_MIGRATION = "Déduire un retour de l’encours demande la migration 20261005010000 (npx supabase db push).";

/** What a « Déduire de l'encours » credit note paid off, and what is left on it. */
export type Deduction = { num: string; amount: number; imputed: number; remaining: number };

export async function loadDeduction(supabase: SupabaseClient, num: string | null): Promise<Deduction | null> {
  if (!num) return null;
  const { data } = await supabase
    .from("credit_notes")
    .select("num,amount,used_amount")
    .eq("num", num)
    .order("created_at", { ascending: false })
    .limit(1);
  const row = data?.[0] as Record<string, unknown> | undefined;
  if (!row) return null;
  const amount = toNumber(row.amount);
  const imputed = toNumber(row.used_amount);
  return { num, amount, imputed, remaining: Math.max(0, Math.round((amount - imputed) * 100) / 100) };
}

/** « 80,00 € déduits de l'encours » / « … , 20,00 € restent en avoir AV-… » for the counter. */
export function deductionMessage(d: Deduction | null): string {
  if (!d) return "Retour déduit de l’encours.";
  if (d.imputed <= 0) return `Le client ne devait plus rien : ${fmtMoney(d.amount)} restent en avoir ${d.num}.`;
  return d.remaining > 0
    ? `${fmtMoney(d.imputed)} déduits de l’encours ; ${fmtMoney(d.remaining)} restent en avoir ${d.num}.`
    : `${fmtMoney(d.imputed)} déduits de l’encours (avoir ${d.num}).`;
}

/* ------------------------------------------------------------------ */
/*  Avoirs as payment: pick a client's open credit notes at checkout.  */
/* ------------------------------------------------------------------ */

export type ClientCredit = {
  id: string;
  num: string;
  remaining: number;
  dueAt: string | null;
};

/** Open, unexpired avoirs of a client, most recent first. */
export async function loadClientCredits(
  supabase: SupabaseClient,
  orgId: string,
  clientId: string,
): Promise<ClientCredit[]> {
  const today = new Date().toISOString().slice(0, 10);
  const { data, error } = await supabase
    .from("credit_notes")
    .select("id,num,amount,used_amount,echeance")
    .eq("organization_id", orgId)
    .eq("client_id", clientId)
    .in("statut", ["EN_COURS", "PARTIEL"])
    .or(`echeance.is.null,echeance.gte.${today}`)
    .order("created_at", { ascending: false })
    .limit(20);
  if (error) throw new Error(error.message);

  return (data ?? [])
    .map((raw) => {
      const row = raw as Record<string, unknown>;
      return {
        id: String(row.id),
        num: String(row.num ?? `AV-${String(row.id).slice(0, 8)}`),
        remaining: Math.max(0, toNumber(row.amount) - toNumber(row.used_amount)),
        dueAt: (row.echeance as string | null) ?? null,
      };
    })
    .filter((c) => c.remaining > 0);
}

export type CreditConsignRow = {
  id: string;
  kind: "avoir" | "consigne";
  createdAt: string;
  num: string;
  client: string;
  reference: string;
  motif: string;
  designation: string;
  amount: number;
  /** Avoir only: amount already consumed / balance left. */
  usedAmount: number;
  remaining: number;
  status: string;
  dueAt: string | null;
  clientId: string | null;
  /** The client is a garage (no particulier profile page). */
  isGarage: boolean;
  /** Origin order (avoir: the returned order; consigne: the sale). */
  orderId: string | null;
};

/** Effective avoir status: an unexhausted avoir past its échéance is EXPIRE. */
function effectiveCreditStatus(statut: string, dueAt: string | null): string {
  if (statut === "UTILISE") return statut;
  if (dueAt && new Date(dueAt).getTime() < Date.now() - 86_400_000) return "EXPIRE";
  return statut;
}

export async function loadCreditsAndConsignments(
  supabase: SupabaseClient,
  orgId: string,
): Promise<CreditConsignRow[]> {
  const [creditsRes, consignRes] = await Promise.all([
    supabase
      .from("credit_notes")
      .select("id,num,created_at,amount,used_amount,statut,echeance,motif,designation,client_id,order_id,clients(name,is_garage),orders!credit_notes_order_id_fkey(ref_demande)")
      .eq("organization_id", orgId)
      .order("created_at", { ascending: false })
      .limit(100),
    supabase
      .from("consignment_entries")
      .select("id,num,created_at,montant,status,echeance,motif,description,client_id,order_id,clients(name,is_garage)")
      .eq("organization_id", orgId)
      .order("created_at", { ascending: false })
      .limit(100),
  ]);

  if (creditsRes.error) throw new Error(creditsRes.error.message);
  if (consignRes.error) throw new Error(consignRes.error.message);

  const rows: CreditConsignRow[] = [];
  for (const raw of creditsRes.data ?? []) {
    const row = raw as Record<string, unknown>;
    const client = first(row.clients as Embedded<Record<string, unknown>>);
    const order = first(row.orders as Embedded<Record<string, unknown>>);
    const amount = toNumber(row.amount);
    const usedAmount = toNumber(row.used_amount);
    const dueAt = (row.echeance as string | null) ?? null;
    rows.push({
      id: String(row.id),
      kind: "avoir",
      createdAt: String(row.created_at ?? ""),
      num: String(row.num ?? `AV-${String(row.id).slice(0, 8)}`),
      client: String(client?.name ?? "Client comptoir"),
      reference: String(order?.ref_demande ?? "-"),
      motif: String(row.motif ?? "Avoir client"),
      designation: String(row.designation ?? "-"),
      amount,
      usedAmount,
      remaining: Math.max(0, amount - usedAmount),
      status: effectiveCreditStatus(String(row.statut ?? "EN_COURS"), dueAt),
      dueAt,
      clientId: (row.client_id as string | null) ?? null,
      isGarage: client?.is_garage === true,
      orderId: (row.order_id as string | null) ?? null,
    });
  }
  for (const raw of consignRes.data ?? []) {
    const row = raw as Record<string, unknown>;
    const client = first(row.clients as Embedded<Record<string, unknown>>);
    rows.push({
      id: String(row.id),
      kind: "consigne",
      createdAt: String(row.created_at ?? ""),
      num: String(row.num ?? `CO-${String(row.id).slice(0, 8)}`),
      client: String(client?.name ?? "Client comptoir"),
      reference: String(row.num ?? "-"),
      motif: String(row.motif ?? "Consigne pieces"),
      designation: String(row.description ?? "-"),
      amount: toNumber(row.montant),
      usedAmount: 0,
      remaining: toNumber(row.montant),
      status: String(row.status ?? "ACTIF"),
      dueAt: (row.echeance as string | null) ?? null,
      clientId: (row.client_id as string | null) ?? null,
      isGarage: client?.is_garage === true,
      orderId: (row.order_id as string | null) ?? null,
    });
  }

  return rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export type DeliveryTourRow = {
  id: string;
  name: string;
  date: string;
  status: string;
  vehicle: string | null;
  lineCount: number;
  pieceCount: number;
};

export async function loadDeliveryTours(
  supabase: SupabaseClient,
  orgId: string,
): Promise<DeliveryTourRow[]> {
  const [toursRes, linesRes] = await Promise.all([
    supabase
      .from("delivery_tours")
      .select("id,name,tour_date,status,vehicle_label")
      .eq("organization_id", orgId)
      .order("tour_date", { ascending: false })
      .limit(100),
    supabase
      .from("order_lines")
      .select("tour_id,quantity")
      .eq("organization_id", orgId)
      .not("tour_id", "is", null),
  ]);

  if (toursRes.error) throw new Error(toursRes.error.message);
  if (linesRes.error) throw new Error(linesRes.error.message);

  const counts = new Map<string, { lines: number; pieces: number }>();
  for (const raw of linesRes.data ?? []) {
    const row = raw as Record<string, unknown>;
    const tourId = String(row.tour_id ?? "");
    if (!tourId) continue;
    const current = counts.get(tourId) ?? { lines: 0, pieces: 0 };
    counts.set(tourId, {
      lines: current.lines + 1,
      pieces: current.pieces + toNumber(row.quantity),
    });
  }

  return (toursRes.data ?? []).map((raw) => {
    const row = raw as Record<string, unknown>;
    const c = counts.get(String(row.id)) ?? { lines: 0, pieces: 0 };
    return {
      id: String(row.id),
      name: String(row.name ?? ""),
      date: String(row.tour_date ?? ""),
      status: String(row.status ?? "PLANIFIEE"),
      vehicle: (row.vehicle_label as string | null) ?? null,
      lineCount: c.lines,
      pieceCount: c.pieces,
    };
  });
}

export type ReportsOverview = {
  orderCount: number;
  revenue: number;
  paid: number;
  outstanding: number;
  returnAmount: number;
  returnCount: number;
  creditAmount: number;
  topSuppliers: { name: string; pieces: number }[];
};

/**
 * Fetch every row of a query by paging through PostgREST's 1000-row cap.
 * `makeQuery` must build a FRESH query for the given range (builders mutate),
 * ordered by a stable column so pages never overlap.
 */
export async function fetchAllPages<T>(
  makeQuery: (
    from: number,
    to: number,
  ) => PromiseLike<{ data: unknown[] | null; error: { message: string } | null }>,
): Promise<T[]> {
  const PAGE = 1000;
  const out: T[] = [];
  for (let page = 0; page < 100; page += 1) {
    const from = page * PAGE;
    const { data, error } = await makeQuery(from, from + PAGE - 1);
    if (error) throw new Error(error.message);
    const rows = (data ?? []) as T[];
    out.push(...rows);
    if (rows.length < PAGE) break;
  }
  return out;
}

export async function loadReportsOverview(
  supabase: SupabaseClient,
  orgId: string,
): Promise<ReportsOverview> {
  // PostgREST silently caps un-paged selects at 1000 rows, which would make
  // every figure here quietly wrong at scale — page through everything.
  const [orders, returns, credits, lines] = await Promise.all([
    fetchAllPages<Record<string, unknown>>((from, to) =>
      supabase
        .from("orders")
        .select("montant_total,montant_paye,solde_restant")
        .eq("organization_id", orgId)
        .eq("devis", false).eq("is_restock", false).is("cancelled_at", null)
        .order("id")
        .range(from, to),
    ),
    fetchAllPages<Record<string, unknown>>((from, to) =>
      supabase
        .from("sales_returns")
        .select("montant")
        .eq("organization_id", orgId)
        .order("id")
        .range(from, to),
    ),
    fetchAllPages<Record<string, unknown>>((from, to) =>
      supabase
        .from("credit_notes")
        .select("amount")
        .eq("organization_id", orgId)
        .order("id")
        .range(from, to),
    ),
    fetchAllPages<Record<string, unknown>>((from, to) =>
      supabase
        .from("order_lines")
        .select("quantity,suppliers(name)")
        .eq("organization_id", orgId)
        .not("supplier_id", "is", null)
        .order("id")
        .range(from, to),
    ),
  ]);

  const supplierCounts = new Map<string, number>();
  for (const row of lines) {
    const supplier = first(row.suppliers as Embedded<Record<string, unknown>>);
    const name = String(supplier?.name ?? "Sans fournisseur");
    supplierCounts.set(name, (supplierCounts.get(name) ?? 0) + toNumber(row.quantity));
  }

  return {
    orderCount: orders.length,
    revenue: orders.reduce((sum, row) => sum + toNumber(row.montant_total), 0),
    paid: orders.reduce((sum, row) => sum + toNumber(row.montant_paye), 0),
    outstanding: orders.reduce((sum, row) => sum + toNumber(row.solde_restant), 0),
    returnCount: returns.length,
    returnAmount: returns.reduce((sum, row) => sum + toNumber(row.montant), 0),
    creditAmount: credits.reduce((sum, row) => sum + toNumber(row.amount), 0),
    topSuppliers: [...supplierCounts.entries()]
      .map(([name, pieces]) => ({ name, pieces }))
      .sort((a, b) => b.pieces - a.pieces)
      .slice(0, 5),
  };
}

export type OrganizationSettings = {
  id: string;
  name: string;
  phone: string | null;
  address: string | null;
  city: string | null;
  plan: string | null;
  subscriptionStatus: string;
  seatLimit: number;
  /* Identité légale & facturation */
  legalName: string | null;
  legalForm: string | null;
  siret: string | null;
  tvaIntra: string | null;
  rcs: string | null;
  capital: string | null;
  iban: string | null;
  bic: string | null;
  /** Default VAT rate (%) applied to lines without their own rate. */
  tvaRate: number;
  invoicePrefix: string;
  invoiceFooter: string | null;
  paymentTermsText: string | null;
  /* SMS aux clients — null = texte par défaut (lib/sms.ts) */
  smsHoraires: string | null;
  smsReadyTemplate: string | null;
  smsPartialTemplate: string | null;
  logoUrl: string | null;
};

export async function loadOrganizationSettings(
  supabase: SupabaseClient,
  orgId: string,
): Promise<OrganizationSettings> {
  const columns =
    "id,name,phone,address,city,plan,subscription_status,seat_limit," +
    "legal_name,legal_form,siret,tva_intra,rcs,capital,iban,bic,tva_rate,invoice_prefix,invoice_footer,payment_terms_text,logo_url";
  const smsColumns = ",sms_horaires,sms_ready_template,sms_partial_template";
  const fetchProfile = (cols: string) =>
    supabase.from("organizations").select(cols).eq("id", orgId).single();
  let res = await fetchProfile(columns + smsColumns);
  if (res.error && /sms_/.test(res.error.message)) {
    // Migration 20260918010000 not applied yet: same profile, default SMS wording.
    res = await fetchProfile(columns);
  }
  const { data, error } = res;

  if (error) throw new Error(error.message);
  const row = data as unknown as Record<string, unknown>;
  const s = (v: unknown): string | null => (v == null || v === "" ? null : String(v));
  return {
    id: String(row.id),
    name: String(row.name ?? ""),
    phone: s(row.phone),
    address: s(row.address),
    city: s(row.city),
    plan: s(row.plan),
    subscriptionStatus: String(row.subscription_status ?? "active"),
    seatLimit: toNumber(row.seat_limit),
    legalName: s(row.legal_name),
    legalForm: s(row.legal_form),
    siret: s(row.siret),
    tvaIntra: s(row.tva_intra),
    rcs: s(row.rcs),
    capital: s(row.capital),
    iban: s(row.iban),
    bic: s(row.bic),
    tvaRate: row.tva_rate == null ? 20 : toNumber(row.tva_rate),
    invoicePrefix: String(row.invoice_prefix ?? "FA"),
    invoiceFooter: s(row.invoice_footer),
    paymentTermsText: s(row.payment_terms_text),
    smsHoraires: s(row.sms_horaires),
    smsReadyTemplate: s(row.sms_ready_template),
    smsPartialTemplate: s(row.sms_partial_template),
    logoUrl: s(row.logo_url),
  };
}

/** Full organisation profile (identity + legal + invoicing). ADMIN only. */
export async function updateOrganizationProfile(
  supabase: SupabaseClient,
  input: Omit<OrganizationSettings, "id" | "plan" | "subscriptionStatus" | "seatLimit" | "logoUrl">,
): Promise<void> {
  const { error } = await supabase.rpc("update_organization_profile", {
    p: {
      name: input.name,
      phone: input.phone ?? "",
      address: input.address ?? "",
      city: input.city ?? "",
      legal_name: input.legalName ?? "",
      legal_form: input.legalForm ?? "",
      siret: input.siret ?? "",
      tva_intra: input.tvaIntra ?? "",
      rcs: input.rcs ?? "",
      capital: input.capital ?? "",
      iban: input.iban ?? "",
      bic: input.bic ?? "",
      tva_rate: input.tvaRate,
      invoice_prefix: input.invoicePrefix,
      invoice_footer: input.invoiceFooter ?? "",
      payment_terms_text: input.paymentTermsText ?? "",
      sms_horaires: input.smsHoraires ?? "",
      sms_ready_template: input.smsReadyTemplate ?? "",
      sms_partial_template: input.smsPartialTemplate ?? "",
    },
  });
  if (error) throw new Error(error.message);
}

export async function updateOrganizationSettings(
  supabase: SupabaseClient,
  _orgId: string,
  input: Pick<OrganizationSettings, "name" | "phone" | "address" | "city">,
): Promise<void> {
  const { error } = await supabase.rpc("update_organization_settings", {
    p_name: input.name,
    p_phone: input.phone ?? "",
    p_address: input.address ?? "",
    p_city: input.city ?? "",
  });
  if (error) throw new Error(error.message);
}
