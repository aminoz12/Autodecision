-- Audit 2026-12-09 : « à corriger d'abord », côté base.
--
--  1. create_order_with_lines : l'argent encaissé à la création d'une commande
--     (« Payée », acompte, Rajout rapide) passe par le journal de caisse :
--     une ligne payments + son allocation, avec le mode. Sans mode, refus.
--     Le statut de paiement se déduit des montants (plus de celui du
--     navigateur), montants arrondis au centime. Devis et réappro ne
--     s'encaissent pas. Base : la définition en production le 2026-12-10
--     (pg_get_functiondef, qui inclut les retouches des migrations
--     20261002034245, 20261003025812 et 20261003031522).
--  2. record_sav_gesture : un avoir de geste commercial est plafonné par la
--     valeur de la ligne / de la commande / de la pièce du dossier ; au-delà,
--     ou sans rien de lié, il faut un administrateur.
--  3. sms_notifications : l'historique des SMS est aussi le compteur des
--     quotas ; un compte utilisateur ne peut plus en supprimer ni en
--     retoucher une ligne (seul « traité » se coche encore).
--  4. report_sales_rows_json / report_line_rows_json : les lignes des
--     rapports en une seule valeur JSON, hors du plafond de 1000 lignes de
--     l'API (CA par jour, exports CSV).

-- 1. ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.create_order_with_lines(p_payload jsonb)
 RETURNS TABLE(id uuid, ref_demande text, tour_name text, delivery_at timestamp with time zone)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_org uuid := public.current_user_org_id();
  v_client uuid := public.current_user_client_id();
  v_is_garage boolean := v_client is not null;
  v_order_id uuid;
  v_ref text;
  v_year integer := extract(year from current_date);
  v_ref_seq integer;
  v_total numeric := 0;
  v_paid numeric := round(greatest(coalesce((p_payload->>'montant_paye')::numeric, 0), 0), 2);
  v_advance numeric := round(greatest(coalesce((p_payload->>'avance_payee')::numeric, 0), 0), 2);
  v_remaining numeric;
  v_order_client uuid;
  v_line jsonb;
  v_qty integer;
  v_sale numeric;
  v_purchase numeric;
  v_consigne numeric;
  v_from_stock boolean;
  v_supplier uuid;
  v_is_consigne boolean;
  v_order_is_devis boolean;
  v_send_delivery boolean;
  v_tour_name text := null;
  v_delivery_at timestamptz := null;
  v_tour_date date;
  v_tour_slot time;
  v_tour_id uuid := null;
  v_local timestamp;
  v_minutes integer;
  v_tour_number integer;
  v_credit_id uuid;
  v_credit_amount numeric;
  v_consigne_seq integer;
  v_line_id uuid;
  v_mode text;
  v_gross numeric;
  v_pct numeric;
  v_parts numeric := 0;
  v_discount numeric := 0;
  v_quote uuid;
  v_is_restock boolean;
  v_payment uuid;
begin
  if v_org is null or auth.uid() is null then
    raise exception 'Authenticated organization access is required.';
  end if;
  perform public.assert_operational_access(v_org);
  if not v_is_garage and not public.is_counter_staff() then
    raise exception 'Staff access is required.';
  end if;
  if jsonb_typeof(p_payload->'lines') <> 'array' or jsonb_array_length(p_payload->'lines') = 0 then
    raise exception 'At least one order line is required.';
  end if;

  v_order_is_devis := case when v_is_garage then true else coalesce((p_payload->>'devis')::boolean, false) end;
  v_send_delivery := case when v_is_garage then false else coalesce((p_payload->>'envoyer_au_livreur')::boolean, false) end;

  if v_is_garage then
    v_order_client := v_client;
    v_paid := 0;
    v_advance := 0;
  else
    begin
      v_order_client := nullif(p_payload->>'client_id', '')::uuid;
    exception when others then
      v_order_client := null;
    end;
    if v_order_client is not null and not exists (
      select 1 from public.clients c where c.id = v_order_client and c.organization_id = v_org
    ) then
      raise exception 'Client does not belong to this organization.';
    end if;
  end if;

  -- Payment mode. Garagiste portal orders always go to the garage account.
  v_mode := case when v_is_garage then 'EN_COMPTE'
                 else nullif(upper(trim(p_payload->>'mode_paiement')), '') end;
  if v_mode is not null and v_mode not in ('ESPECES', 'CARTE', 'VIREMENT', 'CHEQUE', 'EN_COMPTE') then
    raise exception 'Unknown payment mode %.', v_mode;
  end if;
  if v_mode = 'EN_COMPTE' and not v_is_garage then
    if v_order_client is null or not exists (
      select 1 from public.clients c
      where c.id = v_order_client and c.organization_id = v_org and (c.is_garage or c.account_type = 'PRO')
    ) then
      raise exception 'Le paiement en compte est réservé aux garages et aux clients PRO.';
    end if;
    -- Nothing is cashed now: the whole amount is carried by the account.
    v_paid := 0;
    v_advance := 0;
  end if;

  -- Money taken now goes through the cash journal below (audit 2026-12-09):
  -- it needs its mode, and only a confirmed client sale is cashed. An
  -- acompte is a payment like any other: it is carried by montant_paye.
  v_is_restock := case when v_is_garage then false else coalesce((p_payload->>'is_restock')::boolean, false) end;
  v_paid := v_paid + v_advance;
  v_advance := 0;
  if v_paid > 0 then
    if v_order_is_devis or v_is_restock then
      raise exception 'Un devis ou une commande de réappro ne s''encaisse pas.';
    end if;
    if v_mode is null or v_mode not in ('ESPECES', 'CARTE', 'VIREMENT', 'CHEQUE') then
      raise exception 'Choisissez le mode de paiement (espèces, carte, chèque ou virement). Si ce choix n''apparaît pas, rechargez la page.';
    end if;
  end if;

  -- Validate every line before creating the order.
  for v_line in select value from jsonb_array_elements(p_payload->'lines') loop
    if nullif(trim(v_line->>'nom_produit'), '') is null or nullif(trim(v_line->>'reference'), '') is null then
      raise exception 'Each line needs a designation and a reference.';
    end if;
    v_qty := coalesce((v_line->>'quantity')::integer, 0);
    if v_qty <= 0 then
      raise exception 'Line quantity must be positive.';
    end if;
    v_sale := greatest(coalesce((v_line->>'prix_vente_unitaire')::numeric, 0), 0);
    -- Line discount: the net unit price is derived server-side from the gross price.
    v_pct := least(100, greatest(0, round(coalesce((v_line->>'remise_pct')::numeric, 0), 2)));
    v_gross := greatest(coalesce((v_line->>'prix_brut_unitaire')::numeric, v_sale), 0);
    if v_pct > 0 then
      v_sale := round(v_gross * (1 - v_pct / 100), 2);
    end if;
    v_consigne := case when coalesce((v_line->>'consigne')::boolean, false)
      then greatest(coalesce((v_line->>'consigne_price')::numeric, 0), 0)
      else 0 end;
    if not v_is_garage then
      v_parts := v_parts + v_qty * v_sale;
      v_total := v_total + v_qty * (v_sale + v_consigne);
    end if;
  end loop;

  -- Order-level discount (remise en pied), capped by the parts subtotal.
  v_discount := case when v_is_garage then 0
                     else round(greatest(coalesce((p_payload->>'remise_montant')::numeric, 0), 0), 2) end;
  if v_discount > v_parts then
    raise exception 'La remise (% €) dépasse le montant des pièces (% €).', v_discount, round(v_parts, 2);
  end if;
  v_total := round(v_total - v_discount, 2);

  if v_paid + v_advance > v_total then
    raise exception 'Amounts paid cannot exceed the order total.';
  end if;
  v_remaining := greatest(0, round(v_total - v_paid - v_advance, 2));

  perform pg_advisory_xact_lock(hashtext(v_org::text || ':orders:' || v_year::text));
  select coalesce(max(public.ref_seq(o.ref_demande)), 0) + 1
  into v_ref_seq
  from public.orders o
  where o.organization_id = v_org and o.ref_demande like format('REQ-%s-%%', v_year);
  v_ref := format('REQ-%s-%s', v_year, lpad(v_ref_seq::text, 5, '0'));

  if not v_order_is_devis then
    select n.tour_date, n.tour_name, n.tour_slot, n.delivery_at
    into v_tour_date, v_tour_name, v_tour_slot, v_delivery_at
    from public.next_tour_for(v_org, now()) n;

    select t.id into v_tour_id
    from public.delivery_tours t
    where t.organization_id = v_org and t.name = v_tour_name and t.tour_date = v_tour_date
    limit 1;
    if v_tour_id is null then
      insert into public.delivery_tours (organization_id, name, tour_date, slot_start)
      values (v_org, v_tour_name, v_tour_date, v_tour_slot)
      returning delivery_tours.id into v_tour_id;
    end if;
  end if;

  insert into public.orders (
    organization_id, ref_demande, date_commande, vendeur_id, canal_vente,
    client_id, client_phone, client_email, immatriculation, vehicle_model,
    kilometrage, montant_total, devis, devis_status, statut_paiement,
    montant_paye, avance_payee, solde_restant, envoyer_au_livreur, date_envoi,
    statut_livreur, consigne, workflow_status, bl, date_bl, mode_paiement, is_restock, remise_montant
  ) values (
    v_org, v_ref,
    case when v_is_garage then timezone('Europe/Paris', now())::date
         else coalesce(nullif(p_payload->>'date_commande', '')::date, current_date) end,
    auth.uid(),
    case when v_is_garage then 'B2B'::public.orders_canal_vente_enum
         else (p_payload->>'canal_vente')::public.orders_canal_vente_enum end,
    v_order_client,
    case when v_is_garage then coalesce(nullif(trim(p_payload->>'client_phone'), ''), '-')
         else coalesce(nullif(trim(p_payload->>'client_phone'), ''), '-') end,
    nullif(trim(p_payload->>'client_email'), ''),
    nullif(trim(p_payload->>'immatriculation'), ''),
    nullif(trim(p_payload->>'vehicle_model'), ''),
    nullif(p_payload->>'kilometrage', '')::integer,
    v_total, v_order_is_devis,
    case when v_is_garage then 'REQUESTED' when v_order_is_devis then nullif(p_payload->>'devis_status', '') else null end,
    -- The status follows the amounts, never the browser's word for it.
    case when v_is_garage then 'NON_PAYÉ'::public.orders_statut_paiement_enum
         when v_total > 0 and v_remaining <= 0 then 'PAYÉ'::public.orders_statut_paiement_enum
         when v_paid > 0 then 'PARTIEL'::public.orders_statut_paiement_enum
         else 'NON_PAYÉ'::public.orders_statut_paiement_enum end,
    v_paid, v_advance, v_remaining, v_send_delivery, v_delivery_at,
    'EN_ATTENTE', nullif(trim(p_payload->>'consigne'), ''),
    case when v_send_delivery then 'TO_COLLECT'::public.orders_workflow_status_enum else 'PENDING'::public.orders_workflow_status_enum end,
    coalesce((p_payload->>'bl')::boolean, false), nullif(p_payload->>'date_bl', '')::date,
    v_mode,
    v_is_restock,
    v_discount
  ) returning orders.id into v_order_id;

  -- Cash journal: what the client paid now, with its mode, in the open till
  -- (« Encaissements par mode », clôture de caisse, annulation du règlement).
  if v_paid > 0 then
    insert into public.payments (organization_id, client_id, order_id, session_id, kind, mode, amount, note, received_by)
    values (v_org, v_order_client, v_order_id, public.current_cash_session(v_org), 'ENCAISSEMENT', v_mode, v_paid,
            format('Encaissé à la commande %s', v_ref), auth.uid())
    returning payments.id into v_payment;
    insert into public.payment_allocations (organization_id, payment_id, order_id, amount)
    values (v_org, v_payment, v_order_id, v_paid);
  end if;
  perform set_config('app.stock_reason', 'VENTE', true);
  perform set_config('app.stock_ref', v_ref, true);
  perform set_config('app.stock_order_id', v_order_id::text, true);

  select coalesce(max(public.ref_seq(num)), 0) + 1
  into v_consigne_seq
  from public.consignment_entries
  where organization_id = v_org and num like format('CO-%s-%%', v_year);

  for v_line in select value from jsonb_array_elements(p_payload->'lines') loop
    v_qty := (v_line->>'quantity')::integer;
    v_purchase := greatest(coalesce((v_line->>'prix_achat_unitaire')::numeric, 0), 0);
    v_sale := case when v_is_garage then 0 else greatest(coalesce((v_line->>'prix_vente_unitaire')::numeric, 0), 0) end;
    v_pct := case when v_is_garage then 0 else least(100, greatest(0, round(coalesce((v_line->>'remise_pct')::numeric, 0), 2))) end;
    v_gross := greatest(coalesce((v_line->>'prix_brut_unitaire')::numeric, v_sale), 0);
    if v_pct > 0 then
      v_sale := round(v_gross * (1 - v_pct / 100), 2);
    end if;
    v_is_consigne := case when v_is_garage then false else coalesce((v_line->>'consigne')::boolean, false) end;
    v_consigne := case when v_is_consigne then greatest(coalesce((v_line->>'consigne_price')::numeric, 0), 0) else null end;
    v_from_stock := case when v_is_garage then false else coalesce((v_line->>'depuis_magasin')::boolean, false) end;
    begin
      v_supplier := nullif(v_line->>'fournisseur_id', '')::uuid;
    exception when others then
      v_supplier := null;
    end;
    if v_supplier is not null and not exists (
      select 1 from public.suppliers s where s.id = v_supplier and s.organization_id = v_org
    ) then
      raise exception 'Supplier does not belong to this organization.';
    end if;

    insert into public.order_lines (
      organization_id, order_id, nom_produit, reference, supplier_id, quantity,
      a_commander_pour_livreur, depuis_magasin, retour_stock_fait,
      retour_impossible, consigne, consigne_price, qte_remise, remise_at,
      prix_achat_unitaire, prix_vente_unitaire, tour_id, qte_recue,
      reception_status, received_at, prix_brut_unitaire, remise_pct
    ) values (
      v_org, v_order_id, trim(v_line->>'nom_produit'), trim(v_line->>'reference'), v_supplier, v_qty,
      case when v_is_garage then false else coalesce((v_line->>'a_commander_pour_livreur')::boolean, false) end,
      v_from_stock, false,
      case when v_is_garage then false else coalesce((v_line->>'retour_impossible')::boolean, false) end,
      v_is_consigne, v_consigne,
      least(v_qty, greatest(0, coalesce((v_line->>'qte_remise')::integer, 0))),
      case when coalesce((v_line->>'qte_remise')::integer, 0) > 0 then now() else null end,
      v_purchase, v_sale, v_tour_id,
      case when v_from_stock and v_supplier is null then v_qty else 0 end,
      case when v_from_stock and v_supplier is null then 'RECEIVED'::public.reception_status else 'PENDING'::public.reception_status end,
      case when v_from_stock and v_supplier is null then now() else null end,
      v_gross, v_pct
    ) returning order_lines.id into v_line_id;

    if v_is_consigne then
      insert into public.consignment_entries (
        organization_id, client_id, order_id, order_line_id, num, reference,
        description, quantity, montant, motif, status
      ) values (
        v_org, v_order_client, v_order_id, v_line_id,
        format('CO-%s-%s', v_year, lpad(v_consigne_seq::text, 5, '0')),
        trim(v_line->>'reference'), trim(v_line->>'nom_produit'), v_qty,
        v_qty * v_consigne, 'Consigne pièce', 'ACTIF'
      );
      v_consigne_seq := v_consigne_seq + 1;
    end if;

    -- A shelf sale reserves/leaves stock immediately. This update is atomic
    -- and rejects a concurrent oversell when the SKU is tracked in stock.
    if not v_is_garage and v_from_stock and v_supplier is null then
      update public.stock_items
      set quantity_on_hand = quantity_on_hand - v_qty, updated_at = now()
      where organization_id = v_org
        and sku = trim(v_line->>'reference')
        and quantity_on_hand >= v_qty;
      if not found and exists (
        select 1 from public.stock_items
        where organization_id = v_org and sku = trim(v_line->>'reference')
      ) then
        raise exception 'Insufficient stock for reference %.', trim(v_line->>'reference');
      end if;
    end if;
  end loop;

  if v_send_delivery then
    insert into public.delivery_tasks (organization_id, order_id, workflow_status)
    values (v_org, v_order_id, 'TO_COLLECT');
  end if;

  if not v_is_garage then
    begin
      v_credit_id := nullif(p_payload->>'avoir_id', '')::uuid;
      v_credit_amount := coalesce((p_payload->>'avoir_applique')::numeric, 0);
    exception when others then
      v_credit_id := null;
      v_credit_amount := 0;
    end;
    if v_credit_id is not null and v_credit_amount > 0 then
      perform public.apply_credit_note(v_org, v_credit_id, v_order_id, v_credit_amount);
    end if;
  end if;

  -- Order created from a walk-in quote: close the quote.
  if not v_is_garage then
    begin
      v_quote := nullif(p_payload->>'quote_id', '')::uuid;
    exception when others then
      v_quote := null;
    end;
    if v_quote is not null then
      update public.quotes
      set converted_order_id = v_order_id, status = 'ACCEPTE', updated_at = now()
      where id = v_quote and organization_id = v_org and converted_order_id is null;
    end if;
  end if;

  return query select v_order_id, v_ref, v_tour_name, v_delivery_at;
end;
$function$;

-- 2. ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.record_sav_gesture(p_case_id uuid, p_type text, p_amount numeric, p_budget text, p_note text, p_create_credit boolean DEFAULT false)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_org uuid := public.current_user_org_id();
  v_case public.sav_cases;
  v_year integer := extract(year from current_date);
  v_seq integer;
  v_num text;
  v_credit uuid;
  v_cap numeric;
begin
  if v_org is null or not public.is_counter_staff() then
    raise exception 'Staff access is required.';
  end if;
  perform public.assert_operational_access(v_org);
  if p_type not in ('AVOIR', 'REMISE', 'PIECE_OFFERTE', 'MAIN_OEUVRE', 'AUCUN') then
    raise exception 'Invalid gesture type.';
  end if;
  if p_budget is not null and p_budget not in ('MAGASIN', 'FOURNISSEUR', 'PARTAGE') then
    raise exception 'Invalid gesture budget.';
  end if;
  if p_type <> 'AUCUN' and (p_amount is null or p_amount <= 0 or p_amount > 100000) then
    raise exception 'A positive amount is required.';
  end if;
  select * into v_case from public.sav_cases c where c.id = p_case_id and c.organization_id = v_org for update;
  if not found then
    raise exception 'Case not found.';
  end if;
  if v_case.credit_note_id is not null then
    raise exception 'A credit note was already issued for this case.';
  end if;

  if p_type = 'AVOIR' and coalesce(p_create_credit, false) then
    if v_case.client_id is null then
      raise exception 'A client is required to issue a credit note.';
    end if;
    -- An avoir is money (audit 2026-12-09): the counter issues it up to the
    -- value of what the case is about: the line, else the order, else the
    -- declared part value. Beyond that, or for a case tied to nothing, only
    -- an administrator of the magasin issues it.
    select coalesce(
      (select round(l.quantity * l.prix_vente_unitaire, 2) from public.order_lines l
        where l.id = v_case.order_line_id and l.organization_id = v_org),
      (select o.montant_total from public.orders o where o.id = v_case.order_id and o.organization_id = v_org),
      v_case.part_value)
    into v_cap;
    if not public.is_org_admin() then
      if v_cap is null then
        raise exception 'Ce dossier n''est lié à aucune pièce ni commande : seul un administrateur peut émettre cet avoir.';
      end if;
      if round(p_amount, 2) > v_cap then
        raise exception 'L''avoir (% €) dépasse la valeur de la pièce (% €) : seul un administrateur peut aller au-delà.',
          to_char(round(p_amount, 2), 'FM999G999G990D00'), to_char(v_cap, 'FM999G999G990D00');
      end if;
    end if;
    perform pg_advisory_xact_lock(hashtext(v_org::text || ':credits:' || v_year::text));
    select coalesce(max(public.ref_seq(num)), 0) + 1 into v_seq
    from public.credit_notes where organization_id = v_org and num like format('AV-%s-%%', v_year);
    v_num := format('AV-%s-%s', v_year, lpad(v_seq::text, 5, '0'));
    insert into public.credit_notes (organization_id, client_id, order_id, num, amount, used_amount, statut, echeance, motif, designation)
    values (v_org, v_case.client_id, v_case.order_id, v_num, round(p_amount, 2), 0, 'EN_COURS',
            (current_date + interval '1 year')::date, format('Geste commercial — dossier %s', v_case.ref), v_case.designation)
    returning id into v_credit;
  end if;

  update public.sav_cases c
  set gesture_type = p_type,
      gesture_amount = case when p_type = 'AUCUN' then null else round(p_amount, 2) end,
      gesture_budget = case when p_type = 'AUCUN' then null else coalesce(p_budget, 'MAGASIN') end,
      gesture_by = auth.uid(),
      gesture_at = now(),
      gesture_note = nullif(trim(coalesce(p_note, '')), ''),
      credit_note_id = coalesce(v_credit, c.credit_note_id),
      first_response_at = coalesce(c.first_response_at, now())
  where c.id = v_case.id
  returning * into v_case;

  perform public.sav_log(v_case, 'GESTURE',
    case when p_type = 'AUCUN' then 'Aucun geste commercial accordé.'
         else format('Geste commercial : %s de %s € (enveloppe %s).', case p_type
           when 'AVOIR' then 'avoir' when 'REMISE' then 'remise' when 'PIECE_OFFERTE' then 'pièce offerte' else 'prise en charge de la main d''œuvre' end,
           to_char(round(p_amount, 2), 'FM999G999G990D00'), lower(coalesce(p_budget, 'MAGASIN'))) end
      || coalesce(format(' Avoir %s émis.', v_num), '')
      || coalesce(' ' || nullif(trim(coalesce(p_note, '')), ''), ''),
    p_type <> 'AUCUN');
  if v_case.client_id is not null and public.client_is_garage(v_case.client_id) and p_type <> 'AUCUN' then
    perform public.notify(v_org, 'CLIENT', 'SAV_UPDATE',
      format('Dossier %s : geste commercial de %s €', v_case.ref, to_char(round(p_amount, 2), 'FM999G999G990D00')),
      v_case.designation, '/garagiste/dashboard/litiges', 'sav_cases', v_case.id, v_case.client_id);
  end if;
  return v_num;
end;
$function$;

-- 3. ---------------------------------------------------------------------
revoke delete on public.sms_notifications from authenticated, anon;

create or replace function public.sms_notifications_guard()
returns trigger
language plpgsql
as $$
begin
  if current_user in ('authenticated', 'anon') then
    if tg_op = 'INSERT' then
      new.kind := null;
      new.vars := null;
      new.scheduled_for := null;
      new.dedupe_key := null;
      new.entity := null;
      new.entity_id := null;
    elsif (to_jsonb(new) - 'traite' - 'updated_at') is distinct from (to_jsonb(old) - 'traite' - 'updated_at') then
      -- What was sent, to whom and when is the server's record (and the
      -- quota counter): a user only ticks « traité ».
      raise exception 'L''historique des SMS ne se modifie pas.';
    end if;
  end if;
  return new;
end;
$$;

-- Daily quota counts (lib/sms-quota.ts): messages sent in the last 24 h.
create index if not exists sms_notifications_sent_idx
  on public.sms_notifications (sent_at) where status = 'ENVOYE';

-- 4. ---------------------------------------------------------------------
create or replace function public.report_sales_rows_json(p_from date default null, p_to date default null)
returns jsonb
language sql
set search_path = public
as $$
  select coalesce(jsonb_agg(to_jsonb(r) order by r.date_commande, r.ref), '[]'::jsonb)
  from public.report_sales_rows(p_from, p_to) r;
$$;

create or replace function public.report_line_rows_json(p_from date default null, p_to date default null)
returns jsonb
language sql
set search_path = public
as $$
  select coalesce(jsonb_agg(to_jsonb(r) order by r.date_commande, r.ref), '[]'::jsonb)
  from public.report_line_rows(p_from, p_to) r;
$$;

revoke execute on function public.report_sales_rows_json(date, date) from public, anon;
revoke execute on function public.report_line_rows_json(date, date) from public, anon;
grant execute on function public.report_sales_rows_json(date, date) to authenticated;
grant execute on function public.report_line_rows_json(date, date) to authenticated;

notify pgrst, 'reload schema';
