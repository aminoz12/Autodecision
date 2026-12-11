"use client";

import { Ban, CheckCircle2, Clock3, Hourglass, Loader2, Truck, X } from "lucide-react";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAuth } from "@/components/providers/AuthProvider";
import { useNotifications } from "@/components/providers/NotificationsProvider";
import {
  answerEarlyDeparture,
  hhmm,
  loadTourReturns,
  markTourArrived,
  reminderAt,
  returnPhase,
  tourPartsHref,
  type EarlyRequest,
  type ReturningTour,
  type TourReturns,
} from "@/lib/data/tour-return";
import { createClient } from "@/lib/supabase/client";

/*
 * « Magasin · après le départ » (2026-12-11, user's mockup): the counter is
 * told as soon as the livreur declares « Je rentre au magasin » — a purple
 * banner on every staff page, the « Départ signalé » card (popup, and inline
 * on the Tournées grid), a reminder 5 minutes before the estimated arrival —
 * and answers his « départ anticipé » requests. See lib/data/tour-return.ts.
 */

const REFRESH_MS = 30_000;
const NOTIFY_TYPES = new Set(["SUPPLIER_TOUR_DONE", "TOUR_EARLY_DEPARTURE"]);

/** Live tour returns of the magasin; null while the database does not have them. */
function useTourReturns(onData?: (data: TourReturns) => void) {
  const { profile } = useAuth();
  const orgId = profile?.organization_id ?? null;
  const supabase = useMemo(() => createClient(), []);
  const feed = useNotifications();
  const [data, setData] = useState<TourReturns | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const seq = useRef(0);
  const onDataRef = useRef(onData);
  useEffect(() => {
    onDataRef.current = onData;
  }, [onData]);

  const refresh = useCallback(async () => {
    if (!orgId) return;
    const mine = ++seq.current;
    try {
      const next = await loadTourReturns(supabase);
      if (seq.current !== mine) return;
      setData(next);
      if (next) onDataRef.current?.(next);
    } catch {
      // Keep the last state: a failed poll must not hide a livreur on his way.
    }
  }, [supabase, orgId]);

  // The clock of the reminder (« arrive dans moins de 5 min »).
  useEffect(() => {
    const clock = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(clock);
  }, []);

  useEffect(() => {
    const first = window.setTimeout(() => void refresh(), 0);
    const poll = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, REFRESH_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(poll);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refresh]);

  // A departure or a request lands as a notification (realtime): no need to wait for the poll.
  const last = feed?.items.find((n) => NOTIFY_TYPES.has(n.type))?.id ?? null;
  useEffect(() => {
    if (!last) return;
    const t = window.setTimeout(() => void refresh(), 0);
    return () => window.clearTimeout(t);
  }, [last, refresh]);

  return { data, now, refresh, supabase };
}

function readSet(key: string): Set<string> {
  try {
    return new Set(JSON.parse(sessionStorage.getItem(key) ?? "[]") as string[]);
  } catch {
    return new Set();
  }
}

function addToSet(key: string, value: string): boolean {
  const set = readSet(key);
  if (set.has(value)) return false;
  set.add(value);
  try {
    sessionStorage.setItem(key, JSON.stringify([...set].slice(-100)));
  } catch {
    // Storage blocked: the popup may show again after a reload.
  }
  return true;
}

/* ------------------------------------------------------------------ */
/*  The card                                                          */
/* ------------------------------------------------------------------ */

export function TourReturnCard({
  tour,
  now,
  busy,
  onParts,
  onArrived,
}: {
  tour: ReturningTour;
  now: number;
  busy: boolean;
  onParts: () => void;
  onArrived: () => void;
}) {
  const phase = returnPhase(tour, now);
  return (
    <div className="tr-card">
      <div className="tr-head">
        <span className="tr-icon" aria-hidden>
          <Truck />
        </span>
        <div>
          <p className="tr-eyebrow">Départ signalé</p>
          <h3 className="tr-title">{tour.livreur} revient au magasin</h3>
          <p className="tr-sub">{tour.tourName}</p>
        </div>
      </div>
      <div className="tr-times">
        <div>
          <span>Départ déclaré</span>
          <strong>{hhmm(tour.departedAt)}</strong>
        </div>
        <div className="tr-times-eta">
          <span>Arrivée estimée</span>
          <strong>{hhmm(tour.eta)}</strong>
        </div>
      </div>
      <div className="tr-chips">
        <span className="tr-chip tr-chip--ok">
          <CheckCircle2 aria-hidden /> {tour.picked} référence{tour.picked > 1 ? "s" : ""} récupérée{tour.picked > 1 ? "s" : ""}
        </span>
        {tour.unavailable > 0 ? (
          <span className="tr-chip tr-chip--ko">
            <Ban aria-hidden /> {tour.unavailable} indispo{tour.unavailable > 1 ? "s" : ""} à traiter
          </span>
        ) : (
          <span className="tr-chip tr-chip--ok">Aucune indispo</span>
        )}
      </div>
      <div className={`tr-remind tr-remind--${phase.toLowerCase()}`}>
        <Clock3 aria-hidden />
        <div>
          <strong>
            {phase === "EN_ROUTE"
              ? `Rappel à ${hhmm(reminderAt(tour))}`
              : phase === "IMMINENT"
                ? `${tour.livreur} arrive dans moins de 5 min`
                : "Arrivée estimée dépassée"}
          </strong>
          <span>
            {phase === "EN_ROUTE"
              ? "Arrivée estimée dans 5 min : préparez la réception."
              : phase === "IMMINENT"
                ? "Préparez la réception des pièces."
                : "Il devrait être là : marquez son arrivée dès qu'il passe la porte."}
          </span>
        </div>
      </div>
      <button type="button" className="od-btn od-btn--primary tr-parts" onClick={onParts}>
        Voir les pièces de la tournée
      </button>
      <div className="tr-foot">
        <span>Le magasin est prévenu dès la déclaration de départ.</span>
        <button type="button" className="tr-arrived" disabled={busy} onClick={onArrived}>
          {busy ? <Loader2 className="h-4 w-4 nc-spin" /> : <CheckCircle2 className="h-4 w-4" />} Arrivé au magasin
        </button>
      </div>
    </div>
  );
}

function EarlyRequestBar({
  request,
  busy,
  onAnswer,
}: {
  request: EarlyRequest;
  busy: boolean;
  onAnswer: (allow: boolean) => void;
}) {
  return (
    <div className="tr-banner tr-banner--ask inv-noprint" role="status">
      <Hourglass className="tr-banner-icon" aria-hidden />
      <span className="tr-banner-text">
        <strong>{request.livreur} demande à rentrer avant le cutoff</strong>
        {request.cutoffAt ? ` (${hhmm(request.cutoffAt)})` : ""} · {request.tourName} · {request.picked} récupérée
        {request.picked > 1 ? "s" : ""}
        {request.pending > 0 ? `, ${request.pending} à traiter` : ""}
      </span>
      <span className="tr-banner-actions">
        <button type="button" className="tr-banner-btn tr-banner-btn--ok" disabled={busy} onClick={() => onAnswer(true)}>
          Autoriser
        </button>
        <button type="button" className="tr-banner-btn" disabled={busy} onClick={() => onAnswer(false)}>
          Refuser
        </button>
      </span>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  Every staff page: banners + popup                                 */
/* ------------------------------------------------------------------ */

export function TourReturnAlert() {
  const router = useRouter();
  const [openId, setOpenId] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // The popup opens by itself once per departure, and once when the reminder is due.
  const onData = useCallback((d: TourReturns) => {
    const t = Date.now();
    for (const r of d.returning) {
      const key = `${r.tourId}:${r.departedAt}`;
      const due = returnPhase(r, t) !== "EN_ROUTE";
      const fresh = addToSet("tr-seen", key);
      // First seen when the arrival is already near: one popup, not two.
      if (fresh && due) addToSet("tr-reminded", key);
      if (fresh || (due && addToSet("tr-reminded", key))) {
        setOpenId((cur) => cur ?? r.tourId);
        break;
      }
    }
  }, []);
  const { data, now, refresh, supabase } = useTourReturns(onData);

  if (!data || (data.returning.length === 0 && data.requests.length === 0)) return null;
  const current = data.returning.find((r) => r.tourId === openId) ?? null;

  const run = async (key: string, fn: () => Promise<void>) => {
    setBusy(key);
    setError(null);
    try {
      await fn();
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      {data.requests.map((r) => (
        <EarlyRequestBar
          key={r.tourId}
          request={r}
          busy={busy === r.tourId}
          onAnswer={(allow) => void run(r.tourId, () => answerEarlyDeparture(supabase, r.tourId, allow))}
        />
      ))}
      {data.returning.map((r) => {
        const phase = returnPhase(r, now);
        return (
          <div key={r.tourId} className={`tr-banner inv-noprint${phase !== "EN_ROUTE" ? " tr-banner--soon" : ""}`} role="status">
            <Truck className="tr-banner-icon" aria-hidden />
            <span className="tr-banner-text">
              <strong>
                {phase === "EN_ROUTE"
                  ? `${r.livreur} est en route vers le magasin`
                  : phase === "IMMINENT"
                    ? `${r.livreur} arrive dans moins de 5 min : préparez la réception`
                    : `${r.livreur} devrait être arrivé`}
              </strong>{" "}
              · {r.tourName} · arrivée estimée {hhmm(r.eta)}
            </span>
            <button type="button" className="tr-banner-btn" onClick={() => setOpenId(r.tourId)}>
              Voir
            </button>
          </div>
        );
      })}
      {error && !current && <div className="nc-error tr-error">{error}</div>}

      {current && (
        <div className="ga-modal-overlay" onClick={() => setOpenId(null)}>
          <div
            className="ga-modal tr-modal"
            role="dialog"
            aria-modal="true"
            aria-label={`${current.livreur} revient au magasin`}
            onClick={(e) => e.stopPropagation()}
          >
            <button type="button" className="ga-modal-close tr-close" onClick={() => setOpenId(null)} aria-label="Fermer">
              <X className="h-4 w-4" />
            </button>
            <TourReturnCard
              tour={current}
              now={now}
              busy={busy === current.tourId}
              onParts={() => {
                setOpenId(null);
                router.push(tourPartsHref(current.tourName));
              }}
              onArrived={() =>
                void run(current.tourId, async () => {
                  await markTourArrived(supabase, current.tourId);
                  setOpenId(null);
                })
              }
            />
            {error && <p className="ua-error">{error}</p>}
          </div>
        </div>
      )}
    </>
  );
}

/* ------------------------------------------------------------------ */
/*  Tournées grid: the same card, inline                              */
/* ------------------------------------------------------------------ */

export function TourReturnPanel() {
  const router = useRouter();
  const { data, now, refresh, supabase } = useTourReturns();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (!data || data.returning.length === 0) return null;

  const arrived = async (tourId: string) => {
    setBusy(tourId);
    setError(null);
    try {
      await markTourArrived(supabase, tourId);
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="tr-panel" aria-label="Réception des tournées">
      {data.returning.map((r) => (
        <TourReturnCard
          key={r.tourId}
          tour={r}
          now={now}
          busy={busy === r.tourId}
          onParts={() => router.push(tourPartsHref(r.tourName))}
          onArrived={() => void arrived(r.tourId)}
        />
      ))}
      {error && <div className="nc-error">{error}</div>}
    </section>
  );
}
