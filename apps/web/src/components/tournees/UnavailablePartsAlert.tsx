"use client";

import { ChevronLeft, ChevronRight, Siren, Truck, UserCheck, UserRound, X } from "lucide-react";
import { usePathname, useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAuth } from "@/components/providers/AuthProvider";
import { useNotifications } from "@/components/providers/NotificationsProvider";
import {
  KIND_LABEL,
  OPEN_TOUR_LINE_EVENT,
  alertTime,
  alertToPopUp,
  alertsSummary,
  claimUnavailableLine,
  loadUnavailableAlerts,
  tourLineHref,
  type OpenTourLineDetail,
  type UnavailableAlert,
} from "@/lib/data/unavailable-alerts";
import { createClient } from "@/lib/supabase/client";

/*
 * « Alerte livreur — Pièce indisponible » on every staff page (2026-12-11,
 * user's mockup): a red banner while parts wait to be ordered elsewhere, and a
 * popup that opens by itself once per new report. See lib/data/unavailable-alerts.ts.
 */

const REFRESH_MS = 30_000;
const SEEN_KEY = "ua-seen";

function readSeen(): Set<string> {
  try {
    return new Set(JSON.parse(sessionStorage.getItem(SEEN_KEY) ?? "[]") as string[]);
  } catch {
    return new Set();
  }
}

function writeSeen(seen: Set<string>) {
  try {
    sessionStorage.setItem(SEEN_KEY, JSON.stringify([...seen].slice(-200)));
  } catch {
    // Storage blocked: the popup may show again after a reload, nothing worse.
  }
}

export function UnavailablePartsAlert() {
  const { user, profile } = useAuth();
  const orgId = profile?.organization_id ?? null;
  const supabase = useMemo(() => createClient(), []);
  const router = useRouter();
  const pathname = usePathname();
  const feed = useNotifications();
  const [alerts, setAlerts] = useState<UnavailableAlert[] | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);

  const refresh = useCallback(async () => {
    if (!orgId) return;
    const mine = ++seq.current;
    try {
      const next = await loadUnavailableAlerts(supabase);
      if (seq.current !== mine) return;
      setAlerts(next);
      // A new report opens the popup by itself, once per tab.
      const seen = readSeen();
      const pop = next ? alertToPopUp(next, seen) : null;
      if (pop) {
        seen.add(pop.lineId);
        writeSeen(seen);
        setOpenId((cur) => cur ?? pop.lineId);
      }
    } catch {
      // Keep the last list: a failed poll must never hide an alert.
    }
  }, [supabase, orgId]);

  useEffect(() => {
    void refresh();
    const poll = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, REFRESH_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(poll);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refresh]);

  // The report also lands as a notification (realtime): no need to wait for the poll.
  const lastReport = feed?.items.find((n) => n.type === "SUPPLIER_PART_UNAVAILABLE")?.id ?? null;
  useEffect(() => {
    if (lastReport) void refresh();
  }, [lastReport, refresh]);

  if (!alerts || alerts.length === 0) return null;

  const summary = alertsSummary(alerts);
  const index = alerts.findIndex((a) => a.lineId === openId);
  const current = index >= 0 ? alerts[index] : null;
  const close = () => {
    setOpenId(null);
    setError(null);
  };

  const claim = async (a: UnavailableAlert) => {
    setBusy(true);
    setError(null);
    try {
      await claimUnavailableLine(supabase, a.lineId);
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      void refresh();
    } finally {
      setBusy(false);
    }
  };

  // The line opens on the Tournées board, where « Changer de fournisseur » is.
  const goToTour = (a: UnavailableAlert) => {
    close();
    if (pathname === "/dashboard/tournees") {
      window.dispatchEvent(
        new CustomEvent<OpenTourLineDetail>(OPEN_TOUR_LINE_EVENT, { detail: { date: a.tourDate, lineId: a.lineId } }),
      );
    } else {
      router.push(tourLineHref(a));
    }
  };

  const step = (delta: number) => {
    const next = alerts[(index + delta + alerts.length) % alerts.length];
    setError(null);
    setOpenId(next.lineId);
  };

  return (
    <>
      <div className="ua-banner inv-noprint" role="status">
        <span className="ua-banner-dot" aria-hidden />
        <strong className="ua-banner-title">{summary.title}</strong>
        <span className="ua-banner-sep" aria-hidden />
        <span className="ua-banner-status">{summary.status}</span>
        <button
          type="button"
          className="ua-banner-btn"
          onClick={() => setOpenId((alerts.find((a) => !a.claimedById) ?? alerts[0]).lineId)}
        >
          Voir l&apos;alerte
        </button>
      </div>

      {current && (
        <div className="ga-modal-overlay" onClick={close}>
          <div
            className="ga-modal ua-modal"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="ua-title"
            onClick={(e) => e.stopPropagation()}
          >
            <button type="button" className="ga-modal-close ua-close" onClick={close} aria-label="Fermer">
              <X className="h-4 w-4" />
            </button>
            <div className="ua-eyebrow">
              <Siren aria-hidden />
              Alerte livreur
            </div>
            <h2 className="ua-title" id="ua-title">
              Pièce indisponible
              <span>À recommander ailleurs</span>
            </h2>
            <p className="ua-sub">
              Le livreur a signalé cette référence indisponible
              {current.supplier ? (
                <>
                  {" "}
                  chez <strong>{current.supplier}</strong>
                </>
              ) : null}
              .
            </p>

            <div className="ua-card">
              <div className="ua-card-head">
                <span className="ua-ref">{current.reference}</span>
                <span className={`ua-kind ua-kind--${current.kind.toLowerCase()}`}>{KIND_LABEL[current.kind]}</span>
              </div>
              <div className="ua-des">
                {current.designation}
                {current.quantity > 1 ? ` × ${current.quantity}` : ""}
              </div>
              {current.referenceCommande && <div className="ua-supref">Réf. fournisseur : {current.referenceCommande}</div>}
              <div className="ua-meta">
                <span>
                  Signalé par {current.reportedBy ?? "le livreur"}
                  {current.reportedAt ? ` à ${alertTime(current.reportedAt)}` : ""}
                </span>
                <span>Vendeur concerné : {current.vendeur ?? "—"}</span>
              </div>
              <div className="ua-order">
                Commande {current.orderRef}
                {current.client ? ` · ${current.client}` : ""}
                {current.tourName ? ` · ${current.tourName}` : ""}
              </div>
            </div>

            {current.claimedById ? (
              <div className="ua-claim ua-claim--on">
                <UserCheck aria-hidden />
                Prise en charge par {current.claimedById === user?.id ? "vous" : current.claimedBy ?? "un collègue"}
                {current.claimedAt ? ` à ${alertTime(current.claimedAt)}` : ""}
              </div>
            ) : (
              <div className="ua-claim">
                <UserRound aria-hidden />À prendre en charge
              </div>
            )}
            {error && <p className="ua-error">{error}</p>}

            <div className="ua-actions">
              {current.claimedById ? (
                <button type="button" className="od-btn od-btn--primary" onClick={() => goToTour(current)}>
                  <Truck className="h-4 w-4" /> Recommander ailleurs
                </button>
              ) : (
                <button type="button" className="od-btn od-btn--primary" disabled={busy} onClick={() => void claim(current)}>
                  <UserCheck className="h-4 w-4" /> Je prends en charge
                </button>
              )}
              <button type="button" className="od-btn od-btn--ghost" onClick={() => goToTour(current)}>
                Voir la tournée
              </button>
            </div>

            {alerts.length > 1 && (
              <div className="ua-nav">
                <button type="button" className="ua-nav-btn" onClick={() => step(-1)} aria-label="Alerte précédente">
                  <ChevronLeft className="h-4 w-4" />
                </button>
                <span>
                  Alerte {index + 1} / {alerts.length}
                </span>
                <button type="button" className="ua-nav-btn" onClick={() => step(1)} aria-label="Alerte suivante">
                  <ChevronRight className="h-4 w-4" />
                </button>
              </div>
            )}
            <p className="ua-foot">L&apos;alerte reste active jusqu&apos;à confirmation d&apos;une nouvelle commande.</p>
          </div>
        </div>
      )}
    </>
  );
}
