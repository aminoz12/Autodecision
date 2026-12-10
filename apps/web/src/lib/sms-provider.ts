/**
 * SERVER ONLY (reads the Twilio secrets) — import from route handlers, never
 * from a client component.
 *
 * One place that talks to Twilio, shared by /api/send-sms (manual « commande
 * prête ») and the after-sales queue (lib/sms-queue.ts).
 *
 *   TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM  — SMS (a number, or a
 *     Messaging Service SID starting with "MG").
 *   TWILIO_WHATSAPP_FROM — optional WhatsApp sender ("+14155238886"). Without
 *     it a WHATSAPP message goes out as a plain SMS. Business-initiated
 *     WhatsApp messages must match a template approved in the Twilio console.
 *
 * Without the Twilio variables nothing leaves the building: { simulated: true }.
 *
 * Platform guard (audit 2026-12-09), applied to every message before Twilio:
 *   - French mobiles only; SMS_EXTRA_PREFIXES (e.g. "+262,+590") opens more;
 *   - no link to another site than the app (NEXT_PUBLIC_APP_URL) or the
 *     hosts listed in SMS_ALLOWED_HOSTS.
 */
import { externalLinksIn, smsDestinationAllowed } from "@/lib/sms";
export type SendResult =
  | { ok: true; simulated: boolean; channel: "SMS" | "WHATSAPP" }
  | { ok: false; status: number; detail: string; code?: number | null };

/**
 * What a refusal means for the magasin: the NUMBER is wrong (fix the client
 * file), the client opted OUT (nothing to do), or the PROVIDER itself failed
 * (configuration, balance, outage). Codes: twilio.com/docs/api/errors.
 */
export type RefusalKind = "NUMBER" | "OPTOUT" | "CONTENT" | "PROVIDER";

/** Refusals decided here, before Twilio (codes outside Twilio's range). */
export const BLOCKED_DESTINATION = 90001;
export const BLOCKED_LINK = 90002;

export function explainRefusal(code: number | null | undefined): { kind: RefusalKind; message: string } {
  switch (code) {
    case BLOCKED_DESTINATION:
      return { kind: "NUMBER", message: "Les SMS ne partent que vers les mobiles français (06 ou 07)." };
    case BLOCKED_LINK:
      return {
        kind: "CONTENT",
        message: "SMS bloqué : le texte contient un lien vers un autre site. Retirez-le du modèle dans Paramètres → SMS.",
      };
    case 21211: // Invalid 'To' Phone Number
    case 21217: // Phone number does not appear to be valid
      return { kind: "NUMBER", message: "Numéro de téléphone invalide pour le fournisseur SMS." };
    case 21614: // 'To' number is not a valid mobile number
    case 21635: // 'To' number cannot be a landline
      return { kind: "NUMBER", message: "Numéro fixe ou non mobile : le fournisseur SMS refuse l'envoi." };
    case 21610: // the customer has replied with STOP
      return { kind: "OPTOUT", message: "Ce numéro a demandé l'arrêt des SMS (STOP)." };
    case 21408: // Permission to send an SMS has not been enabled for the region
      return { kind: "PROVIDER", message: "L'envoi de SMS vers ce pays n'est pas activé chez le fournisseur." };
    default:
      return { kind: "PROVIDER", message: "" };
  }
}

const list = (v: string | undefined) =>
  (v ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);

function hostOf(url: string | undefined): string | null {
  try {
    return url ? new URL(url).host : null;
  } catch {
    return null;
  }
}

/** The refusal for a message the platform will not relay, or null when it may go. */
function guardMessage(to: string, body: string, allowHosts: string[]): SendResult | null {
  if (!smsDestinationAllowed(to, list(process.env.SMS_EXTRA_PREFIXES))) {
    return { ok: false, status: 403, detail: "destination hors France", code: BLOCKED_DESTINATION };
  }
  const hosts = [
    "autodecision.pro",
    hostOf(process.env.NEXT_PUBLIC_APP_URL),
    ...list(process.env.SMS_ALLOWED_HOSTS),
    ...allowHosts,
  ].filter((h): h is string => Boolean(h));
  const links = externalLinksIn(body, hosts);
  if (links.length > 0) {
    return { ok: false, status: 403, detail: `lien vers ${links.join(", ")}`, code: BLOCKED_LINK };
  }
  return null;
}

export function smsProviderConfigured(): boolean {
  return Boolean(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_FROM);
}

export async function sendTextMessage(input: {
  /** E.164, e.g. +33612345678. */
  to: string;
  body: string;
  channel?: "SMS" | "WHATSAPP";
  /** Public (signed) image URL — WhatsApp only. */
  mediaUrl?: string | null;
  /** Hosts the message may link to, besides the app's own (the queue's origin). */
  allowHosts?: string[];
}): Promise<SendResult> {
  const blocked = guardMessage(input.to, input.body, input.allowHosts ?? []);
  if (blocked) return blocked;
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  const from = process.env.TWILIO_FROM;
  const whatsappFrom = (process.env.TWILIO_WHATSAPP_FROM ?? "").trim();
  if (!sid || !token || !from) return { ok: true, simulated: true, channel: "SMS" };

  const viaWhatsapp = input.channel === "WHATSAPP" && whatsappFrom !== "";
  const params = new URLSearchParams({ Body: input.body });
  if (viaWhatsapp) {
    params.set("To", `whatsapp:${input.to}`);
    params.set("From", whatsappFrom.startsWith("whatsapp:") ? whatsappFrom : `whatsapp:${whatsappFrom}`);
    if (input.mediaUrl) params.set("MediaUrl", input.mediaUrl);
  } else {
    params.set("To", input.to);
    // A Messaging Service (MG...) picks the sender itself; otherwise a number / sender ID.
    if (from.startsWith("MG")) params.set("MessagingServiceSid", from);
    else params.set("From", from);
  }

  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
    method: "POST",
    headers: {
      Authorization: "Basic " + Buffer.from(`${sid}:${token}`).toString("base64"),
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: params.toString(),
  });
  if (res.ok) return { ok: true, simulated: false, channel: viaWhatsapp ? "WHATSAPP" : "SMS" };

  const raw = await res.text().catch(() => "");
  let detail = "";
  let code: number | null = null;
  try {
    const parsed = JSON.parse(raw) as { message?: string; code?: number };
    code = typeof parsed.code === "number" ? parsed.code : null;
    detail = [code ? `code ${code}` : "", parsed.message ?? ""].filter(Boolean).join(", ");
  } catch {
    detail = raw.slice(0, 200);
  }
  console.error("sms-provider: refused", res.status, raw);
  return { ok: false, status: res.status, detail, code };
}
