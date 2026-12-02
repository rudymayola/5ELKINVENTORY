create table if not exists public.inventory_state (
  user_id uuid primary key references auth.users (id) on delete cascade,
  snapshot jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

alter table public.inventory_state enable row level security;

revoke all on table public.inventory_state from public, anon, authenticated;
grant select, insert, update on table public.inventory_state to authenticated;

drop policy if exists "Users can read their own inventory" on public.inventory_state;
create policy "Users can read their own inventory"
  on public.inventory_state for select to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists "Users can create their own inventory" on public.inventory_state;
create policy "Users can create their own inventory"
  on public.inventory_state for insert to authenticated
  with check ((select auth.uid()) = user_id);

drop policy if exists "Users can update their own inventory" on public.inventory_state;
create policy "Users can update their own inventory"
  on public.inventory_state for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

notify pgrst, 'reload schema';
