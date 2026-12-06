-- « À réintégrer pour le stock » = un pense-bête de pièces à remettre en stock (2026-11-13).
--
-- La première version (20261111010000) listait automatiquement le réappro
-- reçu à remettre en rayon ; ce n'est pas ce que voulait le comptoir : un
-- simple pense-bête où l'on note la référence d'une pièce pour ne pas oublier
-- de la remettre en stock, et qu'on coche une fois fait. Les objets du
-- rangement automatique sont retirés, la table du pense-bête est créée.

drop function if exists public.restock_to_shelve();
drop function if exists public.shelve_restock_line(uuid);
drop index if exists public.idx_order_lines_to_shelve;
alter table public.order_lines
  drop column if exists shelved_qty,
  drop column if exists shelved_at,
  drop column if exists shelved_by;

create table if not exists public.stock_reminders (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  reference text not null check (length(trim(reference)) > 0),
  designation text,
  quantity integer not null default 1 check (quantity > 0),
  note text,
  created_by uuid default auth.uid(),
  created_at timestamptz not null default now(),
  done_at timestamptz,
  done_by uuid
);

create index if not exists idx_stock_reminders_open
  on public.stock_reminders (organization_id, created_at desc)
  where done_at is null;

alter table public.stock_reminders enable row level security;

-- Le personnel du comptoir (admin, caissier) du magasin, tant que l'abonnement est actif.
drop policy if exists stock_reminders_staff on public.stock_reminders;
create policy stock_reminders_staff on public.stock_reminders
  for all
  using (
    organization_id = public.current_user_org_id()
    and public.has_operational_access(organization_id)
    and public.is_counter_staff()
  )
  with check (
    organization_id = public.current_user_org_id()
    and public.has_operational_access(organization_id)
    and public.is_counter_staff()
  );

grant select, insert, update, delete on public.stock_reminders to authenticated;
revoke all on public.stock_reminders from anon;

notify pgrst, 'reload schema';
