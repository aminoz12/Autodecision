/**
 * SERVER ONLY — how many SMS a magasin may still send today (service-role
 * client: the ledger is read across magasins for the platform cap).
 *
 * Shared by /api/send-sms and the after-sales queue (lib/sms-queue.ts) so the
 * two paths apply the same limits (audit 2026-12-09):
 *   - per magasin and per 24 h: SMS_DAILY_CAP (300 subscribed, 30 in trial,
 *     0 when the subscription is over);
 *   - for the whole platform: SMS_PLATFORM_DAILY_CAP (default 3000), so a
 *     wave of new trial magasins can't drain the Twilio account.
 * Counts use `sent_at` (a queued row is created days before it goes out).
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { SMS_DAILY_CAP, smsDailyCap } from "@/lib/sms";

const PLATFORM_DAILY_CAP_DEFAULT = 3000;

export type SmsQuota =
  | { ok: true; left: number }
  | { ok: false; reason: "INACTIVE" | "MAGASIN" | "PLATFORM"; message: string };

export async function smsQuota(admin: SupabaseClient, orgId: string, now: Date = new Date()): Promise<SmsQuota> {
  const dayAgo = new Date(now.getTime() - 86_400_000).toISOString();
  const [orgRes, mineRes, allRes] = await Promise.all([
    admin.from("organizations").select("subscription_status, trial_ends_at").eq("id", orgId).maybeSingle(),
    admin
      .from("sms_notifications")
      .select("id", { count: "exact", head: true })
      .eq("organization_id", orgId)
      .eq("status", "ENVOYE")
      .gte("sent_at", dayAgo),
    admin.from("sms_notifications").select("id", { count: "exact", head: true }).eq("status", "ENVOYE").gte("sent_at", dayAgo),
  ]);
  for (const r of [orgRes, mineRes, allRes]) if (r.error) throw new Error(r.error.message);

  const cap = smsDailyCap(orgRes.data as { subscription_status?: string | null; trial_ends_at?: string | null } | null, now);
  if (cap === 0) {
    return { ok: false, reason: "INACTIVE", message: "Abonnement inactif : les SMS sont suspendus pour ce magasin." };
  }
  const mine = mineRes.count ?? 0;
  if (mine >= cap) {
    return {
      ok: false,
      reason: "MAGASIN",
      message:
        cap === SMS_DAILY_CAP.trial
          ? `Quota de la période d'essai atteint (${cap} SMS par jour) : il passe à ${SMS_DAILY_CAP.active} avec l'abonnement.`
          : "Quota quotidien de SMS atteint pour ce magasin.",
    };
  }
  const platformCap = Number(process.env.SMS_PLATFORM_DAILY_CAP) || PLATFORM_DAILY_CAP_DEFAULT;
  if ((allRes.count ?? 0) >= platformCap) {
    return { ok: false, reason: "PLATFORM", message: "Envoi de SMS momentanément suspendu : plafond de la plateforme atteint." };
  }
  return { ok: true, left: cap - mine };
}
