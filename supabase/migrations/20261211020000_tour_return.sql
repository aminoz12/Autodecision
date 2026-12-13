-- Retour des tournées au magasin (2026-12-11, maquette de l'utilisateur :
-- « Livreur · avant le cutoff » / « Magasin · après le départ »).
--
-- Livreur : « Je rentre au magasin » reste verrouillé tant que le cutoff de
-- la tournée (heure limite de commande, Paramètres → Tournées) n'est pas
-- passé, sauf départ anticipé autorisé par le magasin, et tant qu'une pièce
-- n'est ni récupérée ni signalée indisponible. Le départ = la tournée passe
-- « terminée » (completed_at = départ déclaré).
-- Magasin : prévenu dès le départ (notification + bandeau « X est en route »),
-- arrivée estimée = départ + temps de retour du magasin, rappel 5 min avant.
--
--  1. delivery_tours.arrived_at, early_requested_at/_by, early_approved_at/_by ;
--     organizations.tour_return_minutes (20 par défaut).
--  2. tour_cutoff_at(tour) : l'heure limite de la tournée (Paris).
--  3. set_supplier_tour_status : règles de départ côté livreur, notification
--     « X revient au magasin » avec l'arrivée estimée.
--  4. request_early_departure / answer_early_departure / mark_tour_arrived /
--     set_tour_return_minutes / tour_returns_status (bandeau du comptoir).
--  5. supplier_tour_board : cutoff_at, arrived_at, early_* par tournée,
--     return_minutes ; delivery_client par pièce partie en livraison (le
--     nom du client sur l'étiquette « Livraison », 2026-12-13).
--     Base : définitions en production le 2026-12-11.

-- 1. ---------------------------------------------------------------------
alter table public.delivery_tours
  add column if not exists arrived_at timestamptz,
  add column if not exists early_requested_at timestamptz,
  add column if not exists early_requested_by uuid references auth.users (id) on delete set null,
  add column if not exists early_approved_at timestamptz,
  add column if not exists early_approved_by uuid references auth.users (id) on delete set null;

alter table public.organizations
  add column if not exists tour_return_minutes integer not null default 20;
alter table public.organizations drop constraint if exists organizations_tour_return_minutes_check;
alter table public.organizations
  add constraint organizations_tour_return_minutes_check check (tour_return_minutes between 5 and 180);

-- 2. ---------------------------------------------------------------------
create or replace function public.tour_cutoff_at(p_tour_id uuid)
returns timestamptz
language sql
stable
security definer
set search_path = public
as $$
  -- The schedule's order cutoff for that day and tournée; else its departure slot.
  select coalesce(
    (select (t.tour_date + s.cutoff) at time zone 'Europe/Paris'
       from public.tour_schedule s
      where s.organization_id = t.organization_id
        and s.weekday = extract(isodow from t.tour_date)::int
        and s.name = t.name
      limit 1),
    case when t.slot_start is not null then (t.tour_date + t.slot_start) at time zone 'Europe/Paris' end)
  from public.delivery_tours t
  where t.id = p_tour_id;
$$;
revoke execute on function public.tour_cutoff_at(uuid) from public, anon, authenticated;

-- 3. ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.set_supplier_tour_status(p_tour_id uuid, p_status text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_actor text := public.supplier_tour_actor();
  v_org uuid := public.current_user_org_id();
  v_livreur uuid := public.current_user_livreur_id();
  v_today date := timezone('Europe/Paris', now())::date;
  v_status text := upper(trim(coalesce(p_status, '')));
  v_tour public.delivery_tours;
  v_done integer;
  v_unavailable integer;
  v_left integer;
  v_cutoff timestamptz;
  v_minutes integer;
  v_who text;
begin
  if v_status not in ('PLANIFIEE', 'EN_COURS', 'TERMINEE') then
    raise exception 'Unknown tour status %.', v_status;
  end if;

  select * into v_tour
  from public.delivery_tours t
  where t.id = p_tour_id and t.organization_id = v_org
  for update;
  if not found then
    raise exception 'Tour not found.';
  end if;

  if v_actor = 'LIVREUR' then
    if v_tour.livreur_id is not null and v_tour.livreur_id <> v_livreur then
      raise exception 'This tour is assigned to another livreur.';
    end if;
    if v_tour.tour_date < v_today or v_tour.tour_date > v_today + 6 then
      raise exception 'This tour date is not available.';
    end if;
    if v_status = 'PLANIFIEE' then
      raise exception 'Only the magasin can put a tour back to planned.';
    end if;
    -- « Je rentre au magasin » (2026-12-11) : chaque pièce récupérée ou
    -- signalée, et le cutoff passé, sauf départ anticipé autorisé.
    if v_status = 'TERMINEE' and v_tour.status::text <> 'TERMINEE' then
      select count(*) into v_left
      from public.order_lines l
      join public.orders o on o.id = l.order_id
      join public.suppliers s on s.id = l.supplier_id
      where l.tour_id = v_tour.id
        and l.organization_id = v_org
        and coalesce(o.devis, false) = false
        and o.cancelled_at is null
        and coalesce(s.own_delivery, false) = false
        and l.reception_status not in ('RECEIVED', 'NOT_RECEIVED')
        and l.pickup_status is null;
      if v_left > 0 then
        raise exception 'Chaque référence doit être récupérée ou signalée indisponible (% à traiter).', v_left;
      end if;
      v_cutoff := public.tour_cutoff_at(v_tour.id);
      if v_cutoff is not null and now() < v_cutoff and v_tour.early_approved_at is null then
        raise exception 'Cutoff à %, pas encore atteint : demandez un départ anticipé au magasin.',
          to_char(v_cutoff at time zone 'Europe/Paris', 'HH24"h"MI');
      end if;
    end if;
  end if;

  if v_tour.status::text = v_status then
    return;
  end if;

  update public.delivery_tours
  set status = v_status::public.tour_status,
      started_at = case when v_status = 'PLANIFIEE' then null else coalesce(started_at, now()) end,
      completed_at = case when v_status = 'TERMINEE' then now() else null end,
      -- A new departure (or a resumed tour) is not arrived yet.
      arrived_at = null,
      early_requested_at = case when v_status = 'PLANIFIEE' then null else early_requested_at end,
      early_requested_by = case when v_status = 'PLANIFIEE' then null else early_requested_by end,
      early_approved_at = case when v_status = 'PLANIFIEE' then null else early_approved_at end,
      early_approved_by = case when v_status = 'PLANIFIEE' then null else early_approved_by end,
      livreur_id = case when v_actor = 'LIVREUR' then coalesce(livreur_id, v_livreur) else livreur_id end
  where id = v_tour.id;

  if v_status = 'TERMINEE' and v_actor = 'LIVREUR' then
    select
      count(*) filter (where l.reception_status = 'RECEIVED' or l.pickup_status = 'PICKED_UP'),
      count(*) filter (where l.reception_status <> 'RECEIVED'
                         and l.pickup_status is distinct from 'PICKED_UP'
                         and (l.pickup_status = 'UNAVAILABLE' or l.reception_status = 'NOT_RECEIVED')),
      count(*) filter (where l.reception_status not in ('RECEIVED', 'NOT_RECEIVED') and l.pickup_status is null)
    into v_done, v_unavailable, v_left
    from public.order_lines l
    join public.orders o on o.id = l.order_id
    join public.suppliers s on s.id = l.supplier_id
    where l.tour_id = v_tour.id
      and l.organization_id = v_org
      and coalesce(o.devis, false) = false
      and o.cancelled_at is null
      and coalesce(s.own_delivery, false) = false;

    -- Le magasin est prévenu dès la déclaration de départ, avec l'arrivée estimée.
    select o.tour_return_minutes into v_minutes from public.organizations o where o.id = v_org;
    select coalesce(nullif(trim(lv.name), ''), 'Le livreur') into v_who
    from public.livreurs lv where lv.id = coalesce(v_tour.livreur_id, v_livreur);
    perform public.notify(v_org, 'STAFF', 'SUPPLIER_TOUR_DONE',
      format('%s revient au magasin', coalesce(v_who, 'Le livreur')),
      format('%s : départ %s, arrivée estimée %s. %s récupérée(s), %s indisponible(s).',
        v_tour.name,
        to_char(now() at time zone 'Europe/Paris', 'HH24"h"MI'),
        to_char((now() + make_interval(mins => coalesce(v_minutes, 20))) at time zone 'Europe/Paris', 'HH24"h"MI'),
        v_done, v_unavailable),
      '/dashboard/tournees', 'delivery_tours', v_tour.id);
  end if;
end;
$function$;

-- 4. ---------------------------------------------------------------------
-- Livreur : « Demander un départ anticipé » (avant le cutoff).
create or replace function public.request_early_departure(p_tour_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org uuid := public.current_user_org_id();
  v_livreur uuid := public.current_user_livreur_id();
  v_today date := timezone('Europe/Paris', now())::date;
  v_tour public.delivery_tours;
  v_cutoff timestamptz;
  v_who text;
  v_done integer;
  v_left integer;
begin
  if v_org is null or v_livreur is null or public.supplier_tour_actor() <> 'LIVREUR' then
    raise exception 'Réservé au livreur de la tournée.';
  end if;
  perform public.assert_operational_access(v_org);
  select * into v_tour from public.delivery_tours t where t.id = p_tour_id and t.organization_id = v_org for update;
  if not found then
    raise exception 'Tournée introuvable.';
  end if;
  if v_tour.livreur_id is not null and v_tour.livreur_id <> v_livreur then
    raise exception 'Cette tournée est confiée à un autre livreur.';
  end if;
  if v_tour.tour_date <> v_today or v_tour.status::text = 'TERMINEE' then
    raise exception 'Seule une tournée du jour en cours peut partir plus tôt.';
  end if;
  v_cutoff := public.tour_cutoff_at(v_tour.id);
  if v_cutoff is null or now() >= v_cutoff then
    raise exception 'Le cutoff est passé : vous pouvez rentrer au magasin.';
  end if;
  if v_tour.early_approved_at is not null then
    return;
  end if;
  update public.delivery_tours
  set early_requested_at = now(), early_requested_by = auth.uid(),
      livreur_id = coalesce(livreur_id, v_livreur)
  where id = v_tour.id;

  select coalesce(nullif(trim(lv.name), ''), 'Le livreur') into v_who from public.livreurs lv where lv.id = v_livreur;
  select count(*) filter (where l.reception_status = 'RECEIVED' or l.pickup_status = 'PICKED_UP'),
         count(*) filter (where l.reception_status not in ('RECEIVED', 'NOT_RECEIVED') and l.pickup_status is null)
  into v_done, v_left
  from public.order_lines l
  join public.orders o on o.id = l.order_id
  join public.suppliers s on s.id = l.supplier_id
  where l.tour_id = v_tour.id and l.organization_id = v_org
    and coalesce(o.devis, false) = false and o.cancelled_at is null and coalesce(s.own_delivery, false) = false;
  perform public.notify(v_org, 'STAFF', 'TOUR_EARLY_DEPARTURE',
    format('%s demande à rentrer avant %s', coalesce(v_who, 'Le livreur'), to_char(v_cutoff at time zone 'Europe/Paris', 'HH24"h"MI')),
    format('%s : %s récupérée(s), %s à traiter. Plus aucune pièce ne partira sur cette tournée.', v_tour.name, v_done, v_left),
    '/dashboard/tournees', 'delivery_tours', v_tour.id);
end;
$$;
revoke execute on function public.request_early_departure(uuid) from public, anon;
grant execute on function public.request_early_departure(uuid) to authenticated;

-- Comptoir : autoriser ou refuser le départ anticipé.
create or replace function public.answer_early_departure(p_tour_id uuid, p_allow boolean)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org uuid := public.current_user_org_id();
  v_tour public.delivery_tours;
  v_user uuid;
  v_cutoff timestamptz;
begin
  perform public.assert_counter_staff();
  perform public.assert_operational_access(v_org);
  select * into v_tour from public.delivery_tours t where t.id = p_tour_id and t.organization_id = v_org for update;
  if not found then
    raise exception 'Tournée introuvable.';
  end if;
  if v_tour.early_requested_at is null or v_tour.early_approved_at is not null then
    return;
  end if;
  if coalesce(p_allow, false) then
    update public.delivery_tours
    set early_approved_at = now(), early_approved_by = public.current_actor_id()
    where id = v_tour.id;
  else
    update public.delivery_tours
    set early_requested_at = null, early_requested_by = null
    where id = v_tour.id;
  end if;

  v_user := coalesce(v_tour.early_requested_by,
    (select p.user_id from public.profiles p where p.livreur_id = v_tour.livreur_id limit 1));
  v_cutoff := public.tour_cutoff_at(v_tour.id);
  if v_user is not null then
    perform public.notify(v_org, 'LIVREUR', 'TOUR_EARLY_DEPARTURE_ANSWER',
      case when coalesce(p_allow, false) then 'Départ anticipé autorisé' else 'Départ anticipé refusé' end,
      case when coalesce(p_allow, false)
        then format('%s : rentrez au magasin dès que chaque pièce est récupérée ou signalée.', v_tour.name)
        else format('%s : attendez le cutoff de %s.', v_tour.name,
                    coalesce(to_char(v_cutoff at time zone 'Europe/Paris', 'HH24"h"MI'), 'la tournée')) end,
      '/livreur', 'delivery_tours', v_tour.id, null, v_user);
  end if;
end;
$$;
revoke execute on function public.answer_early_departure(uuid, boolean) from public, anon;
grant execute on function public.answer_early_departure(uuid, boolean) to authenticated;

-- « Je suis arrivé au magasin » (livreur), ou « Arrivé » au comptoir.
create or replace function public.mark_tour_arrived(p_tour_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org uuid := public.current_user_org_id();
  v_actor text := public.supplier_tour_actor();
  v_livreur uuid := public.current_user_livreur_id();
  v_tour public.delivery_tours;
begin
  if v_org is null or v_actor not in ('STAFF', 'LIVREUR') then
    raise exception 'Accès réservé au magasin et au livreur.';
  end if;
  select * into v_tour from public.delivery_tours t where t.id = p_tour_id and t.organization_id = v_org for update;
  if not found then
    raise exception 'Tournée introuvable.';
  end if;
  if v_actor = 'LIVREUR' and v_tour.livreur_id is not null and v_tour.livreur_id <> v_livreur then
    raise exception 'Cette tournée est confiée à un autre livreur.';
  end if;
  if v_tour.status::text <> 'TERMINEE' then
    raise exception 'Déclarez d''abord le départ (« Je rentre au magasin »).';
  end if;
  if v_tour.arrived_at is null then
    update public.delivery_tours set arrived_at = now() where id = v_tour.id;
  end if;
end;
$$;
revoke execute on function public.mark_tour_arrived(uuid) from public, anon;
grant execute on function public.mark_tour_arrived(uuid) to authenticated;

-- Paramètres → Tournées : temps de retour des fournisseurs au magasin.
create or replace function public.set_tour_return_minutes(p_minutes integer)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org uuid := public.current_user_org_id();
begin
  if v_org is null or not public.is_org_admin() then
    raise exception 'Réservé à l''administrateur du magasin.';
  end if;
  if p_minutes is null or p_minutes < 5 or p_minutes > 180 then
    raise exception 'Temps de retour : entre 5 et 180 minutes.';
  end if;
  update public.organizations set tour_return_minutes = p_minutes where id = v_org;
end;
$$;
revoke execute on function public.set_tour_return_minutes(integer) from public, anon;
grant execute on function public.set_tour_return_minutes(integer) to authenticated;

-- Le bandeau du comptoir : tournées en route vers le magasin, demandes de
-- départ anticipé en attente.
create or replace function public.tour_returns_status()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  with org as (
    select o.id, o.tour_return_minutes as minutes
    from public.organizations o
    where o.id = public.current_user_org_id() and public.is_counter_staff()
  ),
  counts as (
    select l.tour_id,
           count(*) filter (where l.reception_status = 'RECEIVED' or l.pickup_status = 'PICKED_UP') as picked,
           count(*) filter (where l.pickup_status = 'UNAVAILABLE' and l.reception_status not in ('RECEIVED', 'NOT_RECEIVED')) as unavailable,
           count(*) filter (where l.reception_status not in ('RECEIVED', 'NOT_RECEIVED') and l.pickup_status is null) as pending
    from public.order_lines l
    join org on org.id = l.organization_id
    join public.orders o on o.id = l.order_id
    join public.suppliers s on s.id = l.supplier_id
    where coalesce(o.devis, false) = false and o.cancelled_at is null and coalesce(s.own_delivery, false) = false
      and l.tour_id in (
        select t.id from public.delivery_tours t
        where t.organization_id = org.id
          and t.tour_date between timezone('Europe/Paris', now())::date - 1 and timezone('Europe/Paris', now())::date)
    group by l.tour_id
  )
  select jsonb_build_object(
    'return_minutes', (select minutes from org),
    'returning', coalesce((
      select jsonb_agg(jsonb_build_object(
          'tour_id', t.id, 'tour_name', t.name, 'tour_date', t.tour_date,
          'livreur', coalesce(nullif(trim(lv.name), ''), 'Le livreur'),
          'departed_at', t.completed_at,
          'eta', t.completed_at + make_interval(mins => org.minutes),
          'picked', coalesce(c.picked, 0), 'unavailable', coalesce(c.unavailable, 0)
        ) order by t.completed_at)
      from public.delivery_tours t
      join org on org.id = t.organization_id
      left join public.livreurs lv on lv.id = t.livreur_id
      left join counts c on c.tour_id = t.id
      where t.status = 'TERMINEE' and t.arrived_at is null and t.completed_at is not null
        -- Forgotten « arrivé »: the banner stops an hour after the estimated arrival.
        and t.completed_at + make_interval(mins => org.minutes) > now() - interval '1 hour'
    ), '[]'::jsonb),
    'requests', coalesce((
      select jsonb_agg(jsonb_build_object(
          'tour_id', t.id, 'tour_name', t.name,
          'livreur', coalesce(nullif(trim(lv.name), ''), 'Le livreur'),
          'requested_at', t.early_requested_at,
          'cutoff_at', public.tour_cutoff_at(t.id),
          'picked', coalesce(c.picked, 0), 'pending', coalesce(c.pending, 0)
        ) order by t.early_requested_at)
      from public.delivery_tours t
      join org on org.id = t.organization_id
      left join public.livreurs lv on lv.id = t.livreur_id
      left join counts c on c.tour_id = t.id
      where t.early_requested_at is not null and t.early_approved_at is null
        and t.status <> 'TERMINEE'
        and t.tour_date = timezone('Europe/Paris', now())::date
    ), '[]'::jsonb)
  )
  where exists (select 1 from org);
$$;
revoke execute on function public.tour_returns_status() from public, anon;
grant execute on function public.tour_returns_status() to authenticated;

-- 5. ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.supplier_tour_board(p_date date DEFAULT NULL::date)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_actor text := public.supplier_tour_actor();
  v_org uuid := public.current_user_org_id();
  v_livreur uuid := public.current_user_livreur_id();
  v_staff boolean;
  v_today date := timezone('Europe/Paris', now())::date;
  v_date date := coalesce(p_date, timezone('Europe/Paris', now())::date);
begin
  v_staff := v_actor = 'STAFF';
  if not v_staff and (v_date < v_today or v_date > v_today + 6) then
    raise exception 'This tour date is not available.';
  end if;

  return jsonb_build_object(
    'date', v_date,
    -- Temps de retour des fournisseurs au magasin (arrivée estimée).
    'return_minutes', (select o.tour_return_minutes from public.organizations o where o.id = v_org),
    'defaults', case when v_staff then coalesce((
      select jsonb_agg(jsonb_build_object('tour_name', d.tour_name, 'livreur_id', d.livreur_id, 'livreur_name', l.name))
      from public.tour_livreur_defaults d
      join public.livreurs l on l.id = d.livreur_id
      where d.organization_id = v_org
    ), '[]'::jsonb) else '[]'::jsonb end,
    -- Pièces à récupérer les jours suivants (7 jours), pour ne pas rester sur un tableau vide.
    'upcoming', coalesce((
      select jsonb_agg(jsonb_build_object('date', u.tour_date, 'count', u.n) order by u.tour_date)
      from (
        select t.tour_date, count(*) as n
        from public.order_lines ol
        join public.delivery_tours t on t.id = ol.tour_id
        join public.orders o on o.id = ol.order_id
        join public.suppliers s on s.id = ol.supplier_id
        where ol.organization_id = v_org
          and t.organization_id = v_org
          and t.tour_date > v_date
          and t.tour_date <= greatest(v_date, v_today) + 7
          and (v_staff or ((t.livreur_id is null or t.livreur_id = v_livreur) and t.tour_date <= v_today + 6))
          and coalesce(o.devis, false) = false
          and o.cancelled_at is null
          and coalesce(s.own_delivery, false) = false
        group by t.tour_date
      ) u
    ), '[]'::jsonb),
    'schedule', public.tour_schedule_json(v_org),
    'tours', coalesce((
      select jsonb_agg(jsonb_build_object(
          'id', t.id,
          'name', t.name,
          'slot', to_char(t.slot_start, 'HH24:MI'),
          'status', t.status,
          'started_at', t.started_at,
          'completed_at', t.completed_at,
          'note', t.note,
          'livreur_id', t.livreur_id,
          'livreur_name', l.name,
          -- Retour au magasin (2026-12-11) : heure limite de commande, départ anticipé, arrivée.
          'cutoff_at', public.tour_cutoff_at(t.id),
          'arrived_at', t.arrived_at,
          'early_requested_at', t.early_requested_at,
          'early_approved_at', t.early_approved_at
        ) order by t.slot_start nulls last, t.name)
      from public.delivery_tours t
      left join public.livreurs l on l.id = t.livreur_id
      where t.organization_id = v_org
        and t.tour_date = v_date
        and (v_staff or t.livreur_id is null or t.livreur_id = v_livreur)
    ), '[]'::jsonb),
    'lines', coalesce((
      select jsonb_agg(jsonb_build_object(
          'id', ol.id,
          'tour_id', ol.tour_id,
          'order_id', o.id,
          'order_ref', o.ref_demande,
          'supplier_id', s.id,
          'supplier', s.name,
          'vendeur_id', o.vendeur_id,
          'vendeur', coalesce((
            select nullif(trim(pr.display_name), '') from public.profiles pr where pr.user_id = o.vendeur_id limit 1
          ), 'Vendeur'),
          'reference', ol.reference,
          'reference_commande', ol.reference_commande,
          'designation', ol.nom_produit,
          'quantity', ol.quantity,
          'received', ol.qte_recue,
          'reception_status', ol.reception_status,
          'pickup_status', ol.pickup_status,
          'pickup_at', ol.pickup_at,
          'pickup_by', (select pr.display_name from public.profiles pr where pr.user_id = ol.pickup_by limit 1),
          -- Commande déjà partie en livraison (case « Livraison » / envoi au livreur) : la pièce va au garage.
          'delivery_livreur_id', case when o.livreur_id is not null and o.workflow_status = 'IN_TRANSIT'::public.orders_workflow_status_enum then o.livreur_id end,
          'delivery_livreur', case when o.livreur_id is not null and o.workflow_status = 'IN_TRANSIT'::public.orders_workflow_status_enum then lv.name end,
          -- Le client à qui la pièce part en livraison (étiquette « Livraison · client », 2026-12-13), livreur compris.
          'delivery_client', case when o.livreur_id is not null and o.workflow_status = 'IN_TRANSIT'::public.orders_workflow_status_enum
            then coalesce(c.name, nullif(o.client_phone, '-'), 'Client comptoir') end,
          'is_restock', coalesce(o.is_restock, false),
          -- La caisse où ranger la pièce : réappro stock, commande d'un garage, ou client comptoir.
          'kind', case
            when coalesce(o.is_restock, false) then 'STOCK'
            when coalesce(c.is_garage, false) then 'GARAGE'
            else 'COMPTOIR'
          end,
          'client', case when v_staff then coalesce(
            c.name,
            case when coalesce(o.is_restock, false) then 'Réappro stock' end,
            nullif(o.client_phone, '-'),
            'Client comptoir'
          ) end
        ) order by t.slot_start nulls last, s.name, o.ref_demande, ol.reference)
      from public.order_lines ol
      join public.delivery_tours t on t.id = ol.tour_id
      join public.orders o on o.id = ol.order_id
      join public.suppliers s on s.id = ol.supplier_id
      left join public.clients c on c.id = o.client_id
      left join public.livreurs lv on lv.id = o.livreur_id
      where ol.organization_id = v_org
        and t.organization_id = v_org
        and t.tour_date = v_date
        and (v_staff or t.livreur_id is null or t.livreur_id = v_livreur)
        and coalesce(o.devis, false) = false
        and o.cancelled_at is null
        and coalesce(s.own_delivery, false) = false
    ), '[]'::jsonb),
    -- Retours confiés aux tournées du jour : chez le garage (récupérer) ou chez le fournisseur (déposer).
    'returns', coalesce((
      select jsonb_agg(jsonb_build_object(
          'id', r.id,
          'tour_id', r.leg_tour_id,
          'leg', r.livreur_leg,
          'status', r.leg_status,
          'ref', r.ref,
          'designation', r.designation,
          'quantity', r.quantity,
          'reference', ol.reference,
          'order_ref', o.ref_demande,
          'destination', case when r.livreur_leg = 'GARAGE_TO_STORE' then c.name else s.name end,
          'address', case when r.livreur_leg = 'GARAGE_TO_STORE' then c.address end,
          'city', case when r.livreur_leg = 'GARAGE_TO_STORE' then c.city end,
          'phone', case when r.livreur_leg = 'GARAGE_TO_STORE' then c.phone end,
          'slip', r.leg_slip,
          'note', r.leg_note,
          'done_at', r.leg_done_at,
          'done_by', (select pr.display_name from public.profiles pr where pr.user_id = r.leg_done_by limit 1)
        ) order by t.slot_start nulls last, r.livreur_leg, coalesce(c.name, s.name), r.created_at)
      from public.sales_returns r
      join public.delivery_tours t on t.id = r.leg_tour_id
      left join public.clients c on c.id = r.client_id
      left join public.suppliers s on s.id = r.supplier_id
      left join public.order_lines ol on ol.id = r.order_line_id
      left join public.orders o on o.id = r.order_id
      where r.organization_id = v_org
        and t.organization_id = v_org
        and t.tour_date = v_date
        and r.livreur_leg is not null
        and (v_staff or t.livreur_id is null or t.livreur_id = v_livreur)
    ), '[]'::jsonb)
  );
end;
$function$;

notify pgrst, 'reload schema';
