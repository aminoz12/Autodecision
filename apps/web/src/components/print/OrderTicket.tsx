"use client";

import type { OrganizationSettings } from "@/lib/data/saas";

/* ------------------------------------------------------------------ */
/*  Ticket 80 mm — bon de commande / bon de livraison, thermal receipt.
    Printed right after an order is created (instead of a full facture),
    and again from the order page. 72 mm printable, Lucida Console 8 pt,
    black only: no grey, no background fill (a thermal printer, or the
    browser's « graphiques d'arrière-plan » left unticked, would lose it).
    Printed as ONE long page by lib/print-ticket.ts. */
/* ------------------------------------------------------------------ */

export type TicketLine = {
  reference: string;
  designation: string;
  quantity: number;
  prixVente: number;
  retourPossible: boolean;
  /** The client walked out with this part (stock line handed over). */
  taken: boolean;
};

export type TicketData = {
  ref: string;
  createdAt: string;
  vendeur: string | null;
  tourName: string | null;
  deliveryAt: string | null;
  clientName: string;
  clientPhone: string | null;
  plate: string | null;
  vehicleModel: string | null;
  kilometrage: number | null;
  lines: TicketLine[];
  total: number;
  avoirApplique: number;
  paye: number;
  reste: number;
  statutPaiement: string;
  /** ESPECES / CARTE / VIREMENT / CHEQUE / EN_COMPTE. */
  modePaiement?: string | null;
  /** Due date of an on-account order (yyyy-mm-dd). */
  echeance?: string | null;
  /* ---- Après-vente : ce qui est annoncé au client, noir sur blanc ---- */
  /** Date promise pour les pièces à venir (yyyy-mm-dd). */
  promisedDate?: string | null;
  /** Politique de reprise du magasin (Paramètres → Après-vente). */
  returnPolicy?: string | null;
  /** Date limite pour rapporter l'ancienne pièce consignée (yyyy-mm-dd). */
  consigneDeadline?: string | null;
  /** Bon de livraison: who delivers. */
  livreur?: string | null;
  /** Ticket de rangement: the shelf slot the parts wait in. */
  casier?: string | null;
  /** Réception partielle: the parts still awaited, printed under the received ones. */
  missing?: TicketLine[];
  /** Réception partielle: print the casier box (client / garage order, not a réappro). */
  casierBox?: boolean;
};

function eur(v: number): string {
  return `${v.toLocaleString("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} €`;
}

const REGLEMENT_LABEL: Record<string, string> = {
  "PAYÉ": "PAYÉ COMPTANT",
  PARTIEL: "ACOMPTE VERSÉ",
  "NON_PAYÉ": "NON PAYÉ",
};

const MODE_LABEL: Record<string, string> = {
  ESPECES: "ESPÈCES",
  CARTE: "CARTE BANCAIRE",
  VIREMENT: "VIREMENT",
  CHEQUE: "CHÈQUE",
  EN_COMPTE: "EN COMPTE",
};

/**
 * The payment line of the tickets printed at pointing (commande prête,
 * rangement, réception partielle, bon de livraison): whoever hands the parts
 * over sees at once whether money is still due (user, 2026-11-12).
 * « PAYÉ COMPTANT · CARTE BANCAIRE », « ACOMPTE VERSÉ 20,00 € · RESTE À PAYER
 * 15,00 € », « NON PAYÉ · RESTE À PAYER 35,00 € », « EN COMPTE · ÉCHÉANCE … ».
 * Nothing on a réappro (no client).
 */
function paymentText(data: TicketData): string | null {
  if (!data.statutPaiement && !data.modePaiement) return null;
  if (data.modePaiement === "EN_COMPTE") return reglementText(data);
  const mode = data.modePaiement ? MODE_LABEL[data.modePaiement] : null;
  if (data.reste > 0) {
    const head = data.paye > 0 ? `ACOMPTE VERSÉ ${eur(data.paye)}` : "NON PAYÉ";
    return `${head} · RESTE À PAYER ${eur(data.reste)}`;
  }
  const statut = REGLEMENT_LABEL[data.statutPaiement] ?? data.statutPaiement;
  return mode ? `${statut} · ${mode}` : statut;
}

function reglementText(data: TicketData): string {
  const statut = REGLEMENT_LABEL[data.statutPaiement] ?? data.statutPaiement;
  if (data.modePaiement === "EN_COMPTE") {
    const due = data.echeance ? new Date(data.echeance) : null;
    const dueText =
      due && !Number.isNaN(due.getTime())
        ? ` · ÉCHÉANCE ${due.toLocaleDateString("fr-FR")}`
        : "";
    return `EN COMPTE${dueText}`;
  }
  const mode = data.modePaiement ? MODE_LABEL[data.modePaiement] : null;
  return mode ? `${mode} · ${statut}` : statut;
}

/* ---- Code 39 barcode (native SVG, no library) ---- */
/* 9 elements per char (bar/space alternating), n = narrow, w = wide.  */
const CODE39: Record<string, string> = {
  "0": "nnnwwnwnn", "1": "wnnwnnnnw", "2": "nnwwnnnnw", "3": "wnwwnnnnn",
  "4": "nnnwwnnnw", "5": "wnnwwnnnn", "6": "nnwwwnnnn", "7": "nnnwnnwnw",
  "8": "wnnwnnwnn", "9": "nnwwnnwnn",
  A: "wnnnnwnnw", B: "nnwnnwnnw", C: "wnwnnwnnn", D: "nnnnwwnnw",
  E: "wnnnwwnnn", F: "nnwnwwnnn", G: "nnnnnwwnw", H: "wnnnnwwnn",
  I: "nnwnnwwnn", J: "nnnnwwwnn", K: "wnnnnnnww", L: "nnwnnnnww",
  M: "wnwnnnnwn", N: "nnnnwnnww", O: "wnnnwnnwn", P: "nnwnwnnwn",
  Q: "nnnnnnwww", R: "wnnnnnwwn", S: "nnwnnnwwn", T: "nnnnwnwwn",
  U: "wwnnnnnnw", V: "nwwnnnnnw", W: "wwwnnnnnn", X: "nwnnwnnnw",
  Y: "wwnnwnnnn", Z: "nwwnwnnnn", "-": "nwnnnnwnw", ".": "wwnnnnwnn",
  " ": "nwwnnnwnn", "*": "nwnnwnwnn",
};

export function Barcode({ value }: { value: string }) {
  const NARROW = 1.6;
  const WIDE = 4;
  const HEIGHT = 46;
  const text = `*${value.toUpperCase().replace(/[^0-9A-Z\-. ]/g, "-")}*`;
  const bars: { x: number; w: number }[] = [];
  let x = 0;
  for (const ch of text) {
    const pattern = CODE39[ch] ?? CODE39["-"];
    for (let i = 0; i < pattern.length; i++) {
      const w = pattern[i] === "w" ? WIDE : NARROW;
      if (i % 2 === 0) bars.push({ x, w });
      x += w;
    }
    x += NARROW; // inter-character gap
  }
  return (
    <svg
      className="tk-barcode"
      viewBox={`0 0 ${x} ${HEIGHT}`}
      preserveAspectRatio="none"
      role="img"
      aria-label={value}
    >
      {bars.map((b, i) => (
        <rect key={i} x={b.x} y={0} width={b.w} height={HEIGHT} fill="#000" />
      ))}
    </svg>
  );
}

type TicketOrg = Pick<OrganizationSettings, "name" | "phone" | "address" | "city" | "tvaRate"> | null;

/** Who keeps this copy: printed big under the title. */
export type TicketCopy = "CLIENT" | "CAISSIER";

/**
 * The bon de commande as it goes out of the printer. It used to come out twice
 * (the client's copy, then the cashier's); since 2026-11-11 only the client's
 * copy is printed, without the « CLIENT » stamp (user: « supprimer le ticket
 * caissier »). The component keeps its name so every print path still works.
 */
export function OrderTicketCopies({ org, data }: { org: TicketOrg; data: TicketData }) {
  return <OrderTicket org={org} data={data} />;
}

export function OrderTicket({
  org,
  data,
  kind = "commande",
  copy,
}: {
  org: TicketOrg;
  data: TicketData;
  /**
   * « commande »: the counter's ticket, with prices. « livraison »: quantities and
   * signature. « rangement »: stuck on the parts waiting on the shelf (client,
   * phone, casier), printed once every part of a walk-in order came in.
   * « reception »: a partial reception — what came in, what is still awaited.
   * « pret »: printed by itself when the last part of a walk-in order came in
   * (client, phone, parts — no casier).
   */
  kind?: "commande" | "livraison" | "rangement" | "reception" | "pret";
  copy?: TicketCopy;
}) {
  const created = new Date(data.createdAt);
  const dateStr = created.toLocaleDateString("fr-FR");
  const timeStr = created.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
  const magasin = [org?.name, org?.city].filter(Boolean).join(" — ") || "Magasin";
  const tvaRate = org?.tvaRate ?? 20;
  const totalHT = data.total / (1 + tvaRate / 100);
  const tva = data.total - totalHT;
  const delivery = kind === "livraison";
  const rangement = kind === "rangement";
  const reception = kind === "reception";
  const pret = kind === "pret";
  const payment = delivery || rangement || reception || pret ? paymentText(data) : null;
  const sections = reception
    ? [
        { title: "Pièces reçues", rows: data.lines },
        { title: "Pièces manquantes (à venir)", rows: data.missing ?? [] },
      ]
    : delivery || rangement || pret
      ? [{ title: delivery ? "Pièces livrées" : pret ? "Pièces reçues" : "Pièces à ranger", rows: data.lines }]
    : [
        { title: "Pièces remises au client", rows: data.lines.filter((l) => l.taken) },
        { title: "Pièces à livrer", rows: data.lines.filter((l) => !l.taken) },
      ];

  return (
    <div className="tk-doc">
      <header className="tk-header">
        <p className="tk-shop">{org?.name ?? "Magasin"}</p>
        <p className="tk-shop-sub">Pièces auto &amp; accessoires</p>
        {org?.address && <p>{org.address}</p>}
        {(org?.city || org?.phone) && <p>{[org?.city, org?.phone ? `Tél. ${org.phone}` : null].filter(Boolean).join(" · ")}</p>}
      </header>

      <div className="tk-dash" />

      <p className="tk-doctitle">{delivery ? "Bon de livraison" : rangement ? "Ticket de rangement" : reception ? "Réception partielle" : pret ? "Commande prête" : "Bon de commande"}</p>
      {reception && <p className="tk-partial">COMMANDE PARTIELLE</p>}
      {copy && <p className="tk-copy">{copy}</p>}
      <p className="tk-refband">N° {data.ref}</p>

      <dl className="tk-kv">
        <div><dt>Date</dt><dd>{dateStr} {timeStr}</dd></div>
        {data.vendeur && <div><dt>Vendeur</dt><dd>{data.vendeur}</dd></div>}
        {data.tourName && (
          <div>
            <dt>Tournée</dt>
            <dd>
              {data.tourName}
              {data.deliveryAt
                ? ` – ${new Date(data.deliveryAt).toLocaleString("fr-FR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })}`
                : ""}
            </dd>
          </div>
        )}
        {delivery && data.livreur && <div><dt>Livreur</dt><dd>{data.livreur}</dd></div>}
      </dl>

      <div className="tk-dash" />

      <dl className="tk-kv">
        <div><dt>Client</dt><dd>{data.clientName}</dd></div>
        {data.clientPhone && data.clientPhone !== "-" && <div><dt>Tél.</dt><dd>{data.clientPhone}</dd></div>}
        {data.plate && <div><dt>Plaque</dt><dd>{data.plate}</dd></div>}
        {data.vehicleModel && <div><dt>Véhicule</dt><dd>{data.vehicleModel}</dd></div>}
        {data.kilometrage != null && <div><dt>Km</dt><dd>{data.kilometrage.toLocaleString("fr-FR")} km</dd></div>}
      </dl>

      <div className="tk-dash" />

      {sections
        .filter((s) => s.rows.length > 0)
        .map((s) => (
          <section key={s.title} className="tk-parts">
            <p className="tk-parts-title">
              <span>{s.title}</span>
              <span>{s.rows.reduce((n, l) => n + l.quantity, 0)} pce</span>
            </p>
            {s.rows.map((l, i) => {
              // « Rajout rapide » stores one text as reference and designation: print it once.
              const des = l.designation.trim();
              const same = !des || des.toLowerCase() === l.reference.trim().toLowerCase();
              return (
                <div key={i} className="tk-item">
                  <p className="tk-item-name">
                    <strong>{l.reference}</strong>
                    {same ? "" : ` ${des}`}
                  </p>
                  {delivery || rangement || reception || pret ? (
                    <p className="tk-item-row">
                      <span>Quantité</span>
                      <strong>{l.quantity}</strong>
                    </p>
                  ) : (
                    <p className="tk-item-row">
                      <span>{l.quantity} x {eur(l.prixVente)}</span>
                      <strong>{eur(l.quantity * l.prixVente)}</strong>
                    </p>
                  )}
                  {!l.retourPossible && <p className="tk-item-flag">Retour impossible</p>}
                </div>
              );
            })}
          </section>
        ))}

      <div className="tk-dash" />

      {reception ? (
        <>
          <p className="tk-reglement">
            Reçu : {data.lines.reduce((n, l) => n + l.quantity, 0)} pièce(s) · à venir : {(data.missing ?? []).reduce((n, l) => n + l.quantity, 0)} pièce(s)
          </p>
          {data.casierBox && (
            <p className="tk-casier">
              <span>Casier</span>
              <strong>{data.casier || "________"}</strong>
            </p>
          )}
          {payment && data.casierBox && <p className="tk-pay">Règlement : {payment}</p>}
          <p className="tk-reglement">Reçu le {dateStr} à {timeStr}</p>
          {data.clientPhone && data.clientPhone !== "-" && <p className="tk-phone">{data.clientPhone}</p>}
          <div className="tk-dash" />
          <p className="tk-note">
            {data.casierBox
              ? "Commande partielle : le reste des pièces est attendu. À remettre au client sur présentation du bon de commande."
              : "Réappro partielle : pièces rangées en stock, le reste est attendu."}
          </p>
        </>
      ) : pret ? (
        <>
          <p className="tk-reglement">Total : {data.lines.reduce((n, l) => n + l.quantity, 0)} pièce(s)</p>
          {payment && <p className="tk-pay">Règlement : {payment}</p>}
          <p className="tk-reglement">Reçu le {dateStr} à {timeStr}</p>
          {data.clientPhone && data.clientPhone !== "-" && <p className="tk-phone">{data.clientPhone}</p>}
          <div className="tk-dash" />
          <p className="tk-note">Commande complète. À remettre au client sur présentation du bon de commande.</p>
        </>
      ) : rangement ? (
        <>
          <p className="tk-reglement">Total : {data.lines.reduce((n, l) => n + l.quantity, 0)} pièce(s)</p>
          <p className="tk-casier">
            <span>Casier</span>
            <strong>{data.casier || "________"}</strong>
          </p>
          {payment && <p className="tk-pay">Règlement : {payment}</p>}
          <p className="tk-reglement">Reçu le {dateStr} à {timeStr}</p>
          {data.clientPhone && data.clientPhone !== "-" && <p className="tk-phone">{data.clientPhone}</p>}
          <div className="tk-dash" />
          <p className="tk-note">À remettre au client sur présentation du bon de commande.</p>
        </>
      ) : delivery ? (
        <>
          <p className="tk-reglement">Total : {data.lines.reduce((n, l) => n + l.quantity, 0)} pièce(s)</p>
          {payment && <p className="tk-pay">Règlement : {payment}</p>}
          <div className="tk-sign">
            <p>Livré par : {data.livreur ?? "____________________"}</p>
            <p>Reçu par (nom) : ______________</p>
            <p>Signature :</p>
            <div className="tk-sign-box" />
          </div>
          <div className="tk-dash" />
          <p className="tk-note">Marchandise vérifiée et reçue conforme.</p>
        </>
      ) : (
        <>
          <div className="tk-totals">
            <div><span>Total HT</span><span>{eur(totalHT)}</span></div>
            <div><span>TVA {tvaRate.toLocaleString("fr-FR")} %</span><span>{eur(tva)}</span></div>
            <div className="tk-totals-ttc"><span>Total TTC</span><span>{eur(data.total)}</span></div>
            {data.avoirApplique > 0 && <div><span>Avoir déduit</span><span>− {eur(data.avoirApplique)}</span></div>}
            <div><span>Payé</span><span>{eur(data.paye)}</span></div>
            {data.reste > 0 && <div className="tk-totals-due"><span>Reste à payer</span><span>{eur(data.reste)}</span></div>}
          </div>

          <p className="tk-reglement">Règlement : {reglementText(data)}</p>

          <div className="tk-dash" />

          {(data.promisedDate || data.consigneDeadline) && (
            <p className="tk-note tk-note--strong">
              {data.promisedDate && <>Pièces à venir promises pour le {new Date(data.promisedDate).toLocaleDateString("fr-FR")}</>}
              {data.promisedDate && data.consigneDeadline && <br />}
              {data.consigneDeadline && <>Ancienne pièce (consigne) à rapporter avant le {new Date(data.consigneDeadline).toLocaleDateString("fr-FR")}</>}
            </p>
          )}

          <p className="tk-note">
            Merci de vérifier la marchandise à la réception. En cas d&apos;anomalie, nous contacter sous 24h.
            {data.returnPolicy && (
              <>
                <br />
                {data.returnPolicy}
              </>
            )}
          </p>
        </>
      )}

      <Barcode value={data.ref} />
      <p className="tk-barcode-label">{data.ref}</p>

      <p className="tk-footer">
        Merci pour votre confiance !
        <br />
        {magasin}
      </p>
    </div>
  );
}
