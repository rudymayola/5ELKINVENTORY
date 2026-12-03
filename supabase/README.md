# Supabase setup

1. In the Supabase project SQL Editor, run [`schema.sql`](./schema.sql) if the original inventory table has not been created.
2. Run [`shared-roles-inventory.sql`](./shared-roles-inventory.sql). It creates the shared inventory and account-role policies. The oldest existing account becomes the initial Admin, and only that account's existing snapshot seeds the shared inventory. Other per-account rows are retained in the legacy table but are not merged or shown by the app.
3. Run [`employee-photos-storage.sql`](./employee-photos-storage.sql) to create the private photo bucket and its company-user access policies.
4. Restart the Next.js server so it loads the project URL and publishable key from `.env.local`.
5. Sign in. New accounts are assigned the User role; an Admin can change account roles from **User management**.

The app stores one company-wide snapshot in `public.shared_inventory_state`. Row Level Security requires a registered account. Database triggers prevent User accounts from deleting records or reducing the number of stations. Import/export controls are shown only to Admins; since the app must send inventory data to a User's browser for viewing and editing, the UI cannot prevent someone from manually copying data outside the app.

Employee photos are compressed and stored in the private `employee-photos` bucket; the shared snapshot keeps only their storage paths. Existing base64 photos are migrated automatically after setup, and the old `employee-records` browser-storage copy is removed only after the path-only snapshot is saved successfully. Older employee CSV exports with embedded image data remain importable.

If there are no accounts when the role script is run, create the owner account, then assign it the Admin role from the Supabase SQL Editor before using the app:

```sql
update public.user_profiles
set role = 'admin'
where email = 'owner@example.com';
```

Replace the example email with the owner's address. New sign-ups intentionally start as Users and cannot promote themselves.

Do not add a Supabase secret key to the browser or to `.env.local`.
