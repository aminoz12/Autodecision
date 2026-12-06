import type { SupabaseClient } from "@supabase/supabase-js";

/*
 * « À réintégrer pour le stock » (2026-11-13): the pense-bête of parts to put
 * back in stock. The cashier notes a reference so it is not forgotten, and
 * ticks it once the part is back. Nothing else: no stock movement, no order.
 */

export type StockReminder = {
  id: string;
  reference: string;
  designation: string | null;
  quantity: number;
  note: string | null;
  createdAt: string;
  /** Who noted it (display name), when known. */
  createdBy: string | null;
  doneAt: string | null;
};

const MIGRATION_HINT = "Le pense-bête des pièces à remettre en stock demande la migration 20261113010000 (npx supabase db push).";

function missing(message: string): boolean {
  return /stock_reminders|schema cache/i.test(message);
}

/** Open reminders first (newest on top), then — when asked — the ones ticked in the last 30 days. */
export async function loadStockReminders(
  supabase: SupabaseClient,
  orgId: string,
  opts: { includeDone?: boolean } = {},
): Promise<StockReminder[]> {
  let q = supabase
    .from("stock_reminders")
    .select("id,reference,designation,quantity,note,created_at,created_by,done_at")
    .eq("organization_id", orgId)
    .order("done_at", { ascending: true, nullsFirst: true })
    .order("created_at", { ascending: false })
    .limit(500);
  if (opts.includeDone) {
    const since = new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString();
    q = q.or(`done_at.is.null,done_at.gte.${since}`);
  } else {
    q = q.is("done_at", null);
  }
  const { data, error } = await q;
  if (error) throw new Error(missing(error.message) ? MIGRATION_HINT : error.message);
  const rows = (data ?? []) as Record<string, unknown>[];

  // Names of those who noted the parts, one lookup.
  const ids = [...new Set(rows.map((r) => r.created_by).filter((v): v is string => typeof v === "string" && v.length > 0))];
  const names = new Map<string, string>();
  if (ids.length > 0) {
    const { data: profiles } = await supabase.from("profiles").select("user_id,display_name").in("user_id", ids);
    for (const p of (profiles ?? []) as { user_id: string; display_name: string | null }[]) {
      const name = (p.display_name ?? "").trim();
      if (name) names.set(String(p.user_id), name);
    }
  }

  return rows.map((r) => ({
    id: String(r.id),
    reference: String(r.reference ?? ""),
    designation: (r.designation as string | null) || null,
    quantity: Number(r.quantity ?? 1),
    note: (r.note as string | null) || null,
    createdAt: String(r.created_at ?? ""),
    createdBy: names.get(String(r.created_by ?? "")) ?? null,
    doneAt: (r.done_at as string | null) ?? null,
  }));
}

export async function addStockReminder(
  supabase: SupabaseClient,
  orgId: string,
  input: { reference: string; designation?: string; quantity?: number; note?: string },
): Promise<void> {
  const reference = input.reference.trim().toUpperCase();
  if (!reference) throw new Error("Indiquez la référence de la pièce.");
  const { error } = await supabase.from("stock_reminders").insert({
    organization_id: orgId,
    reference,
    designation: input.designation?.trim() || null,
    quantity: Math.max(1, Math.round(input.quantity ?? 1)),
    note: input.note?.trim() || null,
  });
  if (error) throw new Error(missing(error.message) ? MIGRATION_HINT : error.message);
}

/** « Remise en stock » (done) — or back to the list (undone). */
export async function setStockReminderDone(supabase: SupabaseClient, id: string, done: boolean): Promise<void> {
  const { error } = await supabase
    .from("stock_reminders")
    .update(done ? { done_at: new Date().toISOString() } : { done_at: null, done_by: null })
    .eq("id", id);
  if (error) throw new Error(missing(error.message) ? MIGRATION_HINT : error.message);
}

export async function deleteStockReminder(supabase: SupabaseClient, id: string): Promise<void> {
  const { error } = await supabase.from("stock_reminders").delete().eq("id", id);
  if (error) throw new Error(missing(error.message) ? MIGRATION_HINT : error.message);
}

/** The counter next to the menu entry: references still to put back in stock. Zero on a database before the migration. */
export async function countStockReminders(supabase: SupabaseClient, orgId: string): Promise<number> {
  const { count, error } = await supabase
    .from("stock_reminders")
    .select("id", { count: "exact", head: true })
    .eq("organization_id", orgId)
    .is("done_at", null);
  if (error) {
    if (missing(error.message)) return 0;
    throw new Error(error.message);
  }
  return count ?? 0;
}

/** Window event (detail = count) the page fires so the menu counter follows it at once. */
export const REMINDER_COUNT_EVENT = "stock-reminders-count";
