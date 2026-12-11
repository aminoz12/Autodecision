-- Alerte « Pièce indisponible » (2026-12-11, maquette de l'utilisateur).
--
-- Quand le livreur signale une pièce indisponible chez le fournisseur
-- (set_line_pickup → order_lines.pickup_status = 'UNAVAILABLE'), le comptoir
-- voit un bandeau en haut de chaque page et une fenêtre « Pièce indisponible —
-- À recommander ailleurs ». Un vendeur la prend en charge ; l'alerte reste
-- active jusqu'à ce que la pièce soit recommandée (change_line_supplier et
-- move_line_to_tour remettent pickup_status à null), reçue, ou abandonnée
-- (« non reçue »).
--
--  1. order_lines.unavailable_claimed_by / unavailable_claimed_at : qui a pris
--     l'alerte en charge, et quand. Remis à zéro dès que pickup_status change.
--  2. claim_unavailable_line(p_line_id) : « Je prends en charge ».
--  3. unavailable_part_alerts() : les alertes actives du magasin, noms résolus
--     (le comptoir ne lit pas les profils des livreurs).

-- 1. ---------------------------------------------------------------------
alter table public.order_lines
  add column if not exists unavailable_claimed_by uuid references auth.users (id) on delete set null,
  add column if not exists unavailable_claimed_at timestamptz;

create or replace function public.order_lines_unavailable_claim_reset()
returns trigger
language plpgsql
as $$
begin
  -- A new report, a re-order (back to « à récupérer ») or a pickup ends the claim.
  if new.pickup_status is distinct from old.pickup_status then
    new.unavailable_claimed_by := null;
    new.unavailable_claimed_at := null;
  end if;
  return new;
end;
$$;

drop trigger if exists order_lines_unavailable_claim_reset on public.order_lines;
create trigger order_lines_unavailable_claim_reset
  before update of pickup_status on public.order_lines
  for each row execute function public.order_lines_unavailable_claim_reset();

-- 2. ---------------------------------------------------------------------
create or replace function public.claim_unavailable_line(p_line_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org uuid := public.current_user_org_id();
  -- On the shop tablet, the person identified with their code.
  v_actor uuid := public.current_actor_id();
  v_line public.order_lines;
begin
  perform public.assert_counter_staff();
  perform public.assert_operational_access(v_org);
  select * into v_line from public.order_lines
  where id = p_line_id and organization_id = v_org
  for update;
  if not found then
    raise exception 'Pièce introuvable.';
  end if;
  if v_line.pickup_status is distinct from 'UNAVAILABLE' then
    raise exception 'Cette pièce n''est plus signalée indisponible.';
  end if;
  if v_line.unavailable_claimed_by is not null and v_line.unavailable_claimed_by <> v_actor then
    raise exception 'Déjà prise en charge par %.',
      coalesce((select p.display_name from public.profiles p where p.user_id = v_line.unavailable_claimed_by), 'un collègue');
  end if;
  if v_line.unavailable_claimed_by is null then
    update public.order_lines
    set unavailable_claimed_by = v_actor, unavailable_claimed_at = now()
    where id = v_line.id;
  end if;
end;
$$;

revoke execute on function public.claim_unavailable_line(uuid) from public, anon;
grant execute on function public.claim_unavailable_line(uuid) to authenticated;

-- 3. ---------------------------------------------------------------------
create or replace function public.unavailable_part_alerts()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(jsonb_agg(x.a order by x.reported_at desc nulls last), '[]'::jsonb)
  from (
    select l.pickup_at as reported_at, jsonb_build_object(
      'line_id', l.id,
      'order_id', o.id,
      'order_ref', o.ref_demande,
      'reference', l.reference,
      'reference_commande', l.reference_commande,
      'designation', l.nom_produit,
      'quantity', l.quantity,
      'supplier', s.name,
      'tour_date', t.tour_date,
      'tour_name', t.name,
      -- Same crates as the tournée board: réappro stock, garage, or counter client.
      'kind', case
        when coalesce(o.is_restock, false) then 'STOCK'
        when coalesce(c.is_garage, false) then 'GARAGE'
        else 'COMPTOIR'
      end,
      'client', c.name,
      'vendeur', vp.display_name,
      'reported_by', coalesce(lv.name, rp.display_name),
      'reported_at', l.pickup_at,
      'claimed_by_id', l.unavailable_claimed_by,
      'claimed_by', cp.display_name,
      'claimed_at', l.unavailable_claimed_at
    ) as a
    from public.order_lines l
    join public.orders o on o.id = l.order_id and o.organization_id = l.organization_id
    left join public.clients c on c.id = o.client_id
    left join public.suppliers s on s.id = l.supplier_id
    left join public.delivery_tours t on t.id = l.tour_id
    left join public.profiles vp on vp.user_id = o.vendeur_id
    left join public.profiles rp on rp.user_id = l.pickup_by
    left join public.livreurs lv on lv.id = rp.livreur_id
    left join public.profiles cp on cp.user_id = l.unavailable_claimed_by
    where public.is_counter_staff()
      and l.organization_id = public.current_user_org_id()
      and l.pickup_status = 'UNAVAILABLE'
      and l.reception_status not in ('RECEIVED', 'NOT_RECEIVED')
      and o.cancelled_at is null
      and not coalesce(o.devis, false)
    order by l.pickup_at desc nulls last
    limit 50
  ) x;
$$;

revoke execute on function public.unavailable_part_alerts() from public, anon;
grant execute on function public.unavailable_part_alerts() to authenticated;

notify pgrst, 'reload schema';
