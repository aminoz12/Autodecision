"use client";

import {
  AlertTriangle,
  Calendar,
  Check,
  ChevronDown,
  ChevronRight,
  Info,
  Loader2,
  Package,
  Plus,
  Printer,
  ShoppingCart,
  Trash2,
  Send,
  Truck,
  Upload,
  User,
  Zap,
} from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAuth } from "@/components/providers/AuthProvider";
import { createClient } from "@/lib/supabase/client";
import { createOrderWithLines } from "@/lib/data/orders";
import { PAYMENT_MODE_LABEL, PAYMENT_MODES, type PaymentMode } from "@/lib/data/payments";
import { dispatchOrderToLivreur, loadLivreurs, type Livreur } from "@/lib/data/livreurs";
import {
  createClientRecord,
  createGarage,
  loadClientCredits,
  loadClients,
  loadGarages,
  loadOrganizationSettings,
  loadSupplierOptions,
  type ClientCredit,
  type ClientOption,
  type GarageSummary,
  type OrganizationSettings,
  type SupplierOption,
} from "@/lib/data/saas";
import { OrderTicketCopies, type TicketData } from "@/components/print/OrderTicket";
import { matchClientByPhone, normPhone, updateParticulierClient } from "@/lib/data/clients";
import { finalizeOrderSav, loadOrderShelves, loadSavSettingsSafe, setOrderSavFields, type SavSettings } from "@/lib/data/sav";
import { RETURN_CONDITIONS_TEXT } from "@/lib/return-conditions";
import type { CreateOrderPayload } from "@/lib/types/api";
import { QuickAddDone, QuickAddModal, useQuickAdd } from "@/components/orders/QuickAdd";
import { clampMoney, eur, netUnit, receptionChoices, REGLEMENT_LABEL, todayISO, type PourQui, type Reglement } from "@/lib/order-form";
import { printTicket as printTicketPage } from "@/lib/print-ticket";
import { canalLabel, paymentTermsLabel } from "@/lib/constants/enums";
import { PhoneHint } from "@/components/ui/PhoneHint";
import { SupplierCartChecklist, cartSuppliersOf, type CartSupplier } from "@/components/orders/SupplierCartChecklist";
import { duplicateMessage, findDuplicate, type DuplicateCandidate } from "@/lib/data/client-duplicates";
import { phoneEntryError } from "@/lib/sms";

/* ------------------------------------------------------------------ */
/*  Constants                                                          */
/* ------------------------------------------------------------------ */

const CANAUX = ["MAGASIN", "TÉLÉPHONE", "INTERNET", "B2B", "AUTRE"] as const;
const PAIEMENT_LABEL: Record<string, { label: string; cls: string }> = {
  "PAYÉ": { label: "Payé", cls: "green" },
  PARTIEL: { label: "Acompte", cls: "amber" },
  "NON_PAYÉ": { label: "Non payé", cls: "red" },
};

const NEW_CLIENT = "__new__";

interface LineForm {
  nom_produit: string;
  reference: string;
  fournisseur_id: string;
  quantity: number;
  prix_achat: number;
  /** Gross unit price; the line discount applies to it. */
  prix_vente: number;
  /** Line discount in percent (0-100). */
  remise_pct?: number;
  retours_impossible?: boolean;
  consigne?: boolean;
  consigne_price?: number;
  /** Stock magasin line: the client took the part(s) right away. */
  client_a_pris?: boolean;
  pour_qui?: PourQui;
  garage_id?: string;
  comptoir_name?: string;
  comptoir_phone?: string;
}

const emptyLine: LineForm = {
  nom_produit: "",
  reference: "",
  fournisseur_id: "",
  quantity: 1,
  prix_achat: 0,
  prix_vente: 0,
};

/* ------------------------------------------------------------------ */
/*  Page                                                              */
/* ------------------------------------------------------------------ */

export default function NouvelleCommandePage() {
  const { user, profile } = useAuth();
  const supabase = useMemo(() => createClient(), []);

  const [clients, setClients] = useState<ClientOption[]>([]);
  const [suppliers, setSuppliers] = useState<SupplierOption[]>([]);
  const [garages, setGarages] = useState<GarageSummary[]>([]);

  /* ---- Client ---- */
  const [destineA, setDestineA] = useState<PourQui>("COMPTOIR");
  const [clientId, setClientId] = useState<string>(NEW_CLIENT);
  /** Client chosen in the list (or by deep link) — as opposed to one recognised by his number. */
  const pickedId = useRef<string | null>(null);
  const [clientName, setClientName] = useState("");
  const [clientPhone, setClientPhone] = useState("");
  const [clientEmail, setClientEmail] = useState("");
  const [immatriculation, setImmatriculation] = useState("");
  const [vehicleModel, setVehicleModel] = useState("");
  const [kilometrage, setKilometrage] = useState("");
  /* RGPD: opt-in to the maintenance reminders (« Relance d'entretien »), asked at the sale. */
  const [smsConsent, setSmsConsent] = useState(false);
  const [smsConsentTouched, setSmsConsentTouched] = useState(false);
  // Après-vente : ce qui doit être capturé à la vente (dix secondes, pas plus).
  const [savWarning, setSavWarning] = useState<string | null>(null);
  // Politique de reprise et délai de consigne : imprimés sur le ticket (null = module pas encore activé).
  const [savSettings, setSavSettings] = useState<SavSettings | null>(null);

  /* ---- Document ---- */
  const [canalVente, setCanalVente] = useState<string>("MAGASIN");

  /* ---- Lines ---- */
  const [lines, setLines] = useState<LineForm[]>([{ ...emptyLine }]);

  /* ---- Rajout rapide (quick-add modal) ---- */
  const quick = useQuickAdd({ supabase, clients, garages, savSettings, onClientsChanged: setClients });

  /* ---- Payment & delivery ---- */
  /** Règlement à la création : payée, non payée, ou portée au compte du garage. */
  const [reglement, setReglement] = useState<Reglement>("NON_PAYEE");
  /** Acompte (€) cashed now on a « Non payée » order; the rest is due at pick-up. */
  const [acompte, setAcompte] = useState(0);
  /** How the money taken now is paid: it goes into the cash journal with it. */
  const [payMode, setPayMode] = useState<PaymentMode | "">("");

  /* ---- Avoir as payment ---- */
  const [clientCredits, setClientCredits] = useState<ClientCredit[]>([]);
  const [avoirId, setAvoirId] = useState<string>("");
  const [avoirAmount, setAvoirAmount] = useState(0);
  /**
   * A picked avoir covers as much of the order as it can, following the total as
   * lines are added, until the cashier types an amount. (Picked before any priced
   * line, it used to stay at 0 € and was silently not used.)
   */
  const [avoirAuto, setAvoirAuto] = useState(false);

  /* ---- Status ---- */
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [createdRef, setCreatedRef] = useState<string | null>(null);
  /** Popup « panier validé » over the success screen, closed by the cashier (user, 2026-11-11). */
  const [ackOpen, setAckOpen] = useState(false);
  /** The suppliers whose cart the cashier must validate for the order just saved. */
  const [cartSuppliers, setCartSuppliers] = useState<CartSupplier[]>([]);
  const [createdId, setCreatedId] = useState<string | null>(null);
  const [createdTour, setCreatedTour] = useState<{ name: string; deliveryAt: string | null } | null>(null);
  /* « Livraison » (2026-10-19, user): a garage / PRO order can leave straight away
     with a livreur — no « Envoyer au livreur » click later in « Commande à livrer ». */
  const [livreurs, setLivreurs] = useState<Livreur[]>([]);
  const [deliverNow, setDeliverNow] = useState(false);
  const [deliverLivreurId, setDeliverLivreurId] = useState("");
  const [deliveredTo, setDeliveredTo] = useState<string | null>(null);
  /* Date de réception announced to the client, chosen right after saving (2026-10-18):
     J+1 / J+2 / J+3 or a free date, stored as the order's date promise. */
  const [receptionNeeded, setReceptionNeeded] = useState(false);
  const [receptionDate, setReceptionDate] = useState<string | null>(null);
  const [receptionDefault, setReceptionDefault] = useState<string | null>(null);
  const [receptionBusy, setReceptionBusy] = useState(false);
  const [receptionSaved, setReceptionSaved] = useState(false);
  const [receptionError, setReceptionError] = useState<string | null>(null);
  const [avoirWarning, setAvoirWarning] = useState<string | null>(null);
  /** Snapshot printed as a receipt-style ticket right after creation. */
  const [ticket, setTicket] = useState<TicketData | null>(null);
  const [orgSettings, setOrgSettings] = useState<OrganizationSettings | null>(null);

  useEffect(() => {
    if (!profile?.organization_id) return;
    loadOrganizationSettings(supabase, profile.organization_id)
      .then(setOrgSettings)
      .catch(() => {});
    loadSavSettingsSafe(supabase)
      .then((s) => setSavSettings(s.available ? s.settings : null))
      .catch(() => {});
  }, [supabase, profile?.organization_id]);

  /* ---- PDF auto-fill ---- */
  const fileRef = useRef<HTMLInputElement>(null);
  const [pdfBusy, setPdfBusy] = useState(false);
  const [pdfInfo, setPdfInfo] = useState<string | null>(null);

  /* ---- Load reference data ---- */
  // Livreurs for the « Livraison » switch; the last one used is remembered on this PC.
  useEffect(() => {
    const orgId = profile?.organization_id;
    if (!orgId) return;
    let cancelled = false;
    loadLivreurs(supabase, orgId, { activeOnly: true })
      .then((list) => {
        if (cancelled) return;
        setLivreurs(list);
        let saved: string | null = null;
        try {
          saved = localStorage.getItem("nc.livreur");
        } catch {
          /* private mode */
        }
        setDeliverLivreurId(saved && list.some((l) => l.id === saved) ? saved : (list[0]?.id ?? ""));
      })
      .catch(() => {
        /* the switch simply stays unavailable */
      });
    return () => {
      cancelled = true;
    };
  }, [supabase, profile?.organization_id]);

  useEffect(() => {
    if (!profile?.organization_id) return;
    let cancelled = false;
    const orgId = profile.organization_id;
    Promise.all([
      loadClients(supabase, orgId),
      loadSupplierOptions(supabase, orgId),
      loadGarages(supabase, orgId),
    ])
      .then(([cls, sups, gars]) => {
        if (cancelled) return;
        setClients(cls);
        setSuppliers(sups);
        setGarages(gars);
        // Deep link from Avoirs / Clients: /dashboard/nouvelle-commande?client=<id>&avoir=<id>
        const params = new URLSearchParams(window.location.search);
        const wantedClient = params.get("client");
        if (wantedClient) {
          const isGarage = gars.some((g) => g.id === wantedClient);
          const c = cls.find((x) => x.id === wantedClient);
          if (c) {
            setDestineA(isGarage ? gars.find((g) => g.id === wantedClient)?.kind ?? "GARAGE" : "COMPTOIR");
            pickedId.current = c.id;
            setClientId(c.id);
            setClientName(c.name);
            setClientPhone(c.phone ?? "");
            setClientEmail(c.email ?? "");
            setImmatriculation(c.immatriculation ?? "");
            setVehicleModel(c.vehicleModel ?? "");
          }
        }
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      cancelled = true;
    };
  }, [supabase, profile?.organization_id]);

  /* ---- Open avoirs of the selected client (usable as payment) ---- */
  useEffect(() => {
    setClientCredits([]);
    setAvoirId("");
    setAvoirAmount(0);
    setAvoirAuto(false);
    if (!profile?.organization_id || clientId === NEW_CLIENT) return;
    let cancelled = false;
    loadClientCredits(supabase, profile.organization_id, clientId)
      .then((credits) => {
        if (cancelled) return;
        setClientCredits(credits);
        // Deep link: preselect the avoir the cashier clicked on the Avoirs page.
        const wanted = new URLSearchParams(window.location.search).get("avoir");
        const credit = wanted ? credits.find((c) => c.id === wanted) : null;
        if (credit) {
          setAvoirId(credit.id);
          setAvoirAuto(true);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [supabase, profile?.organization_id, clientId]);

  /* ---- Existing records to pick from, filtered by destination ---- */
  const garageIds = useMemo(
    () => new Set(garages.map((g) => g.id)),
    [garages],
  );
  const destRecords = useMemo(() => {
    if (destineA !== "COMPTOIR") {
      // Garages or clients PRO, each in its own list.
      return garages.filter((g) => g.kind === destineA).map((g) => ({
        id: g.id,
        name: g.name,
        sub: g.city ?? undefined,
      }));
    }
    // Comptoir = regular clients (exclude garages).
    return clients
      .filter((c) => !garageIds.has(c.id))
      .map((c) => ({
        id: c.id,
        name: c.name,
        sub: c.immatriculation ?? undefined,
      }));
  }, [destineA, garages, clients, garageIds]);

  /* ---- Switch destination → clear the selected record ---- */
  const pickDestination = useCallback((value: PourQui) => {
    setDestineA(value);
    pickedId.current = null;
    setClientId(NEW_CLIENT);
  }, []);

  /** The vehicle last filled in from a client file — anything else was typed or read from a PDF. */
  const autoVehicle = useRef({ plate: "", model: "" });

  /* ---- Pick an existing client → prefill snapshot fields ---- */
  const pickClient = useCallback(
    (value: string) => {
      pickedId.current = value === NEW_CLIENT ? null : value;
      setClientId(value);
      if (value === NEW_CLIENT) return;
      const c = clients.find((x) => x.id === value);
      if (!c) return;
      setClientName(c.name);
      setClientPhone(c.phone ?? "");
      setClientEmail(c.email ?? "");
      // The vehicle follows the client file only while nobody typed (or imported)
      // another one. A garage brings a different vehicle with every order: its
      // file never replaces — and never erases — the plate of this order.
      const fromFile = garageIds.has(value) ? { plate: "", model: "" } : { plate: c.immatriculation ?? "", model: c.vehicleModel ?? "" };
      if (!immatriculation.trim() || immatriculation === autoVehicle.current.plate) {
        setImmatriculation(fromFile.plate);
        autoVehicle.current.plate = fromFile.plate;
      }
      if (!vehicleModel.trim() || vehicleModel === autoVehicle.current.model) {
        setVehicleModel(fromFile.model);
        autoVehicle.current.model = fromFile.model;
      }
    },
    [clients, garageIds, immatriculation, vehicleModel],
  );

  /* ---- Particulier recognised by phone → the order joins their file ---- */
  const knownClient = useMemo(() => {
    if (destineA !== "COMPTOIR") return null;
    return matchClientByPhone(
      clients.filter((c) => !garageIds.has(c.id)),
      clientPhone,
    );
  }, [destineA, clients, garageIds, clientPhone]);
  /* ---- A new file that would duplicate an existing one (2026-11-03) ----
     Espace Auto 92 got 17 groups of duplicates in a month: the same person
     retyped instead of picked, the same company once as garage and once as
     client PRO. The existing file is offered; saving a twin is refused. */
  const duplicateFiles = useMemo<DuplicateCandidate[]>(() => {
    const kinds = new Map(garages.map((g) => [g.id, g.kind] as const));
    const seen = new Set<string>();
    const all: DuplicateCandidate[] = [];
    for (const c of clients) {
      seen.add(c.id);
      all.push({ id: c.id, name: c.name, phone: c.phone, kind: kinds.get(c.id) ?? "PARTICULIER" });
    }
    for (const g of garages) {
      if (!seen.has(g.id)) all.push({ id: g.id, name: g.name, phone: g.phone, kind: g.kind });
    }
    return all;
  }, [clients, garages]);
  const duplicate = useMemo(() => {
    if (clientId !== NEW_CLIENT) return null;
    return findDuplicate(duplicateFiles, {
      name: clientName,
      phone: clientPhone,
      kind: destineA === "COMPTOIR" ? "PARTICULIER" : destineA,
    });
  }, [clientId, duplicateFiles, clientName, clientPhone, destineA]);
  /** « Utiliser cette fiche » : the order goes to the existing file, in its own category. */
  const useDuplicate = useCallback(() => {
    if (!duplicate) return;
    const kind: PourQui = duplicate.record.kind === "PARTICULIER" ? "COMPTOIR" : duplicate.record.kind;
    if (kind !== destineA) setDestineA(kind);
    pickClient(duplicate.record.id);
  }, [duplicate, destineA, pickClient]);

  /** The linked particulier's file will get this number on save (null when it already has it). */
  const phoneUpdateFor = useCallback(
    (id: string): { id: string; phone: string } | null => {
      const file = clients.find((c) => c.id === id);
      const typed = clientPhone.trim();
      if (!file || garageIds.has(id) || !typed || normPhone(file.phone) === normPhone(typed)) return null;
      return { id, phone: typed };
    },
    [clients, garageIds, clientPhone],
  );

  /** The particulier this order will be linked to (phone match or picked). */
  const linkedParticulier = useMemo(() => {
    if (destineA !== "COMPTOIR") return null;
    if (knownClient) return knownClient;
    if (clientId === NEW_CLIENT) return null;
    return clients.find((c) => c.id === clientId && !garageIds.has(c.id)) ?? null;
  }, [destineA, knownClient, clientId, clients, garageIds]);

  // A client who already agreed to the SMS reminders keeps the box ticked
  // (the vendeur can still untick it). Silent before the SAV migration.
  const linkedParticulierId = linkedParticulier?.id ?? null;
  useEffect(() => {
    if (!linkedParticulierId || smsConsentTouched) return;
    let alive = true;
    void supabase
      .from("clients")
      .select("sms_marketing_consent")
      .eq("id", linkedParticulierId)
      .maybeSingle()
      .then(({ data }) => {
        if (alive && (data as { sms_marketing_consent?: boolean } | null)?.sms_marketing_consent === true) setSmsConsent(true);
      });
    return () => {
      alive = false;
    };
  }, [supabase, linkedParticulierId, smsConsentTouched]);


  // Id set by the phone match (a manual pick from the list is never undone).
  const phoneMatchedId = useRef<string | null>(null);
  useEffect(() => {
    if (destineA !== "COMPTOIR") return;
    if (!knownClient) {
      // The number no longer matches anyone. A client linked only by his
      // number is let go (another person is being typed); a client the
      // cashier PICKED keeps the order — he is correcting the number, and the
      // file is updated on save (user, 2026-10-19).
      if (phoneMatchedId.current && clientId === phoneMatchedId.current && pickedId.current !== clientId) {
        setClientId(NEW_CLIENT);
      }
      phoneMatchedId.current = null;
      return;
    }
    phoneMatchedId.current = knownClient.id;
    setClientId(knownClient.id);
    // Prefill only what the cashier has not typed yet.
    if (!clientName.trim()) setClientName(knownClient.name);
    if (!clientEmail.trim() && knownClient.email) setClientEmail(knownClient.email);
    if (!immatriculation.trim() && knownClient.immatriculation) {
      setImmatriculation(knownClient.immatriculation);
    }
    if (!vehicleModel.trim() && knownClient.vehicleModel) setVehicleModel(knownClient.vehicleModel);
  }, [destineA, knownClient, clientId, clientName, clientEmail, immatriculation, vehicleModel]);

  /* ---- Line helpers ---- */
  const setLine = useCallback(
    (idx: number, field: keyof LineForm, value: string | number | boolean) => {
      setLines((prev) =>
        prev.map((l, i) => (i === idx ? { ...l, [field]: value } : l)),
      );
    },
    [],
  );
  const addLine = useCallback(
    () => setLines((prev) => [...prev, { ...emptyLine }]),
    [],
  );
  const removeLine = useCallback((idx: number) => {
    setLines((prev) => prev.filter((_, i) => i !== idx));
    setSelectedLines(new Set());
  }, []);

  /* ---- Multi-selection: apply one action to several lines at once ---- */
  const [selectedLines, setSelectedLines] = useState<Set<number>>(new Set());
  const [bulkSupplier, setBulkSupplier] = useState("");
  const allLinesSelected = lines.length > 0 && lines.every((_, i) => selectedLines.has(i));
  const toggleLine = useCallback((idx: number) => {
    setSelectedLines((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  }, []);
  const toggleAllLines = useCallback(() => {
    setSelectedLines((prev) =>
      lines.every((_, i) => prev.has(i)) ? new Set() : new Set(lines.map((_, i) => i)),
    );
  }, [lines]);
  /** Patch every selected line with the same fields. */
  const applyToSelected = useCallback(
    (patch: Partial<LineForm>) => {
      setLines((prev) => prev.map((l, i) => (selectedLines.has(i) ? { ...l, ...patch } : l)));
    },
    [selectedLines],
  );
  const removeSelected = useCallback(() => {
    setLines((prev) => {
      const kept = prev.filter((_, i) => !selectedLines.has(i));
      return kept.length > 0 ? kept : [{ ...emptyLine }];
    });
    setSelectedLines(new Set());
  }, [selectedLines]);
  const selectedCount = selectedLines.size;
  const selectedAll = (field: keyof LineForm) =>
    selectedCount > 0 && lines.every((l, i) => !selectedLines.has(i) || Boolean(l[field]));

  /* ---- Money ---- */
  const consigneTotal = useMemo(
    () =>
      lines.reduce(
        (s, l) => s + (l.consigne ? l.quantity * (l.consigne_price || 0) : 0),
        0,
      ),
    [lines],
  );
  /* Parts subtotal at net prices (line discounts applied), then the order
   * discount (remise en pied, never more than the parts), then deposits. */
  const partsTotal = useMemo(
    () => lines.reduce((s, l) => s + l.quantity * netUnit(l.prix_vente, l.remise_pct), 0),
    [lines],
  );
  const lineDiscountTotal = useMemo(
    () => lines.reduce((s, l) => s + l.quantity * (l.prix_vente - netUnit(l.prix_vente, l.remise_pct)), 0),
    [lines],
  );
  // Order total = parts (net of line discounts) + returnable deposits (consigne).
  const total = Math.round((partsTotal + consigneTotal) * 100) / 100;
  const selectedCredit = useMemo(
    () => clientCredits.find((c) => c.id === avoirId) ?? null,
    [clientCredits, avoirId],
  );
  /* ---- Payment maths — one chain, every field derives from it:
   *   total − avoir déduit = reste après avoir
   *   reste après avoir − montant payé = reste à payer
   *   statut = Payé (rien à payer) / Acompte (une partie réglée) / Non payé
   * The avoir is applied first and the cash is capped to what is left, so
   * the amounts can never contradict each other. ---- */
  /** Most the avoir can cover on this order. */
  const avoirCap = selectedCredit ? Math.min(selectedCredit.remaining, total) : 0;
  const avoirApplied = selectedCredit
    ? avoirAuto
      ? avoirCap
      : Math.min(Math.max(0, avoirAmount), selectedCredit.remaining, total)
    : 0;
  const dueAfterAvoir = Math.max(0, total - avoirApplied);
  /* "En compte": nothing is cashed now, the garage settles within its terms. */
  const onAccount = reglement === "EN_COMPTE";
  /* "Payée": everything left after the avoir is cashed now. "Non payée": only
   * the acompte typed by the cashier (capped to what is due). "En compte": nothing. */
  const paidEffective =
    reglement === "PAYEE" ? dueAfterAvoir : reglement === "NON_PAYEE" ? Math.min(Math.max(0, acompte), dueAfterAvoir) : 0;
  const remaining = Math.max(0, dueAfterAvoir - paidEffective);
  const effectiveStatut =
    total > 0 && remaining <= 0
      ? "PAYÉ"
      : paidEffective + avoirApplied > 0
        ? "PARTIEL"
        : "NON_PAYÉ";
  const paiement =
    onAccount && remaining > 0
      ? { label: "En compte", cls: "violet" }
      : PAIEMENT_LABEL[effectiveStatut];
  const selectedGarage = useMemo(
    () => (destineA !== "COMPTOIR" ? garages.find((g) => g.id === clientId) ?? null : null),
    [destineA, garages, clientId],
  );
  /** Due date the DB will stamp on an on-account order (today + garage terms). */
  const accountDueDate = useMemo(() => {
    if (!onAccount || !selectedGarage) return null;
    const d = new Date();
    d.setDate(d.getDate() + selectedGarage.paymentTermsDays);
    return d;
  }, [onAccount, selectedGarage]);

  // A garage order is always carried by its account; a walk-in client is
  // either paid or not paid at the counter. The choice follows the destination.
  useEffect(() => {
    // A garage buys on account; a counter client pays at the counter; a client PRO does either.
    if (destineA === "GARAGE" && reglement !== "EN_COMPTE") setReglement("EN_COMPTE");
    if (destineA === "COMPTOIR" && reglement === "EN_COMPTE") setReglement("NON_PAYEE");
  }, [reglement, destineA]);
  /** Choices offered for the current destination. */
  const availableReglements: Reglement[] =
    destineA === "GARAGE" ? ["EN_COMPTE"] : destineA === "PRO" ? ["PAYEE", "NON_PAYEE", "EN_COMPTE"] : ["PAYEE", "NON_PAYEE"];
  // Typing is clamped in the inputs, but caps can also shrink afterwards
  // (a line removed, a smaller avoir picked): keep the stored values legal.
  useEffect(() => {
    if (avoirAmount > avoirCap) setAvoirAmount(avoirCap);
  }, [avoirAmount, avoirCap]);
  useEffect(() => {
    if (acompte > dueAfterAvoir) setAcompte(Math.max(0, dueAfterAvoir));
  }, [acompte, dueAfterAvoir]);

  const pickAvoir = useCallback(
    (id: string) => {
      setAvoirId(id);
      // Default: use as much of the avoir as the order allows (it follows the total).
      setAvoirAmount(0);
      setAvoirAuto(clientCredits.some((c) => c.id === id));
    },
    [clientCredits],
  );

  /* ---- PDF auto-fill: parse an uploaded bon de commande ---- */
  async function handlePdfUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setPdfBusy(true);
    setError(null);
    setPdfInfo(null);
    try {
      const { extractOrderFromPdf } = await import("@/lib/pdf/order-pdf");
      const parsed = await extractOrderFromPdf(file);
      if (parsed.filled.length === 0) {
        setError(
          "Aucune donnée reconnue dans ce PDF. Vérifiez qu'il contient bien un bon de commande avec du texte (pas un scan image).",
        );
        return;
      }
      if (parsed.clientName) {
        const wanted = parsed.clientName.trim().toLowerCase();
        const existing = clients.find((c) => c.name.trim().toLowerCase() === wanted);
        // A devis made out to a garage: the order goes to that garage.
        if (existing && garageIds.has(existing.id)) setDestineA(garages.find((g) => g.id === existing.id)?.kind ?? "GARAGE");
        setClientId(existing?.id ?? NEW_CLIENT);
        setClientName(existing?.name ?? parsed.clientName);
      }
      if (parsed.phone) setClientPhone(parsed.phone);
      if (parsed.email) setClientEmail(parsed.email);
      if (parsed.plate) setImmatriculation(parsed.plate);
      if (parsed.vehicle) setVehicleModel(parsed.vehicle);
      // "Kilométrage : 0" on a devis means unknown — leave the field empty.
      const km = (parsed.mileage ?? "").replace(/\D/g, "");
      if (km && Number(km) > 0) setKilometrage(km);
      // Date de commande always stays today's date (never the devis date).
      if (parsed.canal) setCanalVente(parsed.canal);
      if (parsed.lines.length > 0) {
        // Fournisseur is intentionally not read from the PDF.
        setLines(
          parsed.lines.map((l) => ({
            nom_produit: l.designation,
            reference: l.reference,
            fournisseur_id: "",
            quantity: l.quantity,
            prix_achat: l.prixAchat,
            prix_vente: l.prixVente,
          })),
        );
      }
      const source = parsed.devisNumber
        ? `Devis ${parsed.devisNumber}${parsed.clientNumber ? ` (client n° ${parsed.clientNumber})` : ""} lu`
        : "PDF lu";
      setPdfInfo(
        `${source} — rempli : ${parsed.filled.filter((f) => f !== "date").join(", ")}. Il reste à choisir le fournisseur de chaque pièce.`,
      );
    } catch (err) {
      setError(
        err instanceof Error
          ? `Lecture du PDF impossible : ${err.message}`
          : "Lecture du PDF impossible.",
      );
    } finally {
      setPdfBusy(false);
    }
  }

  /* ---- Submit ---- */
  // A double click or a second Enter must not create the order twice: the
  // guard is set before the first await (« saving » only disables the button
  // on the next render, after the session check has gone to the network).
  const submitting = useRef(false);
  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (submitting.current) return;
    submitting.current = true;
    try {
      await submitOrder();
    } finally {
      submitting.current = false;
    }
  }

  async function submitOrder() {
    // Resolve the user live from Supabase — the context `user` can lag behind
    // a valid session right after navigation, which previously surfaced a
    // misleading "Utilisateur non connecté." on submit.
    const {
      data: { user: liveUser },
    } = await supabase.auth.getUser();
    const userId = liveUser?.id ?? user?.id;
    if (!userId) {
      setError("Session expirée. Reconnectez-vous puis réessayez.");
      return;
    }
    if (!profile?.organization_id) {
      setError(
        "Aucun magasin associé à ce compte (profil introuvable). Reconnectez-vous ou contactez l'administrateur.",
      );
      return;
    }
    if (!clientName.trim()) {
      setError("Renseignez le nom du client.");
      return;
    }
    if (lines.some((l) => l.nom_produit.trim() && !l.reference.trim())) {
      setError("La référence de chaque pièce est obligatoire.");
      return;
    }
    const validLines = lines.filter(
      (l) => l.nom_produit.trim() && l.reference.trim(),
    );
    if (destineA === "COMPTOIR" && !clientPhone.trim()) {
      setError(
        "Indiquez le téléphone du client : c'est ce qui le reconnaît dans le fichier Clients particuliers.",
      );
      return;
    }
    // A number that cannot receive the « commande prête » SMS never enters an order.
    const phoneProblem = phoneEntryError(clientPhone, { mobile: destineA === "COMPTOIR" });
    if (phoneProblem) {
      setError(phoneProblem);
      return;
    }
    if (validLines.length === 0) {
      setError(
        "Ajoutez au moins une pièce avec une désignation et une référence.",
      );
      return;
    }
    // Money taken now is written to the cash journal with its mode.
    if (paidEffective > 0 && !payMode) {
      setError("Choisissez le mode de paiement : espèces, carte, chèque ou virement.");
      return;
    }

    setSaving(true);
    setError(null);
    try {
      const orgId = profile.organization_id;

      // Resolve the client id — create a new client record if needed.
      let resolvedClientId: string | undefined =
        clientId === NEW_CLIENT ? undefined : clientId;
      // An existing particulier whose number was corrected on this form: the
      // file takes the new number (already checked: a mobile), so the next
      // order recognises him and the SMS reaches him. Before the order, so a
      // refusal is shown here rather than leaving a file half updated.
      const phoneToSync = destineA === "COMPTOIR" && resolvedClientId ? phoneUpdateFor(resolvedClientId) : null;
      if (phoneToSync) {
        await updateParticulierClient(supabase, orgId, phoneToSync.id, { phone: phoneToSync.phone });
        setClients((prev) => prev.map((c) => (c.id === phoneToSync.id ? { ...c, phone: phoneToSync.phone } : c)));
      }
      if (!resolvedClientId && duplicate) {
        throw new Error(`${duplicateMessage(duplicate)} Cliquez sur « Utiliser cette fiche », ou corrigez le nom et le numéro.`);
      }
      if (!resolvedClientId) {
        if (destineA === "COMPTOIR") {
          const created = await createClientRecord(supabase, orgId, {
            name: clientName,
            phone: clientPhone,
            email: clientEmail,
            immatriculation,
            vehicleModel,
          });
          resolvedClientId = created.id;
        } else {
          // A new garage or client PRO is a professional account (en compte, 30 days by default).
          resolvedClientId = await createGarage(supabase, orgId, { name: clientName, phone: clientPhone, email: clientEmail, kind: destineA });
        }
        // The file now exists: if the order is refused below, the next try
        // reuses it instead of creating another one (RUSSELL BELLGARDE ×4).
        pickedId.current = resolvedClientId;
        setClientId(resolvedClientId);
      }

      const payload: CreateOrderPayload = {
        // Stamped at the moment the order is sent (time comes from createdAt).
        date_commande: todayISO(),
        canal_vente: canalVente,
        client_id: resolvedClientId,
        client_phone: clientPhone.trim() || "-",
        client_email: clientEmail.trim() || undefined,
        immatriculation: immatriculation.trim() || undefined,
        vehicle_model: vehicleModel.trim() || undefined,
        kilometrage: kilometrage.trim() ? Number(kilometrage.replace(/\D/g, "")) : undefined,
        lines: validLines.map((l) => ({
          nom_produit: l.nom_produit.trim(),
          reference: l.reference.trim(),
          fournisseur_id: l.fournisseur_id || undefined,
          quantity: l.quantity || 1,
          a_commander_pour_livreur: Boolean(l.fournisseur_id),
          depuis_magasin: !l.fournisseur_id,
          retour_impossible: Boolean(l.retours_impossible),
          consigne: Boolean(l.consigne),
          consigne_price: l.consigne ? l.consigne_price || 0 : undefined,
          qte_remise: !l.fournisseur_id && l.client_a_pris ? l.quantity || 1 : 0,
          prix_achat_unitaire: l.prix_achat || 0,
          prix_brut_unitaire: l.prix_vente || 0,
          remise_pct: l.remise_pct || 0,
          prix_vente_unitaire: netUnit(l.prix_vente || 0, l.remise_pct),
        })),
        devis: false,
        statut_paiement: effectiveStatut,
        mode_paiement: onAccount ? "EN_COMPTE" : paidEffective > 0 && payMode ? payMode : undefined,
        montant_paye: paidEffective || 0,
        avance_payee: 0,
        avoir_id: avoirApplied > 0 ? avoirId : undefined,
        avoir_applique: avoirApplied > 0 ? avoirApplied : undefined,
        // Every order goes straight to the delivery flow (Commande à livrer).
        envoyer_au_livreur: true,
        statut_livreur: "EN_ATTENTE",
        bl: false,
      };

      const order = await createOrderWithLines(
        supabase,
        userId,
        orgId,
        payload,
      );
      // Champs après-vente : jamais bloquants — la commande existe déjà.
      let promisedDefault: string | null = null;
      try {
        if (destineA === "COMPTOIR" && smsConsentTouched) {
          await setOrderSavFields(supabase, order.id, { smsMarketingConsent: smsConsent });
        }
        await finalizeOrderSav(supabase, order.id);
        // The default date promise (arrival of the last awaited part), offered on the next screen.
        promisedDefault = (await loadOrderShelves(supabase, orgId, [order.id])).get(order.id)?.promisedDate ?? null;
      } catch (savErr) {
        if (!(savErr instanceof Error && savErr.name === "SavUnavailableError")) {
          setSavWarning(savErr instanceof Error ? savErr.message : String(savErr));
        }
      }
      setCreatedId(order.id);
      setReceptionNeeded(validLines.some((l) => l.fournisseur_id || !l.client_a_pris));
      setReceptionDefault(promisedDefault);
      setReceptionDate(promisedDefault);
      setReceptionSaved(false);
      setReceptionError(null);
      setCreatedRef(order.ref_demande);
      setCartSuppliers(cartSuppliersOf(validLines.map((l) => ({ supplierId: l.fournisseur_id || null })), suppliers));
      setAckOpen(true);
      setCreatedTour({ name: order.tourName, deliveryAt: order.deliveryAt });
      // « Livraison » ticked: the order leaves with the chosen livreur right now (🚚).
      if (deliverNow && destineA !== "COMPTOIR" && deliverLivreurId) {
        try {
          await dispatchOrderToLivreur(supabase, order.id, deliverLivreurId);
          setDeliveredTo(livreurs.find((l) => l.id === deliverLivreurId)?.name ?? "le livreur");
        } catch (dErr) {
          setDeliveredTo(null);
          setSavWarning(`Commande créée, mais pas envoyée en livraison : ${dErr instanceof Error ? dErr.message : String(dErr)}. Envoyez-la depuis « Commande à livrer ».`);
        }
      } else {
        setDeliveredTo(null);
      }
      setAvoirWarning(order.avoirWarning ?? null);
      setTicket({
        ref: order.ref_demande,
        createdAt: new Date().toISOString(),
        vendeur: profile.display_name || null,
        tourName: order.tourName || null,
        deliveryAt: order.deliveryAt,
        clientName: clientName.trim(),
        clientPhone: clientPhone.trim() || null,
        plate: immatriculation.trim() || null,
        vehicleModel: vehicleModel.trim() || null,
        kilometrage: kilometrage.trim() ? Number(kilometrage.replace(/\D/g, "")) : null,
        lines: validLines.map((l) => ({
          reference: l.reference.trim(),
          designation: l.nom_produit.trim(),
          quantity: l.quantity || 1,
          prixVente: netUnit(l.prix_vente || 0, l.remise_pct),
          retourPossible: !l.retours_impossible,
          taken: !l.fournisseur_id && Boolean(l.client_a_pris),
        })),
        total,
        avoirApplique: avoirApplied,
        paye: paidEffective,
        reste: remaining,
        statutPaiement: effectiveStatut,
        modePaiement: onAccount ? "EN_COMPTE" : paidEffective > 0 && payMode ? payMode : null,
        echeance: accountDueDate ? accountDueDate.toISOString().slice(0, 10) : null,
        promisedDate: promisedDefault,
        returnPolicy: savSettings?.returnPolicyText || RETURN_CONDITIONS_TEXT,
        consigneDeadline:
          savSettings && validLines.some((l) => l.consigne)
            ? new Date(Date.now() + savSettings.consigneClientDays * 86_400_000).toISOString().slice(0, 10)
            : null,
      });
      // Refresh client list in case a new one was created.
      void loadClients(supabase, orgId).then(setClients).catch(() => {});
    } catch (err: unknown) {
      setError(
        err instanceof Error
          ? err.message
          : "Erreur lors de la création de la commande.",
      );
    } finally {
      setSaving(false);
    }
  }

  /** The cashier announces the date: saved at once as the order's date promise, printed on the ticket. */
  async function chooseReception(date: string) {
    if (!createdId || receptionBusy) return;
    setReceptionBusy(true);
    setReceptionError(null);
    try {
      await setOrderSavFields(supabase, createdId, { promisedDate: date });
      setReceptionDate(date);
      setReceptionSaved(true);
      setTicket((t) => (t ? { ...t, promisedDate: date } : t));
    } catch (err) {
      setReceptionError(err instanceof Error ? err.message : String(err));
    } finally {
      setReceptionBusy(false);
    }
  }

  function printTicket() {
    if (ticket) printTicketPage(ticket.ref);
  }

  function resetForm() {
    setDestineA("COMPTOIR");
    pickedId.current = null;
    setClientId(NEW_CLIENT);
    setClientName("");
    setClientPhone("");
    setClientEmail("");
    setImmatriculation("");
    setVehicleModel("");
    setKilometrage("");
    setSmsConsent(false);
    setSmsConsentTouched(false);
    setSavWarning(null);
    setCanalVente("MAGASIN");
    setLines([{ ...emptyLine }]);
    setReglement("NON_PAYEE");
    setPayMode("");
    setAcompte(0);
    setAvoirId("");
    setAvoirAmount(0);
    setAvoirAuto(false);
    setError(null);
    setCreatedRef(null);
    setAckOpen(false);
    setCartSuppliers([]);
    setCreatedId(null);
    setCreatedTour(null);
    setDeliverNow(false);
    setDeliveredTo(null);
    setReceptionNeeded(false);
    setReceptionDate(null);
    setReceptionDefault(null);
    setReceptionSaved(false);
    setReceptionError(null);
    setAvoirWarning(null);
    setTicket(null);
  }

  /* ---------------------------------------------------------------- */
  /*  Success screen                                                   */
  /* ---------------------------------------------------------------- */

  if (createdRef) {
    return (
      <div className="od-page">
        {ackOpen && (
          <SupplierCartChecklist
            orderRef={createdRef}
            vendeur={profile?.display_name ?? null}
            suppliers={cartSuppliers}
            onDone={() => setAckOpen(false)}
          />
        )}
        <div className="od-card nc-success">
          <span className="nc-success-icon">
            <Check className="h-8 w-8" />
          </span>
          <h2 className="nc-success-title">Commande créée</h2>
          <p className="nc-success-sub">
            La commande <strong>{createdRef}</strong> a bien été envoyée en livraison.
          </p>
          {deliveredTo && (
            <p className="nc-success-tour nc-success-tour--deliver">
              <Truck className="h-4 w-4" />
              En cours de livraison par {deliveredTo} : plus rien à faire dans « Commande à livrer ».
            </p>
          )}
          {createdTour?.deliveryAt && (
            <p className="nc-success-tour">
              <Truck className="h-4 w-4" />
              {createdTour.name} — livraison prévue le{" "}
              {new Date(createdTour.deliveryAt).toLocaleString("fr-FR", {
                weekday: "long",
                day: "2-digit",
                month: "2-digit",
                hour: "2-digit",
                minute: "2-digit",
              })}
            </p>
          )}
          {receptionNeeded && createdId && (
            <div className="nc-reception" role="group" aria-labelledby="nc-reception-title">
              <p className="nc-reception-title" id="nc-reception-title">
                <Calendar className="h-4 w-4" />
                Date de réception annoncée au client
              </p>
              <div className="nc-reception-chips">
                {receptionChoices().map((c) => (
                  <button
                    key={c.label}
                    type="button"
                    className={`nc-reception-chip${receptionDate === c.date ? " nc-reception-chip--active" : ""}`}
                    disabled={receptionBusy}
                    onClick={() => void chooseReception(c.date)}
                  >
                    <strong>{c.label}</strong>
                    <small>{c.day}</small>
                  </button>
                ))}
                <label className="nc-reception-free">
                  <span>Date libre</span>
                  <input
                    type="date"
                    className="od-input"
                    min={todayISO()}
                    value={receptionDate ?? ""}
                    disabled={receptionBusy}
                    onChange={(e) => {
                      if (e.target.value) void chooseReception(e.target.value);
                    }}
                  />
                </label>
              </div>
              <p className="nc-reception-note">
                {receptionBusy
                  ? "Enregistrement…"
                  : receptionSaved && receptionDate
                    ? `Enregistré : réception annoncée le ${new Date(receptionDate + "T12:00:00").toLocaleDateString("fr-FR", { weekday: "long", day: "2-digit", month: "2-digit" })}.`
                    : receptionDefault
                      ? `Par défaut : le ${new Date(receptionDefault + "T12:00:00").toLocaleDateString("fr-FR", { weekday: "long", day: "2-digit", month: "2-digit" })} (arrivée prévue de la dernière pièce). Changez-la si vous avez annoncé autre chose.`
                      : "Choisissez la date annoncée au client : elle est imprimée sur le ticket et suivie dans « Commande à préparer »."}
              </p>
              {receptionError && <div className="nc-error">{receptionError}</div>}
            </div>
          )}
          {avoirWarning && <div className="nc-error">{avoirWarning}</div>}
          {savWarning && <p className="nc-hint">Après-vente : {savWarning}</p>}
          <div className="nc-success-actions">
            {ticket && (
              <button
                type="button"
                className="od-btn od-btn--primary"
                onClick={printTicket}
              >
                <Printer className="h-4 w-4" />
                Imprimer le ticket
              </button>
            )}
            <button
              type="button"
              className="od-btn od-btn--ghost"
              onClick={resetForm}
            >
              <Plus className="h-4 w-4" />
              Nouvelle commande
            </button>
            <Link href="/dashboard" className="od-btn od-btn--ghost">
              Retour au tableau de bord
            </Link>
          </div>
        </div>
        {ticket && (
          <div className="tk-preview">
            <OrderTicketCopies org={orgSettings} data={ticket} />
          </div>
        )}
      </div>
    );
  }

  if (quick.done) return <QuickAddDone quick={quick} orgSettings={orgSettings} suppliers={suppliers} vendeur={profile?.display_name ?? null} />;

  /* ---------------------------------------------------------------- */
  /*  Form                                                             */
  /* ---------------------------------------------------------------- */

  return (
    <>
    <form className="od-page nc-page" onSubmit={handleSubmit}>
      {/* Breadcrumb + title */}
      <nav className="od-breadcrumb">
        <Link href="/dashboard">Tableau de bord</Link>
        <span className="od-breadcrumb-sep">
          <ChevronRight className="h-3.5 w-3.5" />
        </span>
        <span className="od-breadcrumb-current">Nouvelle commande</span>
      </nav>

      <div className="od-title-row">
        <div>
          <h1 className="od-title nc-title">
            <span className="nc-title-icon"><ShoppingCart className="h-5 w-5" /></span>
            Nouvelle commande
          </h1>
          <div className="od-meta">
            <span className="od-meta-item">
              <Calendar className="h-4 w-4" />
              {new Date().toLocaleString("fr-FR", { weekday: "long", day: "2-digit", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit" })}
            </span>
          </div>
        </div>
        <div className="od-title-actions">
          <input
            ref={fileRef}
            type="file"
            accept="application/pdf"
            className="hidden"
            onChange={handlePdfUpload}
          />
          <button
            type="button"
            className="od-btn od-btn--ghost"
            onClick={() => fileRef.current?.click()}
            disabled={pdfBusy}
          >
            {pdfBusy ? (
              <Loader2 className="h-4 w-4 nc-spin" />
            ) : (
              <Upload className="h-4 w-4" />
            )}
            {pdfBusy ? "Lecture du PDF…" : "Importer un bon (PDF)"}
          </button>
          <Link href="/dashboard" className="od-btn od-btn--ghost">
            Annuler
          </Link>
          <button
            type="button"
            className="od-btn od-btn--accent"
            onClick={quick.open}
          >
            <Zap className="h-4 w-4" />
            Rajout rapide
          </button>
        </div>
      </div>

      {error && <div className="nc-error">{error}</div>}
      {pdfInfo && <div className="nc-ok">{pdfInfo}</div>}

      {/* ---- Client ---- */}
      <section className="od-card">
        <div className="od-card-title">
          <User className="h-4 w-4" />
          Client
        </div>
        <div className="nc-grid">
          <div className="od-field nc-col-2">
            <span className="od-label">Destiné à</span>
            <div className="od-select">
              <select
                value={destineA}
                onChange={(e) => pickDestination(e.target.value as PourQui)}
              >
                <option value="COMPTOIR">Client comptoir</option>
                <option value="GARAGE">Garage</option>
                <option value="PRO">Client PRO</option>
              </select>
              <ChevronDown className="h-4 w-4" />
            </div>
          </div>
          <div className="od-field">
            <span className="od-label">Canal de vente</span>
            <div className="od-select">
              <select value={canalVente} onChange={(e) => setCanalVente(e.target.value)}>
                {CANAUX.map((c) => (
                  <option key={c} value={c}>
                    {canalLabel(c)}
                  </option>
                ))}
              </select>
              <ChevronDown className="h-4 w-4" />
            </div>
          </div>
          <div className="od-field nc-col-2">
            <span className="od-label">
              {destineA === "GARAGE" ? "Garage existant" : destineA === "PRO" ? "Client PRO existant" : "Client existant"}
            </span>
            <div className="od-select">
              <select
                value={clientId}
                onChange={(e) => pickClient(e.target.value)}
              >
                <option value={NEW_CLIENT}>
                  {destineA === "GARAGE" ? "— Nouveau garage —" : destineA === "PRO" ? "— Nouveau client PRO —" : "— Nouveau client —"}
                </option>
                {destRecords.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                    {r.sub ? ` · ${r.sub}` : ""}
                  </option>
                ))}
              </select>
              <ChevronDown className="h-4 w-4" />
            </div>
          </div>
          <div className="od-field nc-col-2">
            <span className="od-label">Nom du client <span className="od-req">*</span></span>
            <input
              className="od-input"
              placeholder={destineA === "GARAGE" ? "GARAGE MARTIN" : destineA === "PRO" ? "TAXIS DUPONT SARL" : "Jean Dupont"}
              value={clientName}
              onChange={(e) => {
                setClientName(e.target.value);
                // A particulier is recognised by phone; typing a new name
                // while a garage was picked starts a new record. A picked
                // particulier stays only through his number from here on, so
                // « pick, new name, new number » never rewrites his file.
                pickedId.current = null;
                if (clientId !== NEW_CLIENT && clientId !== phoneMatchedId.current) {
                  setClientId(NEW_CLIENT);
                }
              }}
            />
          </div>
          <div className="od-field">
            <span className="od-label">
              Téléphone
              {destineA === "COMPTOIR" && <span className="od-req"> *</span>}
            </span>
            <input
              className="od-input"
              placeholder="06 12 34 56 78"
              value={clientPhone}
              onChange={(e) => setClientPhone(e.target.value)}
            />
            <PhoneHint value={clientPhone} mobile={destineA === "COMPTOIR"} />
          </div>
          <div className="od-field">
            <span className="od-label">Email</span>
            <input
              className="od-input"
              type="email"
              placeholder="contact@garage.fr"
              value={clientEmail}
              onChange={(e) => setClientEmail(e.target.value)}
            />
          </div>
          <div className="od-field">
            <span className="od-label">Immatriculation</span>
            <input
              className="od-input"
              placeholder="AA-123-BB"
              value={immatriculation}
              onChange={(e) => setImmatriculation(e.target.value)}
            />
          </div>
          <div className="od-field">
            <span className="od-label">Véhicule</span>
            <input
              className="od-input"
              placeholder="Renault Master"
              value={vehicleModel}
              onChange={(e) => setVehicleModel(e.target.value)}
            />
          </div>
          <div className="od-field">
            <span className="od-label">Kilométrage</span>
            <input
              className="od-input"
              type="number"
              min={0}
              step={1}
              inputMode="numeric"
              placeholder="km"
              value={kilometrage}
              onChange={(e) => setKilometrage(e.target.value)}
            />
          </div>
        </div>
        {destineA === "COMPTOIR" && (
          <label className="sav-check nc-consent">
            <input
              type="checkbox"
              checked={smsConsent}
              onChange={(e) => {
                setSmsConsent(e.target.checked);
                setSmsConsentTouched(true);
              }}
            />
            Le client accepte nos rappels d&apos;entretien par SMS
          </label>
        )}
        {linkedParticulier ? (
          <div className="nc-known">
            <Check className="h-4 w-4" />
            Client reconnu : <strong>{linkedParticulier.name}</strong>
            {linkedParticulier.vehicleModel ? ` · ${linkedParticulier.vehicleModel}` : ""}
            {linkedParticulier.immatriculation ? ` · ${linkedParticulier.immatriculation}` : ""}
            {" "}— la commande rejoint son historique et ses points fidélité.
            {phoneUpdateFor(linkedParticulier.id) ? (
              <>
                {" "}
                <strong>Sa fiche prendra ce nouveau numéro</strong>
                {linkedParticulier.phone ? ` (ancien : ${linkedParticulier.phone})` : ""}.
              </>
            ) : null}
            <Link href={`/dashboard/clients/${linkedParticulier.id}`} className="rc-cmd" target="_blank">
              Voir le profil
            </Link>
          </div>
        ) : duplicate ? (
          <div className="nc-dup" role="status">
            <AlertTriangle className="h-4 w-4" />
            <span>{duplicateMessage(duplicate)} Utilisez-la plutôt que d&apos;en créer une nouvelle.</span>
            <button type="button" className="od-btn od-btn--outline" onClick={useDuplicate}>
              Utiliser cette fiche
            </button>
          </div>
        ) : (
          clientId === NEW_CLIENT &&
          clientName.trim() && (
            <p className="nc-hint">
              <Info className="h-3.5 w-3.5" />
              {destineA === "COMPTOIR"
                ? "Nouveau client : il sera créé dans Clients particuliers (le téléphone sert à le reconnaître la prochaine fois)."
                : destineA === "PRO"
                  ? "Ce client PRO sera enregistré dans Clients PRO : servi au comptoir, il peut régler sur place ou en compte."
                  : "Ce garage sera enregistré dans votre fichier."}
            </p>
          )
        )}
      </section>

      {/* ---- Lines ---- */}
      <section className="od-card">
        <div className="od-card-title">
          <Package className="h-4 w-4" />
          Pièces
          {lines.filter((l) => l.nom_produit.trim()).length > 1 && (
            <span className="nc-count">{lines.filter((l) => l.nom_produit.trim()).length} lignes</span>
          )}
        </div>
        <div className="od-table-wrap">
          <table className="od-table nc-lines">
            <thead>
              <tr>
                <th className="rc-th-check">
                  <input
                    type="checkbox"
                    className="rc-check"
                    checked={allLinesSelected}
                    onChange={toggleAllLines}
                    aria-label="Sélectionner toutes les pièces"
                    title="Sélectionner toutes les pièces"
                  />
                </th>
                <th>Désignation</th>
                <th>Référence <span className="od-req">*</span></th>
                <th>Fournisseur</th>
                <th className="od-th-center">Qté</th>
                <th className="od-th-right">Prix vente</th>
                <th className="od-th-center">Remise %</th>
                <th className="od-th-center">Retour imp.</th>
                <th className="od-th-center">Consigne</th>
                <th className="od-th-center">Remis client</th>
                <th className="od-th-right">Total</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {lines.map((l, idx) => (
                <tr key={idx} className={selectedLines.has(idx) ? "rc-row--selected" : undefined}>
                  <td className="rc-th-check">
                    <input
                      type="checkbox"
                      className="rc-check"
                      checked={selectedLines.has(idx)}
                      onChange={() => toggleLine(idx)}
                      aria-label={`Sélectionner la pièce ${idx + 1}`}
                    />
                  </td>
                  <td>
                    <input
                      className="od-input nc-cell-input"
                      placeholder="Plaquette de frein"
                      title={l.nom_produit || undefined}
                      value={l.nom_produit}
                      onChange={(e) =>
                        setLine(idx, "nom_produit", e.target.value)
                      }
                    />
                  </td>
                  <td>
                    <input
                      className="od-input nc-cell-input nc-cell-ref"
                      placeholder="GDB1322"
                      aria-invalid={!!l.nom_produit.trim() && !l.reference.trim()}
                      value={l.reference}
                      onChange={(e) =>
                        setLine(idx, "reference", e.target.value)
                      }
                    />
                  </td>
                  <td>
                    <div className="od-select nc-cell-select">
                      <select
                        value={l.fournisseur_id}
                        onChange={(e) =>
                          setLine(idx, "fournisseur_id", e.target.value)
                        }
                      >
                        <option value="">Stock magasin</option>
                        {suppliers.map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.name}
                          </option>
                        ))}
                      </select>
                      <ChevronDown className="h-4 w-4" />
                    </div>
                  </td>
                  <td className="od-td-center">
                    <input
                      className="od-input nc-cell-input nc-cell-num"
                      type="number"
                      min={1}
                      value={l.quantity || ""}
                      onChange={(e) =>
                        setLine(idx, "quantity", Number(e.target.value))
                      }
                    />
                  </td>
                  <td className="od-td-right">
                    <input
                      className="od-input nc-cell-input nc-cell-num"
                      type="number"
                      min={0}
                      step="0.01"
                      value={l.prix_vente || ""}
                      onChange={(e) =>
                        setLine(idx, "prix_vente", Number(e.target.value))
                      }
                    />
                  </td>
                  <td className="od-td-center">
                    <input
                      className="od-input nc-cell-input nc-cell-num nc-cell-pct"
                      type="number"
                      min={0}
                      max={100}
                      step="0.5"
                      placeholder="0"
                      title="Remise sur cette ligne (%)"
                      value={l.remise_pct || ""}
                      onChange={(e) =>
                        setLine(idx, "remise_pct", Math.min(100, Math.max(0, Number(e.target.value))))
                      }
                    />
                    {(l.remise_pct || 0) > 0 && (
                      <p className="nc-net-hint">net {eur(netUnit(l.prix_vente, l.remise_pct))}</p>
                    )}
                  </td>
                  <td className="od-td-center">
                    <input
                      type="checkbox"
                      className="nc-cell-check"
                      checked={Boolean(l.retours_impossible)}
                      onChange={(e) =>
                        setLine(idx, "retours_impossible", e.target.checked)
                      }
                      aria-label="Retour impossible"
                    />
                  </td>
                  <td className="od-td-center">
                    <input
                      type="checkbox"
                      className="nc-cell-check"
                      checked={Boolean(l.consigne)}
                      onChange={(e) =>
                        setLine(idx, "consigne", e.target.checked)
                      }
                      aria-label="Consigne"
                    />
                    {l.consigne && (
                      <input
                        className="od-input nc-cell-input nc-cell-num nc-consigne-price"
                        type="number"
                        min={0}
                        step="0.01"
                        placeholder="Caution €"
                        title="Montant de la consigne (€)"
                        value={l.consigne_price || ""}
                        onChange={(e) =>
                          setLine(idx, "consigne_price", Number(e.target.value))
                        }
                      />
                    )}
                  </td>
                  <td className="od-td-center">
                    {l.fournisseur_id ? (
                      <span className="rl-muted" title="Pièce commandée chez un fournisseur : à remettre à la réception">
                        —
                      </span>
                    ) : (
                      <input
                        type="checkbox"
                        className="nc-cell-check"
                        checked={Boolean(l.client_a_pris)}
                        onChange={(e) =>
                          setLine(idx, "client_a_pris", e.target.checked)
                        }
                        aria-label="Remis au client"
                        title="Le client a pris la pièce du stock magasin"
                      />
                    )}
                  </td>
                  <td className="od-td-right od-num od-num-strong">
                    {eur(
                      l.quantity *
                        (netUnit(l.prix_vente, l.remise_pct) + (l.consigne ? l.consigne_price || 0 : 0)),
                    )}
                  </td>
                  <td className="od-td-menu">
                    <button
                      type="button"
                      className="od-icon-btn"
                      onClick={() => removeLine(idx)}
                      disabled={lines.length === 1}
                      aria-label="Supprimer la ligne"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {selectedCount > 0 && (
          <div className="rc-bulk nc-bulk">
            <span className="rc-bulk-label">
              <Check className="h-4 w-4" />
              {selectedCount} pièce{selectedCount > 1 ? "s" : ""} sélectionnée{selectedCount > 1 ? "s" : ""} — appliquer à toutes :
            </span>
            <span className="nc-bulk-actions">
              <span className="od-select nc-bulk-select">
                <select
                  value={bulkSupplier}
                  onChange={(e) => {
                    setBulkSupplier(e.target.value);
                    applyToSelected({ fournisseur_id: e.target.value });
                  }}
                  aria-label="Fournisseur pour la sélection"
                >
                  <option value="">Fournisseur → Stock magasin</option>
                  {suppliers.map((s) => (
                    <option key={s.id} value={s.id}>
                      Fournisseur → {s.name}
                    </option>
                  ))}
                </select>
                <ChevronDown className="h-4 w-4" />
              </span>
              <button
                type="button"
                className={`rc-act${selectedAll("retours_impossible") ? " rc-act--nonrecu" : ""}`}
                onClick={() => applyToSelected({ retours_impossible: !selectedAll("retours_impossible") })}
                title="Marquer / démarquer « retour impossible »"
              >
                Retour impossible {selectedAll("retours_impossible") ? "✓" : ""}
              </button>
              <button
                type="button"
                className={`rc-act${selectedAll("consigne") ? " rc-act--reliquat" : ""}`}
                onClick={() => applyToSelected({ consigne: !selectedAll("consigne") })}
                title="Marquer / démarquer « consigne »"
              >
                Consigne {selectedAll("consigne") ? "✓" : ""}
              </button>
              <button
                type="button"
                className={`rc-act${selectedAll("client_a_pris") ? " rc-act--recu" : ""}`}
                onClick={() => applyToSelected({ client_a_pris: !selectedAll("client_a_pris") })}
                title="Le client a pris ces pièces du stock"
              >
                Remis client {selectedAll("client_a_pris") ? "✓" : ""}
              </button>
              <button
                type="button"
                className="rc-act rc-act--nonrecu"
                onClick={removeSelected}
                title="Supprimer les pièces sélectionnées"
              >
                <Trash2 className="h-3.5 w-3.5" /> Supprimer
              </button>
              <button type="button" className="rc-act" onClick={() => setSelectedLines(new Set())}>
                Annuler
              </button>
            </span>
          </div>
        )}

        <button type="button" className="nc-add-line" onClick={addLine}>
          <Plus className="h-4 w-4" />
          Ajouter une pièce
        </button>

        <div className="od-lines-total">
          Total commande <strong>{eur(total)}</strong>
        </div>
        {lineDiscountTotal > 0 && (
          <div className="od-lines-consigne">dont {eur(lineDiscountTotal)} de remises sur les lignes</div>
        )}
        {consigneTotal > 0 && (
          <div className="od-lines-consigne">
            dont {eur(consigneTotal)} de consigne
          </div>
        )}
      </section>

      {/* ---- Payment ---- */}
      <section className="od-card">
        <div className="od-card-title">Paiement</div>

        <div className="nc-grid">
          {!onAccount && (
            <div className="od-field">
              <span className="od-label">Acompte</span>
              <div className="nc-pay-input">
                <input
                  className={`od-input nc-pay-amount${reglement === "PAYEE" ? " nc-readonly" : ""}`}
                  type="number"
                  min={0}
                  max={dueAfterAvoir}
                  step="0.01"
                  value={reglement === "PAYEE" ? dueAfterAvoir.toFixed(2) : acompte || ""}
                  placeholder="0,00"
                  disabled={reglement === "PAYEE" || dueAfterAvoir <= 0}
                  title={reglement === "PAYEE" ? "Commande payée : la totalité est encaissée" : "Somme versée aujourd'hui, le reste à la remise des pièces"}
                  onChange={(e) => setAcompte(clampMoney(e.target.value, dueAfterAvoir))}
                />
                <span className="nc-pay-unit">€</span>
              </div>
            </div>
          )}
          <div className="od-field nc-col-2">
            <span className="od-label">Avoir du client</span>
            {clientCredits.length > 0 ? (
              <div className="od-select">
                <select value={avoirId} onChange={(e) => pickAvoir(e.target.value)}>
                  <option value="">Ne pas utiliser d&apos;avoir</option>
                  {clientCredits.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.num} — reste {eur(c.remaining)}
                      {c.dueAt
                        ? ` (valable jusqu'au ${new Date(c.dueAt).toLocaleDateString("fr-FR")})`
                        : ""}
                    </option>
                  ))}
                </select>
                <ChevronDown className="h-4 w-4" />
              </div>
            ) : (
              <input
                className="od-input nc-readonly"
                readOnly
                value={
                  destineA === "COMPTOIR" && clientId === NEW_CLIENT
                    ? "Sélectionnez un client existant pour utiliser un avoir"
                    : "Aucun avoir disponible pour ce client"
                }
              />
            )}
          </div>
          {selectedCredit && (
            <div className="od-field">
              <span className="od-label">Montant déduit de l&apos;avoir</span>
              <input
                className="od-input"
                type="number"
                min={0}
                max={avoirCap}
                step="0.01"
                value={(avoirAuto ? avoirCap : avoirAmount) || ""}
                onChange={(e) => {
                  setAvoirAuto(false);
                  setAvoirAmount(clampMoney(e.target.value, avoirCap));
                }}
              />
              <span className="st-cmd-hint">
                {eur(avoirApplied)} déduits · reste sur l&apos;avoir{" "}
                {eur(selectedCredit.remaining - avoirApplied)}
              </span>
            </div>
          )}
        </div>

        <div className="nc-pay">
          <div className="nc-pay-form">
            <div className="od-field nc-pay-mode">
              <span className="od-label">Règlement</span>
              <div className="nc-pay-quick" role="radiogroup" aria-label="Règlement">
                {availableReglements.map((r) => (
                  <button
                    key={r}
                    type="button"
                    role="radio"
                    aria-checked={reglement === r}
                    className={`nc-chip${reglement === r ? " nc-chip--on" : ""}${r === "EN_COMPTE" ? " nc-chip--account" : ""}`}
                    onClick={() => setReglement(r)}
                  >
                    {REGLEMENT_LABEL[r]}
                    {r === "PAYEE" && dueAfterAvoir > 0 ? ` · ${eur(dueAfterAvoir)}` : ""}
                  </button>
                ))}
              </div>
              <span className={`st-cmd-hint${onAccount ? " nc-account-hint" : ""}`}>
                {onAccount
                  ? `Rien à encaisser : le montant est porté au compte du garage${
                      selectedGarage
                        ? ` (paiement ${paymentTermsLabel(selectedGarage.paymentTermsDays).toLowerCase()}${
                            accountDueDate ? `, échéance le ${accountDueDate.toLocaleDateString("fr-FR")}` : ""
                          })`
                        : ""
                    }.`
                  : reglement === "PAYEE"
                    ? dueAfterAvoir <= 0
                      ? "Rien à encaisser : le total est couvert."
                      : `Le client règle ${eur(dueAfterAvoir)} maintenant.`
                    : paidEffective > 0
                      ? `Acompte de ${eur(paidEffective)} encaissé : reste ${eur(remaining)} à la remise des pièces.`
                      : "Rien d'encaissé aujourd'hui : le reste se règle à la remise des pièces (« Encaisser » sur la commande)."}
              </span>
            </div>
            {paidEffective > 0 && (
              <div className="od-field nc-pay-mode">
                <span className="od-label">
                  Mode de paiement <span className="od-req">*</span>
                </span>
                <div className="nc-pay-quick" role="radiogroup" aria-label="Mode de paiement">
                  {PAYMENT_MODES.map((m) => (
                    <button
                      key={m}
                      type="button"
                      role="radio"
                      aria-checked={payMode === m}
                      className={`nc-chip${payMode === m ? " nc-chip--on" : ""}`}
                      onClick={() => setPayMode(m)}
                    >
                      {PAYMENT_MODE_LABEL[m]}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>

          <aside className="nc-recap nc-recap--simple" aria-label="Reste à payer">
            <div className={`nc-recap-total${remaining > 0 ? (onAccount ? " is-account" : " is-due") : total > 0 ? " is-ok" : ""}`}>
              <span>{onAccount ? "Porté au compte" : "Reste à payer"}</span>
              <strong>{eur(remaining)}</strong>
            </div>
            <span className={`rt-badge rt-badge--${paiement.cls}`}>{paiement.label}</span>
          </aside>
        </div>
      </section>

      {/* ---- Footer actions ---- */}
      <div className="nc-footer">
        <button type="button" className="od-btn od-btn--ghost" onClick={resetForm}>
          Réinitialiser
        </button>
        {destineA !== "COMPTOIR" && (
          <div
            className={`nc-deliver${deliverNow ? " nc-deliver--on" : ""}`}
            title={livreurs.length === 0 ? "Aucun livreur actif : créez-en un dans Livreurs" : "La commande part tout de suite en livraison 🚚 : plus besoin de l'envoyer au livreur depuis « Commande à livrer »"}
          >
            <label className="nc-deliver-switch">
              <input type="checkbox" checked={deliverNow} onChange={(e) => setDeliverNow(e.target.checked)} disabled={saving || livreurs.length === 0} />
              <Truck className="h-4 w-4" />
              Livraison
            </label>
            {deliverNow && livreurs.length > 1 && (
              <select
                className="od-select-native nc-deliver-select"
                value={deliverLivreurId}
                onChange={(e) => {
                  setDeliverLivreurId(e.target.value);
                  try {
                    localStorage.setItem("nc.livreur", e.target.value);
                  } catch {
                    /* private mode */
                  }
                }}
                disabled={saving}
                aria-label="Livreur"
              >
                {livreurs.map((l) => (
                  <option key={l.id} value={l.id}>{l.name}</option>
                ))}
              </select>
            )}
            {deliverNow && livreurs.length === 1 && <span className="nc-deliver-who">· {livreurs[0].name}</span>}
          </div>
        )}
        <button
          type="submit"
          className="od-btn od-btn--primary nc-submit"
          disabled={saving}
        >
          {saving ? (
            <Loader2 className="h-4 w-4 nc-spin" />
          ) : (
            <Send className="h-4 w-4" />
          )}
          {saving ? "Envoi…" : "Envoyer la commande"}
        </button>
      </div>
    </form>

    {/* ---- Rajout rapide modal ---- */}
    {quick.isOpen && <QuickAddModal quick={quick} suppliers={suppliers} garages={garages} />}
    </>
  );
}
