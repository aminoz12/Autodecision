"use client";

import {
  Building2,
  Check,
  Copy,
  FileText,
  Loader2,
  Mail,
  MapPin,
  Phone,
  Plus,
  Search,
  Send,
  Star,
  Wallet,
  X,
} from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAuth } from "@/components/providers/AuthProvider";
import { seesAccountFigures } from "@/lib/spaces";
import { createClient } from "@/lib/supabase/client";
import {
  createGarage,
  fmtMoney,
  loadClients,
  loadGarages,
  type AccountKind,
  type GarageSummary,
} from "@/lib/data/saas";
import {
  PAYMENT_TERMS,
  PAYMENT_TERMS_LABEL,
  paymentTermsLabel,
  type PaymentTermsDays,
} from "@/lib/constants/enums";
import {
  loadGarageRequests,
  respondDevis,
  type DevisLineResponse,
  type DevisRequest,
} from "@/lib/data/garage";
import { PhoneHint } from "@/components/ui/PhoneHint";
import { duplicateMessage, findDuplicate, type DuplicateCandidate } from "@/lib/data/client-duplicates";
import { phoneEntryError } from "@/lib/sms";

function frDate(v: string | null) {
  if (!v) return "—";
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleDateString("fr-FR");
}

function initials(name: string) {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase())
    .join("") || "CL";
}

/** The same screen lists the garages or the clients PRO: only the words change. */
const WORDS = {
  GARAGE: {
    base: "/dashboard/garages",
    title: "Garages",
    subtitle: "Garages partenaires et activité calculée depuis les commandes.",
    search: "Rechercher un garage...",
    add: "Nouveau garage",
    total: "Total garages",
    none: "Aucun garage enregistré. Cliquez sur « Nouveau garage » pour en ajouter un.",
    noMatch: "Aucun garage ne correspond à votre recherche.",
    nameLabel: "Nom du garage *",
    namePlaceholder: "Garage Martin",
    nameRequired: "Le nom du garage est obligatoire.",
    addressPlaceholder: "12 rue des Garages",
    emailPlaceholder: "contact@garage.fr",
    termsOf: "de ce garage",
    create: "Créer le garage",
  },
  PRO: {
    base: "/dashboard/pros",
    title: "Clients PRO",
    subtitle: "Professionnels servis au comptoir (indépendants, sociétés…) : ni portail ni livraison, règlement au comptoir ou en compte.",
    search: "Rechercher un client PRO...",
    add: "Nouveau client PRO",
    total: "Total clients PRO",
    none: "Aucun client PRO enregistré. Cliquez sur « Nouveau client PRO » pour en ajouter un.",
    noMatch: "Aucun client PRO ne correspond à votre recherche.",
    nameLabel: "Nom de la société *",
    namePlaceholder: "Taxis Dupont SARL",
    nameRequired: "Le nom de la société est obligatoire.",
    addressPlaceholder: "8 avenue de la Gare",
    emailPlaceholder: "compta@societe.fr",
    termsOf: "de ce client PRO",
    create: "Créer le client PRO",
  },
} as const;

export function AccountsScreen({ kind }: { kind: AccountKind }) {
  const w = WORDS[kind];
  const { profile } = useAuth();
  // CA, encours and the account file are for the magasin owner only.
  const showFigures = seesAccountFigures(profile);
  const [rows, setRows] = useState<GarageSummary[]>([]);
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Create-garage modal
  const [modalOpen, setModalOpen] = useState(false);
  const [form, setForm] = useState<{ name: string; phone: string; email: string; address: string; city: string; terms: PaymentTermsDays }>({ name: "", phone: "", email: "", address: "", city: "", terms: 30 });
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  /** Every file of the magasin (garages, clients PRO, particuliers): a new account must not twin one. */
  const allFiles = useRef<DuplicateCandidate[]>([]);

  // Devis requests + respond modal
  const [requests, setRequests] = useState<DevisRequest[]>([]);
  const [respond, setRespond] = useState<DevisRequest | null>(null);
  const [respLines, setRespLines] = useState<Record<string, { disponible: boolean; unitPrice: number }>>({});
  const [respSaving, setRespSaving] = useState(false);
  const [respError, setRespError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!profile?.organization_id) return;
    setLoading(true);
    setError(null);
    try {
      const sb = createClient();
      const [g, r, particuliers] = await Promise.all([
        loadGarages(sb, profile.organization_id),
        loadGarageRequests(sb, profile.organization_id),
        loadClients(sb, profile.organization_id).catch(() => []),
      ]);
      setRows(g.filter((x) => x.kind === kind));
      const pro = new Set(g.map((x) => x.id));
      allFiles.current = [
        ...g.map((x) => ({ id: x.id, name: x.name, phone: x.phone, kind: x.kind })),
        ...particuliers.filter((c) => !pro.has(c.id)).map((c) => ({ id: c.id, name: c.name, phone: c.phone, kind: "PARTICULIER" as const })),
      ];
      // Quote requests come from the garage portal: a client PRO has none.
      setRequests(kind === "GARAGE" ? r : []);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [profile?.organization_id, kind]);

  function openRespond(r: DevisRequest) {
    setRespond(r);
    const init: Record<string, { disponible: boolean; unitPrice: number }> = {};
    for (const l of r.lines) {
      init[l.id] = { disponible: l.disponible ?? true, unitPrice: l.unitPrice || 0 };
    }
    setRespLines(init);
    setRespError(null);
  }

  async function submitRespond(e: React.FormEvent) {
    e.preventDefault();
    if (!respond || !profile?.organization_id) return;
    setRespSaving(true);
    setRespError(null);
    try {
      const sb = createClient();
      const responses: DevisLineResponse[] = respond.lines.map((l) => ({
        lineId: l.id,
        disponible: respLines[l.id]?.disponible ?? true,
        unitPrice: respLines[l.id]?.unitPrice ?? 0,
      }));
      await respondDevis(sb, profile.organization_id, respond.id, responses);
      setRespond(null);
      await load();
    } catch (err) {
      setRespError(err instanceof Error ? err.message : String(err));
    } finally {
      setRespSaving(false);
    }
  }

  useEffect(() => {
    void load();
  }, [load]);

  async function submitGarage(e: React.FormEvent) {
    e.preventDefault();
    if (!profile?.organization_id || !form.name.trim()) {
      setFormError(w.nameRequired);
      return;
    }
    // A garage is delivered: its address is needed. A client PRO collects at the counter.
    if (kind === "GARAGE" && (!form.address.trim() || !form.city.trim())) {
      setFormError("L'adresse de livraison et la ville sont obligatoires : le livreur en a besoin pour son itinéraire.");
      return;
    }
    const phoneProblem = phoneEntryError(form.phone, { mobile: false });
    if (phoneProblem) {
      setFormError(phoneProblem);
      return;
    }
    const twin = findDuplicate(allFiles.current, { name: form.name, phone: form.phone, kind });
    if (twin) {
      setFormError(`${duplicateMessage(twin)} Ouvrez cette fiche au lieu d'en créer une nouvelle.`);
      return;
    }
    setSaving(true);
    setFormError(null);
    try {
      const sb = createClient();
      await createGarage(sb, profile.organization_id, {
        name: form.name,
        phone: form.phone,
        email: form.email,
        city: form.city,
        address: form.address,
        paymentTermsDays: form.terms,
        kind,
      });
      setModalOpen(false);
      setForm({ name: "", phone: "", email: "", address: "", city: "", terms: 30 });
      await load();
    } catch (e) {
      setFormError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  }

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter((row) =>
      [row.name, row.phone, row.email, row.city].some((v) => (v ?? "").toLowerCase().includes(q)),
    );
  }, [rows, query]);

  const totals = useMemo(
    () => ({
      total: rows.length,
      active: rows.filter((row) => row.active).length,
      outstanding: rows.reduce((sum, row) => sum + row.outstanding, 0),
      revenue: rows.reduce((sum, row) => sum + row.revenue, 0),
    }),
    [rows],
  );

  return (
    <div className="rl-page">
      <header className="rl-header">
        <div className="rl-header-left">
          <h1 className="rl-title rl-title--upper">{w.title}</h1>
          <p className="rl-subtitle">{w.subtitle}</p>
        </div>
        <div className="rl-header-actions">
          <div className="ga-search">
            <Search className="ga-search-icon h-4 w-4" />
            <input className="ga-search-input" value={query} onChange={(e) => setQuery(e.target.value)} placeholder={w.search} />
          </div>
          <button type="button" className="od-btn od-btn--primary" onClick={() => { setFormError(null); setModalOpen(true); }}>
            <Plus className="h-4 w-4" />
            {w.add}
          </button>
        </div>
      </header>

      {error && <p className="stat-change" style={{ color: "var(--clr-danger)" }}>{error}</p>}

      <div className="ga-stats">
        <div className="ga-stat"><span className="ga-stat-icon" style={{ background: "#EEF2FF", color: "#4F46E5" }}><Building2 className="h-5 w-5" /></span><div><p className="ga-stat-value">{totals.total}</p><p className="ga-stat-label">{w.total}</p></div></div>
        <div className="ga-stat"><span className="ga-stat-icon" style={{ background: "#DCFCE7", color: "#059669" }}><Building2 className="h-5 w-5" /></span><div><p className="ga-stat-value">{totals.active}</p><p className="ga-stat-label">Actifs</p></div></div>
        {showFigures && <div className="ga-stat"><span className="ga-stat-icon" style={{ background: "#FEF3C7", color: "#EA580C" }}><Wallet className="h-5 w-5" /></span><div><p className="ga-stat-value">{fmtMoney(totals.outstanding)}</p><p className="ga-stat-label">Encours</p></div></div>}
        {showFigures && <div className="ga-stat"><span className="ga-stat-icon" style={{ background: "#DBEAFE", color: "#2563EB" }}><Wallet className="h-5 w-5" /></span><div><p className="ga-stat-value">{fmtMoney(totals.revenue)}</p><p className="ga-stat-label">CA total</p></div></div>}
      </div>

      {requests.length > 0 && (
        <section className="ga-requests">
          <div className="ga-requests-head">
            <FileText className="h-4 w-4" style={{ color: "#D97706" }} />
            Demandes de devis
            <span className="ga-requests-count">{requests.length}</span>
          </div>
          <div className="ga-requests-list">
            {requests.map((r) => (
              <div key={r.id} className="ga-request">
                <div className="ga-request-info">
                  <span className="ga-request-garage">{r.garageName}</span>
                  <span className="ga-request-meta">
                    {r.ref} · {frDate(r.date)} · {r.lines.length} pièce(s)
                  </span>
                </div>
                <span className={`rt-badge rt-badge--${r.status === "QUOTED" ? "blue" : "amber"}`}>
                  {r.status === "QUOTED" ? "Devis envoyé" : "À traiter"}
                </span>
                <button type="button" className="od-btn od-btn--primary" onClick={() => openRespond(r)}>
                  {r.status === "QUOTED" ? "Modifier" : "Répondre"}
                </button>
              </div>
            ))}
          </div>
        </section>
      )}

      <div className="ga-grid">
        {filtered.map((row, index) => (
          <article key={row.id} className="ga-card">
            <div className="ga-card-head">
              <span className="ga-avatar" style={{ background: ["#4F46E5", "#0EA5E9", "#16A34A", "#DB2777"][index % 4] }}>{initials(row.name)}</span>
              <div className="ga-card-id">
                <p className="ga-name"><Link href={`${w.base}/${row.id}`}>{row.name}</Link></p>
                <p className="ga-meta">
                  <MapPin className="h-3.5 w-3.5" />
                  {row.city ?? "-"}
                  <span className="ga-rating"><Star className="h-3.5 w-3.5" />{(row.rating ?? 0).toFixed(1).replace(".", ",")}</span>
                </p>
              </div>
              <span className={`ga-status ga-status--${row.active ? "actif" : "inactif"}`}>{row.active ? "Actif" : "Inactif"}</span>
            </div>
            <div className="ga-contact">
              <span className="ga-contact-row"><Phone className="h-3.5 w-3.5" />{row.phone ?? "-"}</span>
              <span className="ga-contact-row"><Mail className="h-3.5 w-3.5" />{row.email ?? "-"}</span>
              <span className="ga-contact-row"><Wallet className="h-3.5 w-3.5" />Paiement en compte · {paymentTermsLabel(row.paymentTermsDays).toLowerCase()}</span>
            </div>
            <div className="ga-stats-row">
              <div className="ga-mini"><p className="ga-mini-val">{row.orders}</p><p className="ga-mini-lbl">Commandes</p></div>
              {showFigures && (
                <>
                  <div className="ga-mini"><p className="ga-mini-val">{fmtMoney(row.revenue)}</p><p className="ga-mini-lbl">CA</p></div>
                  <div className="ga-mini"><p className={`ga-mini-val${row.outstanding > 0 ? " ga-mini-val--encours" : ""}`}>{fmtMoney(row.outstanding)}</p><p className="ga-mini-lbl">Encours</p></div>
                </>
              )}
            </div>
            {showFigures && (
              <div className="ga-card-foot">
                <Link href={`${w.base}/${row.id}`} className="od-btn od-btn--outline">
                  <Wallet className="h-4 w-4" /> Compte &amp; règlements
                </Link>
              </div>
            )}
          </article>
        ))}
        {!loading && filtered.length === 0 && (
          <p className="text-muted">
            {rows.length === 0
              ? w.none
              : w.noMatch}
          </p>
        )}
      </div>

      {modalOpen && (
        <div className="ga-modal-overlay" onClick={() => !saving && setModalOpen(false)}>
          <div className="ga-modal" onClick={(e) => e.stopPropagation()}>
            <div className="ga-modal-head">
              <h2 className="ga-modal-title">{w.add}</h2>
              <button type="button" className="ga-modal-close" onClick={() => setModalOpen(false)} aria-label="Fermer">
                <X className="h-4 w-4" />
              </button>
            </div>
            <form className="ga-modal-form" onSubmit={submitGarage}>
              {formError && <div className="nc-error">{formError}</div>}
              <div className="od-field">
                <span className="od-label">{w.nameLabel}</span>
                <input className="od-input" placeholder={w.namePlaceholder} value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} autoFocus />
              </div>
              <div className="ga-modal-row">
                <div className="od-field">
                  <span className="od-label">Téléphone</span>
                  <input className="od-input" placeholder="01 23 45 67 89" value={form.phone} onChange={(e) => setForm((f) => ({ ...f, phone: e.target.value }))} />
                  <PhoneHint value={form.phone} mobile={false} />
                </div>
                <div className="od-field">
                  <span className="od-label">Ville{kind === "GARAGE" ? " *" : ""}</span>
                  <input className="od-input" placeholder="Nanterre" value={form.city} onChange={(e) => setForm((f) => ({ ...f, city: e.target.value }))} />
                </div>
              </div>
              <div className="od-field">
                <span className="od-label">{kind === "GARAGE" ? "Adresse de livraison *" : "Adresse"}</span>
                <input className="od-input" placeholder={w.addressPlaceholder} value={form.address} onChange={(e) => setForm((f) => ({ ...f, address: e.target.value }))} />
              </div>
              <div className="od-field">
                <span className="od-label">Email</span>
                <input className="od-input" type="email" placeholder={w.emailPlaceholder} value={form.email} onChange={(e) => setForm((f) => ({ ...f, email: e.target.value }))} />
              </div>
              <div className="od-field">
                <span className="od-label">{kind === "GARAGE" ? "Délai de paiement (en compte)" : "Délai de paiement quand il achète en compte"}</span>
                <div className="nc-pay-quick" role="radiogroup" aria-label="Délai de paiement">
                  {PAYMENT_TERMS.map((d) => (
                    <button
                      key={d}
                      type="button"
                      role="radio"
                      aria-checked={form.terms === d}
                      className={`nc-chip${form.terms === d ? " nc-chip--on" : ""}`}
                      onClick={() => setForm((f) => ({ ...f, terms: d }))}
                    >
                      {PAYMENT_TERMS_LABEL[d]}
                    </button>
                  ))}
                </div>
                <span className="st-cmd-hint">
                  Les commandes « en compte » {w.termsOf} seront à régler sous {form.terms} jours.
                </span>
              </div>
              <div className="ga-modal-actions">
                <button type="button" className="od-btn od-btn--ghost" onClick={() => setModalOpen(false)} disabled={saving}>Annuler</button>
                <button type="submit" className="od-btn od-btn--primary" disabled={saving}>
                  {saving ? <Loader2 className="h-4 w-4 nc-spin" /> : <Plus className="h-4 w-4" />}
                  {saving ? "Enregistrement…" : w.create}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Respond to a devis */}
      {respond && (
        <div className="ga-modal-overlay" onClick={() => !respSaving && setRespond(null)}>
          <div className="ga-modal ga-modal--wide" onClick={(e) => e.stopPropagation()}>
            <div className="ga-modal-head">
              <h2 className="ga-modal-title">Devis — {respond.garageName}</h2>
              <button type="button" className="ga-modal-close" onClick={() => setRespond(null)} aria-label="Fermer">
                <X className="h-4 w-4" />
              </button>
            </div>
            <form className="ga-modal-form" onSubmit={submitRespond}>
              {respError && <div className="nc-error">{respError}</div>}
              <p className="ga-creds-hint">
                Pour chaque pièce, indiquez si elle est disponible et son prix de vente
                unitaire. Le garagiste recevra le devis et pourra l&apos;accepter.
              </p>
              <div className="ga-resp-lines">
                {respond.lines.map((l) => {
                  const st = respLines[l.id] ?? { disponible: true, unitPrice: 0 };
                  return (
                    <div key={l.id} className="ga-resp-line">
                      <div className="ga-resp-part">
                        <span className="rl-ref">{l.reference}</span>
                        <span className="rl-muted">{l.designation} · ×{l.quantity}</span>
                      </div>
                      <label className="ga-resp-toggle">
                        <input
                          type="checkbox"
                          checked={st.disponible}
                          onChange={(e) =>
                            setRespLines((p) => ({ ...p, [l.id]: { ...st, disponible: e.target.checked } }))
                          }
                        />
                        Disponible
                      </label>
                      <input
                        className="od-input ga-resp-price"
                        type="number"
                        min={0}
                        step="0.01"
                        placeholder="Prix U."
                        disabled={!st.disponible}
                        value={st.unitPrice || ""}
                        onChange={(e) =>
                          setRespLines((p) => ({ ...p, [l.id]: { ...st, unitPrice: Number(e.target.value) } }))
                        }
                      />
                    </div>
                  );
                })}
              </div>
              <div className="ga-modal-actions">
                <button type="button" className="od-btn od-btn--ghost" onClick={() => setRespond(null)} disabled={respSaving}>Annuler</button>
                <button type="submit" className="od-btn od-btn--primary" disabled={respSaving}>
                  {respSaving ? <Loader2 className="h-4 w-4 nc-spin" /> : <Send className="h-4 w-4" />}
                  {respSaving ? "Envoi…" : "Envoyer le devis"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
