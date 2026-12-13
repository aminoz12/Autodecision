"use client";

import {
  Ban,
  Check,
  CheckCircle2,
  ChevronDown,
  Clock3,
  CloudOff,
  Loader2,
  Lock,
  Play,
  RotateCcw,
  Store,
  Truck,
  UserRound,
  Warehouse,
  Wrench,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { addMinutes, countdownText, departureGate, hhmm } from "@/lib/data/tour-return";
import {
  buildDayOverview,
  departureText,
  fmtHour,
  focusSlot,
  deliveryTag,
  KIND_LABEL,
  nextDayWord,
  nextStandardTour,
  pct,
  pickupState,
  PICKUP_STATE_LABEL,
  scheduleSlots,
  shortSupplierLabels,
  slotLabel,
  supplierStops,
  TOUR_STATUS_LABEL,
  tourColor,
  tourStats,
  type PartKind,
  type PickupStatus,
  type SupplierTour,
  type SupplierTourBoard,
  type TourLine,
  type TourStatus,
} from "@/lib/data/tournees";
import { cellKey, DayOverviewGrid } from "./DayOverviewGrid";

/** `word` names the day of a next-day tournée: « demain », or « lundi » after a Saturday. */
export type NextTour = { name: string; slot: string; nextDay: boolean; date?: string; word?: string };

type Props = {
  board: SupplierTourBoard | null;
  day: string;
  today: string;
  tomorrow: string;
  onDay: (day: string) => void;
  loading: boolean;
  error: string | null;
  livreurId: string | null;
  /** Parts / tours whose tick is waiting for the network. */
  queuedLines: ReadonlySet<string>;
  queuedTours: ReadonlySet<string>;
  onPickup: (line: TourLine, status: PickupStatus | null) => void;
  /** `left`: parts still to collect on the tour (asked before finishing). */
  onTourStatus: (tour: SupplierTour, status: TourStatus, left: number) => void;
  /** Reporter à la tournée suivante — a move, so it needs the network. */
  onDefer: (line: TourLine, next: NextTour) => void;
  /** « Demander un départ anticipé » / « Je suis arrivé au magasin » — network required. */
  onRequestEarly: (tour: SupplierTour) => void;
  onArrived: (tour: SupplierTour) => void;
  /** The tour whose request is on its way to the server. */
  busyTour: string | null;
  deferring: ReadonlySet<string>;
  online: boolean;
};

const KIND_ICON: Record<PartKind, typeof Wrench> = { GARAGE: Wrench, COMPTOIR: UserRound, STOCK: Warehouse };
const KINDS: PartKind[] = ["GARAGE", "COMPTOIR", "STOCK"];

function plural(n: number, word: string): string {
  return `${n} ${word}${n > 1 ? "s" : ""}`;
}

/** Parts still to take per crate on the tour shown; `known` is false on a database that predates kinds. */
function countKinds(lines: TourLine[]): Record<PartKind, number> & { known: boolean } {
  const c = { GARAGE: 0, COMPTOIR: 0, STOCK: 0, known: false };
  for (const l of lines) {
    if (!l.kind) continue;
    c.known = true;
    if (pickupState(l) === "pending") c[l.kind] += 1;
  }
  return c;
}

/**
 * Livreur « Tournée » tab, laid out like the espace-auto-chauffeur design:
 * the tournée on screen as a hero card (progress, one counter per supplier),
 * the other tournées of the day as small cards, the three crates, the day
 * grid folded away, then one accordion per supplier with a tap per part.
 */
export function TourTab({
  board,
  day,
  today,
  tomorrow,
  onDay,
  loading,
  error,
  livreurId,
  queuedLines,
  queuedTours,
  onPickup,
  onTourStatus,
  onDefer,
  onRequestEarly,
  onArrived,
  busyTour,
  deferring,
  online,
}: Props) {
  const isToday = day === today;
  const slots = useMemo(() => (board ? scheduleSlots(board.tours, false) : []), [board]);
  const pendingByTour = useMemo(() => {
    const m = new Map<string, number>();
    for (const l of board?.lines ?? []) if (pickupState(l) === "pending") m.set(l.tourId, (m.get(l.tourId) ?? 0) + 1);
    return m;
  }, [board]);
  const [selected, setSelected] = useState<string | null>(null);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const accordions = useRef(new Map<string, HTMLDetailsElement>());

  const focus = focusSlot(slots, day, pendingByTour);
  const current = slots.find((s) => s.tour?.id === selected) ?? focus;
  const tour = current?.tour ?? null;
  const lines = board && tour ? board.lines.filter((l) => l.tourId === tour.id) : [];
  const stats = tourStats(lines);
  const stops = supplierStops(lines);
  const shorts = shortSupplierLabels(stops.map((s) => s.supplier));
  const kinds = countKinds(lines);
  const overview = board ? buildDayOverview(slots, board.lines) : null;
  const others = slots.filter((s) => s.tour && s.tour.id !== tour?.id);
  const standard = nextStandardTour(current?.slot ?? null, day, board?.schedule);
  const next: NextTour = { ...standard, word: standard.date ? nextDayWord(standard.date, day) : "demain" };
  // « demain », or « lundi » when tomorrow is a Sunday.
  const nextWord = nextDayWord(tomorrow, today);
  const NextWord = nextWord.charAt(0).toUpperCase() + nextWord.slice(1);
  const firstOpen = Math.max(0, stops.findIndex((s) => s.left > 0));
  const tomorrowCount = isToday ? (board?.upcoming.find((u) => u.date === tomorrow)?.count ?? 0) : 0;

  const changeDay = (d: string) => {
    setSelected(null);
    setActiveKey(null);
    onDay(d);
  };

  /** A tap on a counter or a grid cell: show that tournée, open that supplier, scroll to it. */
  const openStop = (tourId: string, supplierId: string) => {
    const key = cellKey(tourId, supplierId);
    setSelected(tourId);
    setActiveKey(key);
    window.requestAnimationFrame(() => {
      const el = accordions.current.get(key);
      if (!el) return;
      el.open = true;
      const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      el.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "start" });
    });
  };

  return (
    <>
      <div className="lpt-days" role="group" aria-label="Jour">
        <button type="button" className={`nc-chip${isToday ? " nc-chip--on" : ""}`} onClick={() => changeDay(today)}>
          Aujourd&apos;hui
        </button>
        <button type="button" className={`nc-chip${day === tomorrow ? " nc-chip--on" : ""}`} onClick={() => changeDay(tomorrow)}>
          {NextWord}{tomorrowCount > 0 ? ` (${tomorrowCount})` : ""}
        </button>
        {loading && <Loader2 className="h-4 w-4 nc-spin lpt-days-spin" />}
      </div>

      {error && <div className="nc-error">{error}</div>}

      {!board && !error && (
        <div className="lp-empty lp-empty--offline">
          {loading ? <Loader2 className="h-8 w-8 nc-spin" /> : <CloudOff className="h-8 w-8" />}
          <p>
            {loading
              ? "Chargement des tournées…"
              : "Tournées pas encore chargées : elles s'afficheront dès que le téléphone aura du réseau."}
          </p>
        </div>
      )}

      {board && slots.length === 0 && (
        <div className="lp-empty">
          <CheckCircle2 className="h-8 w-8" />
          <p>
            Rien à récupérer chez les fournisseurs {isToday ? "aujourd'hui" : nextWord}.
            {tomorrowCount > 0 && ` ${tomorrowCount} pièce${tomorrowCount > 1 ? "s" : ""} à récupérer ${nextWord}.`}
          </p>
        </div>
      )}

      {board && tour && current && (
        <>
          <section className="lv-hero" style={{ "--tc": tourColor(current.index) } as CSSProperties} aria-label={tour.name}>
            <div className="lv-hero-top">
              <div>
                <p className="lv-eyebrow">{tour.name}</p>
                <p className="lv-hero-time">{slotLabel(current.slot)}</p>
                <p className="lv-hero-sub">
                  {plural(stops.length, "fournisseur")} · {plural(stats.total, "pièce")}
                  {stats.unavailable > 0 ? ` · ${stats.unavailable} indispo` : ""}
                </p>
              </div>
              <div className="lv-hero-count">
                <strong>
                  {stats.done}/{stats.total}
                </strong>
                <span>récupérées</span>
              </div>
            </div>
            {stats.total > 0 && (
              <div className="lv-bar">
                <span style={{ width: `${pct(stats.done, stats.total)}%` }} />
              </div>
            )}
            <p className="lv-hero-status">
              <span className={`lv-pill lv-pill--${tour.status}`}>{TOUR_STATUS_LABEL[tour.status]}</span>
              {departureText(current, day)}
              {tour.livreurId && tour.livreurId !== livreurId ? " · confiée à un autre livreur" : ""}
              {queuedTours.has(tour.id) && <CloudOff className="lv-queued" aria-label="En attente de réseau" />}
            </p>
            {tour.note && <p className="lv-hero-note">📝 {tour.note}</p>}
            {stops.length > 0 && (
              <div className="lv-hero-grid" role="list" aria-label="Pièces à prendre par fournisseur">
                {stops.map((s, i) => (
                  <button
                    type="button"
                    key={s.supplierId}
                    role="listitem"
                    className={`lv-hero-cell${s.left === 0 ? " lv-hero-cell--done" : ""}`}
                    onClick={() => openStop(tour.id, s.supplierId)}
                    aria-label={`${s.supplier} : ${s.left === 0 ? "tout récupéré" : plural(s.left, "pièce") + " à prendre"}`}
                  >
                    <span>{shorts[i]}</span>
                    <strong>{s.left === 0 ? <Check /> : s.left}</strong>
                  </button>
                ))}
              </div>
            )}
            {isToday && (
              <div className="lv-hero-actions">
                {tour.status === "PLANIFIEE" && (
                  <button type="button" className="lv-hero-btn" onClick={() => onTourStatus(tour, "EN_COURS", stats.pending)}>
                    <Play /> Démarrer la tournée
                  </button>
                )}
                {tour.status === "TERMINEE" && (
                  <button type="button" className="lv-hero-btn lv-hero-btn--ghost" onClick={() => onTourStatus(tour, "EN_COURS", stats.pending)}>
                    <RotateCcw /> Reprendre la tournée
                  </button>
                )}
              </div>
            )}
          </section>

          {isToday && tour.status !== "PLANIFIEE" && (
            <ReturnPanel
              tour={tour}
              lines={lines}
              returnMinutes={board.returnMinutes}
              online={online}
              busy={busyTour === tour.id}
              onLeave={() => onTourStatus(tour, "TERMINEE", 0)}
              onRequestEarly={() => onRequestEarly(tour)}
              onArrived={() => onArrived(tour)}
              renderPart={(l) => (
                <PartRow
                  key={l.id}
                  line={l}
                  showSupplier
                  livreurId={livreurId}
                  queued={queuedLines.has(l.id)}
                  deferring={deferring.has(l.id)}
                  canDefer={online && isToday}
                  next={next}
                  onPickup={onPickup}
                  onDefer={onDefer}
                />
              )}
            />
          )}

          {others.length > 0 && (
            <section aria-label="Autres tournées du jour">
              <p className="lv-section-title">
                <Clock3 /> Autres tournées {isToday ? "du jour" : `de ${nextWord}`}
              </p>
              <div className="lv-next-grid">
                {others.map((s) => {
                  const t = s.tour as SupplierTour;
                  const tl = board.lines.filter((l) => l.tourId === t.id);
                  const ts = tourStats(tl);
                  const sup = new Set(tl.map((l) => l.supplierId)).size;
                  return (
                    <button
                      type="button"
                      key={s.key}
                      className={`lv-next-card lv-next-card--${t.status}`}
                      style={{ "--tc": tourColor(s.index) } as CSSProperties}
                      onClick={() => setSelected(t.id)}
                      aria-label={`${t.name} à ${slotLabel(s.slot)} : ${plural(ts.total, "pièce")}, ${TOUR_STATUS_LABEL[t.status]}`}
                    >
                      <span className="lv-next-time">{slotLabel(s.slot)}</span>
                      <strong>{ts.total}</strong>
                      <span className="lv-next-meta">pièce{ts.total > 1 ? "s" : ""}</span>
                      <span className="lv-next-sup">{plural(sup, "fournisseur")}</span>
                      <span className="lv-next-status">{ts.total > 0 && ts.done === ts.total ? "Tout récupéré" : TOUR_STATUS_LABEL[t.status]}</span>
                    </button>
                  );
                })}
              </div>
            </section>
          )}

          {kinds.known && stats.total > 0 && (
            <section className="lv-kinds" aria-label="Caisses">
              {KINDS.map((k) => {
                const Icon = KIND_ICON[k];
                return (
                  <div key={k} className={`lv-kind lv-kind--${k}`}>
                    <span className="lv-kind-head">
                      <Icon /> {KIND_LABEL[k].toUpperCase()}
                    </span>
                    <strong>{kinds[k]}</strong>
                    <span className="lv-kind-sub">à prendre · caisse {KIND_LABEL[k].toLowerCase()}</span>
                  </div>
                );
              })}
            </section>
          )}

          {overview && overview.total > 0 && (
            <details className="lv-details">
              <summary>
                <span>Vue de la journée</span>
                <ChevronDown />
              </summary>
              <DayOverviewGrid overview={overview} activeKey={activeKey} onCell={openStop} />
            </details>
          )}

          <section className="lv-stops" aria-label="Fournisseurs">
            {stops.map((stop, i) => {
              const key = cellKey(tour.id, stop.supplierId);
              return (
                <details
                  key={key}
                  className={`lv-acc${activeKey === key ? " lv-acc--active" : ""}`}
                  open={i === firstOpen}
                  ref={(el) => {
                    if (el) accordions.current.set(key, el);
                    else accordions.current.delete(key);
                  }}
                >
                  <summary className="lv-acc-head">
                    <span className={`lv-acc-code${stop.left > 0 ? " lv-acc-code--on" : ""}`}>{shorts[i]}</span>
                    <span className="lv-acc-titles">
                      <strong>{stop.supplier}</strong>
                      <span>
                        <em className={stop.left > 0 ? "lv-warn" : "lv-ok"}>{stop.left}</em> à récupérer · {stop.lines.length} réf.
                      </span>
                    </span>
                    <ChevronDown className="lv-acc-chevron" />
                  </summary>
                  <div className="lv-acc-body">
                    {stop.lines.map((l) => (
                      <PartRow
                        key={l.id}
                        line={l}
                        livreurId={livreurId}
                        queued={queuedLines.has(l.id)}
                        deferring={deferring.has(l.id)}
                        canDefer={online && isToday}
                        next={next}
                        onPickup={onPickup}
                        onDefer={onDefer}
                      />
                    ))}
                  </div>
                </details>
              );
            })}
            {lines.length === 0 && <p className="lp-meta">Aucune pièce sur cette tournée.</p>}
          </section>
        </>
      )}
    </>
  );
}

/** A clock for the countdown: every second when `fast`, else every 15 s. */
function useNow(fast: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), fast ? 1_000 : 15_000);
    return () => window.clearInterval(id);
  }, [fast]);
  return now;
}

/**
 * « Je rentre au magasin » (2026-12-11, user's mockup « Livreur · avant le
 * cutoff »): the cutoff countdown, the parts still to treat, the locked
 * button and « Demander un départ anticipé »; then « En route » and the arrival.
 */
function ReturnPanel({
  tour,
  lines,
  returnMinutes,
  online,
  busy,
  onLeave,
  onRequestEarly,
  onArrived,
  renderPart,
}: {
  tour: SupplierTour;
  lines: TourLine[];
  returnMinutes: number;
  online: boolean;
  busy: boolean;
  onLeave: () => void;
  onRequestEarly: () => void;
  onArrived: () => void;
  renderPart: (line: TourLine) => React.ReactNode;
}) {
  // Ticks every second while a cutoff is ahead (the countdown), else every 15 s.
  const now = useNow(tour.status === "EN_COURS" && Boolean(tour.cutoffAt));
  const gate = departureGate(tour, lines, now);

  if (tour.status === "TERMINEE") {
    const eta = addMinutes(tour.completedAt, returnMinutes);
    return (
      <section className="lv-return lv-return--road" aria-label="Retour au magasin">
        {tour.arrivedAt ? (
          <p className="lv-return-title">
            <Store /> Arrivé au magasin à {hhmm(tour.arrivedAt)}
          </p>
        ) : (
          <>
            <span className="lv-return-pill lv-return-pill--road">En route vers le magasin</span>
            <div className="lv-return-times">
              <div>
                <span>Départ déclaré</span>
                <strong>{hhmm(tour.completedAt)}</strong>
              </div>
              <div className="lv-return-times-eta">
                <span>Arrivée estimée</span>
                <strong>{hhmm(eta)}</strong>
              </div>
            </div>
            <p className="lv-return-sub">Le magasin est prévenu : il prépare la réception.</p>
            <button type="button" className="lv-return-btn" disabled={busy || !online} onClick={onArrived}>
              {busy ? <Loader2 className="nc-spin" /> : <Store />} Je suis arrivé au magasin
            </button>
            {!online && <p className="lv-return-reason">Il faut du réseau pour signaler l&apos;arrivée.</p>}
          </>
        )}
      </section>
    );
  }

  // Grouped by supplier: the livreur sees where each part waits (2026-12-13).
  const pending = lines
    .filter((l) => pickupState(l) === "pending")
    .sort((a, b) => a.supplier.localeCompare(b.supplier, "fr") || a.reference.localeCompare(b.reference, "fr"));
  return (
    <section className="lv-return" aria-label="Retour au magasin">
      {gate.cutoffAt && (
        <div className={`lv-cutoff${gate.cutoffPassed || gate.earlyApproved ? " lv-cutoff--passed" : ""}`}>
          <Clock3 className="lv-cutoff-icon" aria-hidden />
          <div>
            <span className="lv-return-pill">
              {gate.cutoffPassed ? "Cutoff passé" : gate.earlyApproved ? "Départ anticipé autorisé" : "Tournée ouverte"}
            </span>
            <p className="lv-cutoff-time">Cutoff : {hhmm(gate.cutoffAt)}</p>
            <p className="lv-cutoff-left">{gate.cutoffPassed ? "Liste complète" : `Encore ${countdownText(gate.untilCutoff)}`}</p>
            <p className="lv-cutoff-sub">
              {gate.cutoffPassed
                ? "Plus aucune pièce ne part sur cette tournée."
                : gate.earlyApproved
                  ? "Le magasin vous autorise à rentrer plus tôt."
                  : "Des pièces peuvent encore être ajoutées."}
            </p>
          </div>
        </div>
      )}

      {pending.length > 0 && (
        <>
          <p className="lv-return-title">
            {pending.length} référence{pending.length > 1 ? "s" : ""} à traiter
          </p>
          <div className="lv-return-parts">{pending.map((l) => renderPart(l))}</div>
        </>
      )}
      <p className="lv-return-note">Chaque référence doit être récupérée ou signalée.</p>

      <button type="button" className="lv-return-btn" disabled={!gate.canLeave || busy} onClick={onLeave}>
        {gate.canLeave ? <Truck /> : <Lock />} Je rentre au magasin
      </button>
      {!gate.canLeave && <p className="lv-return-reason">{gate.reason}</p>}
      {!gate.cutoffPassed &&
        !gate.earlyApproved &&
        (gate.earlyRequested ? (
          <p className="lv-return-wait">Départ anticipé demandé · en attente du magasin</p>
        ) : (
          <button type="button" className="lv-return-link" disabled={busy || !online} onClick={onRequestEarly}>
            Demander un départ anticipé
          </button>
        ))}
    </section>
  );
}

function PartRow({
  line,
  showSupplier = false,
  livreurId,
  queued,
  deferring,
  canDefer,
  next,
  onPickup,
  onDefer,
}: {
  line: TourLine;
  /** Outside its supplier's accordion, the row names the supplier. */
  showSupplier?: boolean;
  livreurId: string | null;
  queued: boolean;
  deferring: boolean;
  canDefer: boolean;
  next: NextTour;
  onPickup: Props["onPickup"];
  onDefer: Props["onDefer"];
}) {
  const state = pickupState(line);
  const unavailable = line.pickupStatus === "UNAVAILABLE";
  const Icon = line.kind ? KIND_ICON[line.kind] : null;
  // The order already left with a livreur (« Livraison » ticked at the counter):
  // the part goes straight to the garage, not back to the shop.
  const delivery = deliveryTag(line, livreurId);
  return (
    <article className={`lv-part lv-part--${state}${delivery ? " lv-part--deliver" : ""}`}>
      <button
        type="button"
        role="checkbox"
        aria-checked={state === "picked"}
        aria-label={`${line.reference} : ${PICKUP_STATE_LABEL[state]}`}
        className="lv-status"
        disabled={state === "received"}
        onClick={() => onPickup(line, state === "picked" ? null : "PICKED_UP")}
      >
        {state === "picked" ? <Check /> : state === "received" ? <Store /> : state === "unavailable" ? <Ban /> : null}
      </button>
      <div className="lv-part-body">
        <p className="lv-part-ref">
          <strong>
            {line.reference}
            {line.quantity > 1 ? ` ×${line.quantity}` : ""}
          </strong>
          {/* The reference the livreur asks for at the supplier's counter — kept apart from the part reference. */}
          {line.referenceCommande && line.referenceCommande !== line.reference && (
            <span className="lv-ref-sup" title="Référence chez le fournisseur">
              réf. fourn. {line.referenceCommande}
            </span>
          )}
          {line.kind && Icon && (
            <span className={`lv-badge lv-badge--${line.kind}`}>
              <Icon />
              {KIND_LABEL[line.kind]}
            </span>
          )}
          {delivery && (
            <span className="lv-badge lv-badge--deliver" title="Commande déjà partie en livraison : la pièce va directement au garage">
              <Truck />
              {delivery}
            </span>
          )}
          {queued && <CloudOff className="lv-queued" aria-label="En attente de réseau" />}
        </p>
        {showSupplier && (
          <p className="lv-part-sup">
            <Store aria-hidden /> {line.supplier}
          </p>
        )}
        <p className="lv-part-meta">
          {line.designation} · {line.vendeur}
        </p>
        {state !== "pending" && (
          <p className={`lv-part-state lv-part-state--${state}`}>
            {PICKUP_STATE_LABEL[state]}
            {line.pickupAt && state !== "received" ? ` · ${fmtHour(line.pickupAt)}` : ""}
          </p>
        )}
        {state !== "received" && (
          <div className="lv-part-actions">
            <button
              type="button"
              className={`lv-mini${unavailable ? " lv-mini--on" : ""}`}
              aria-pressed={unavailable}
              onClick={() => onPickup(line, unavailable ? null : "UNAVAILABLE")}
            >
              <Ban />
              Indispo
            </button>
            {state !== "picked" && (
              <button
                type="button"
                className="lv-mini lv-mini--defer"
                disabled={!canDefer || deferring || queued}
                title={canDefer ? undefined : "Il faut du réseau, et la tournée du jour, pour reporter une pièce"}
                onClick={() => onDefer(line, next)}
              >
                {deferring ? <Loader2 className="nc-spin" /> : <Clock3 />}
                Reporter à {next.slot.replace(":", "H")}
                {next.nextDay ? ` ${next.word ?? "demain"}` : ""}
              </button>
            )}
          </div>
        )}
      </div>
    </article>
  );
}
