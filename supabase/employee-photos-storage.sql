insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'employee-photos',
  'employee-photos',
  false,
  1048576,
  array['image/jpeg']
)
on conflict (id) do update
set
  name = excluded.name,
  public = false,
  file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "Company users can read employee photos" on storage.objects;
create policy "Company users can read employee photos"
on storage.objects
for select
to authenticated
using (
  bucket_id = 'employee-photos'
  and (select private.has_inventory_access())
);

drop policy if exists "Company users can upload employee photos" on storage.objects;
create policy "Company users can upload employee photos"
on storage.objects
for insert
to authenticated
with check (
  bucket_id = 'employee-photos'
  and (select private.has_inventory_access())
  and (storage.foldername(name))[1] = (select auth.uid())::text
);
