begin;

create schema if not exists private;

create table if not exists public.user_profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  email text,
  role text not null default 'user' check (role in ('admin', 'user')),
  created_at timestamptz not null default now()
);

create or replace function private.is_inventory_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.user_profiles
    where id = (select auth.uid())
      and role = 'admin'
  );
$$;

create or replace function private.has_inventory_access()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.user_profiles
    where id = (select auth.uid())
  );
$$;

revoke all on function private.is_inventory_admin() from public, anon;
revoke all on function private.has_inventory_access() from public, anon;
grant usage on schema private to authenticated;
grant execute on function private.is_inventory_admin() to authenticated;
grant execute on function private.has_inventory_access() to authenticated;

insert into public.user_profiles (id, email, role, created_at)
select
  users.id,
  users.email,
  case
    when users.id = (select id from auth.users order by created_at, id limit 1) then 'admin'
    else 'user'
  end,
  users.created_at
from auth.users as users
on conflict (id) do nothing;

update public.user_profiles
set role = 'admin'
where id = (select id from auth.users order by created_at, id limit 1)
  and not exists (
    select 1
    from public.user_profiles
    where role = 'admin'
  );

create or replace function public.handle_inventory_auth_user_profile()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.user_profiles (id, email, role)
  values (new.id, new.email, 'user')
  on conflict (id) do update
    set email = excluded.email;
  return new;
end;
$$;

revoke all on function public.handle_inventory_auth_user_profile() from public, anon, authenticated;

drop trigger if exists on_auth_user_created_inventory_profile on auth.users;
create trigger on_auth_user_created_inventory_profile
  after insert on auth.users
  for each row execute function public.handle_inventory_auth_user_profile();

drop trigger if exists on_auth_user_email_updated_inventory_profile on auth.users;
create trigger on_auth_user_email_updated_inventory_profile
  after update of email on auth.users
  for each row execute function public.handle_inventory_auth_user_profile();

create or replace function public.manage_inventory_user_role(
  target_user_id uuid,
  requested_role text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_is_admin boolean;
  another_admin_exists boolean;
begin
  if not (select private.is_inventory_admin()) then
    raise exception 'Only an admin can change account roles.'
      using errcode = '42501';
  end if;

  if requested_role is distinct from 'admin' and requested_role is distinct from 'user' then
    raise exception 'Role must be admin or user.'
      using errcode = '22023';
  end if;

  if target_user_id = (select auth.uid()) and requested_role <> 'admin' then
    raise exception 'You cannot remove your own admin role.'
      using errcode = '42501';
  end if;

  select exists (
    select 1 from public.user_profiles
    where id = target_user_id and role = 'admin'
  ) into target_is_admin;

  if target_is_admin and requested_role = 'user' then
    select exists (
      select 1 from public.user_profiles
      where role = 'admin' and id <> target_user_id
    ) into another_admin_exists;

    if not another_admin_exists then
      raise exception 'At least one admin account must remain.'
        using errcode = '42501';
    end if;
  end if;

  update public.user_profiles
  set role = requested_role
  where id = target_user_id;

  if not found then
    raise exception 'Account was not found.'
      using errcode = 'P0002';
  end if;
end;
$$;

revoke all on function public.manage_inventory_user_role(uuid, text) from public, anon;
grant execute on function public.manage_inventory_user_role(uuid, text) to authenticated;

create table if not exists public.shared_inventory_state (
  id smallint primary key default 1 check (id = 1),
  snapshot jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

insert into public.shared_inventory_state (id, snapshot)
select
  1,
  coalesce((
    select legacy.snapshot
    from public.inventory_state as legacy
    join public.user_profiles as profile on profile.id = legacy.user_id
    where profile.role = 'admin'
    order by legacy.updated_at desc
    limit 1
  ), '{}'::jsonb)
on conflict (id) do nothing;

create or replace function private.guard_shared_inventory_update()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  array_key text;
  previous_record jsonb;
  previous_array jsonb;
  next_array jsonb;
  floor_name text;
  previous_stations jsonb;
  next_stations jsonb;
begin
  if tg_op = 'DELETE' then
    if (select private.is_inventory_admin()) then
      return old;
    end if;
    raise exception 'Only admins can delete the shared inventory.'
      using errcode = '42501';
  end if;

  if (select private.is_inventory_admin()) then
    return new;
  end if;

  if new.id is distinct from old.id then
    raise exception 'The shared inventory identifier cannot be changed.'
      using errcode = '42501';
  end if;

  foreach array_key in array array[
    'items', 'cpus', 'suppliers', 'monitors', 'brands', 'employees',
    'headsets', 'cameras', 'mice', 'keyboards', 'activities'
  ]
  loop
    previous_array := coalesce(old.snapshot -> array_key, '[]'::jsonb);
    next_array := coalesce(new.snapshot -> array_key, '[]'::jsonb);

    if jsonb_typeof(previous_array) = 'array' then
      for previous_record in
        select value from jsonb_array_elements(previous_array)
      loop
        if jsonb_typeof(next_array) <> 'array' then
          raise exception 'Users cannot delete inventory records.'
            using errcode = '42501';
        end if;

        if not exists (
          select 1
          from jsonb_array_elements(next_array) as candidate(value)
          where candidate.value ->> 'id' = previous_record ->> 'id'
        ) then
          raise exception 'Users cannot delete inventory records.'
            using errcode = '42501';
        end if;
      end loop;
    end if;
  end loop;

  for floor_name in
    select key
    from jsonb_each(
      case
        when jsonb_typeof(old.snapshot -> 'stationsByFloor') = 'object'
          then old.snapshot -> 'stationsByFloor'
        else '{}'::jsonb
      end
    )
  loop
    previous_stations := old.snapshot -> 'stationsByFloor' -> floor_name;
    next_stations := new.snapshot -> 'stationsByFloor' -> floor_name;

    if jsonb_typeof(previous_stations) = 'array' then
      if jsonb_typeof(next_stations) is distinct from 'array' then
        raise exception 'Users cannot delete stations.'
          using errcode = '42501';
      end if;

      if jsonb_array_length(next_stations) < jsonb_array_length(previous_stations) then
        raise exception 'Users cannot delete stations.'
          using errcode = '42501';
      end if;
    end if;
  end loop;

  return new;
end;
$$;

revoke all on function private.guard_shared_inventory_update() from public, anon;
grant execute on function private.guard_shared_inventory_update() to authenticated;

alter table public.user_profiles enable row level security;
revoke all on table public.user_profiles from public, anon, authenticated;
grant select on table public.user_profiles to authenticated;

drop policy if exists "Users can read their own inventory profile" on public.user_profiles;
create policy "Users can read their own inventory profile"
  on public.user_profiles for select to authenticated
  using ((select auth.uid()) = id or (select private.is_inventory_admin()));

alter table public.shared_inventory_state enable row level security;
revoke all on table public.shared_inventory_state from public, anon, authenticated;
grant select, update on table public.shared_inventory_state to authenticated;

drop policy if exists "Company users can read the shared inventory" on public.shared_inventory_state;
create policy "Company users can read the shared inventory"
  on public.shared_inventory_state for select to authenticated
  using ((select private.has_inventory_access()));

drop policy if exists "Company users can update the shared inventory" on public.shared_inventory_state;
create policy "Company users can update the shared inventory"
  on public.shared_inventory_state for update to authenticated
  using ((select private.has_inventory_access()))
  with check ((select private.has_inventory_access()));

drop trigger if exists guard_shared_inventory_update on public.shared_inventory_state;
create trigger guard_shared_inventory_update
  before update or delete on public.shared_inventory_state
  for each row execute function private.guard_shared_inventory_update();

revoke all on table public.inventory_state from anon, authenticated;

notify pgrst, 'reload schema';
commit;
