-- PM Work Order Tracker: database setup.
-- Paste this whole file into Supabase -> SQL Editor -> New query, and run it once.

-- One row per imported monthly spreadsheet.
create table if not exists public.months (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null default auth.uid() references auth.users on delete cascade,
  label       text not null,
  file_name   text,
  created_at  timestamptz not null default now(),
  unique (user_id, label)
);

-- One row per work order in a month's spreadsheet.
create table if not exists public.work_orders (
  id                 bigint generated always as identity primary key,
  month_id           uuid not null references public.months on delete cascade,
  user_id            uuid not null default auth.uid() references auth.users on delete cascade,
  wo_number          text not null,
  control_number     text,
  requested_on       text,
  manufacturer       text,
  model              text,
  model_description  text,
  serial             text,
  department         text,
  facility           text,
  found_at           timestamptz,   -- set when the unit is scanned / marked found
  found_via          text,          -- 'scan' or 'manual'
  closed_at          timestamptz,   -- set when the WO is entered in the work order system
  closed_via         text,          -- 'me', or 'others' when an open-WO list shows it closed
  unique (month_id, wo_number)
);
-- Added Dec 2026; safe to run on an existing database.
alter table public.work_orders add column if not exists closed_via text;

create index if not exists work_orders_month_idx on public.work_orders (month_id);

-- Only the signed-in owner can see or change their rows.
alter table public.months      enable row level security;
alter table public.work_orders enable row level security;

drop policy if exists "own months" on public.months;
create policy "own months" on public.months
  for all to authenticated
  using (user_id = auth.uid())
  with check (user_id = auth.uid());

drop policy if exists "own work orders" on public.work_orders;
create policy "own work orders" on public.work_orders
  for all to authenticated
  using (user_id = auth.uid())
  with check (
    user_id = auth.uid()
    and exists (select 1 from public.months m where m.id = month_id and m.user_id = auth.uid())
  );

revoke all on public.months, public.work_orders from anon;
grant select, insert, update, delete on public.months, public.work_orders to authenticated;

-- Live updates between phone and PC.
do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'work_orders'
  ) then
    alter publication supabase_realtime add table public.work_orders;
  end if;
end $$;
