-- Apply the same active-account, scope and MFA checks to direct Storage requests.
drop policy if exists "Owner or admin reads driver files" on storage.objects;
create policy "Owner or admin reads driver files" on storage.objects for select to authenticated using (
  bucket_id='driver-documents' and (
    ((storage.foldername(name))[1]=(select auth.uid())::text and exists(select 1 from public.users u where u.id=(select auth.uid()) and u.account_status='active'))
    or godrop_private.admin_has_scope((select auth.uid()),'operations')
  )
);
drop policy if exists "Driver can upload own documents" on storage.objects;
create policy "Driver can upload own documents" on storage.objects for insert to authenticated with check (
  bucket_id='driver-documents' and (storage.foldername(name))[1]=(select auth.uid())::text
  and exists(select 1 from public.users u where u.id=(select auth.uid()) and u.account_status='active')
  and exists(select 1 from public.driver_profiles d where d.id=(select auth.uid()))
);
drop policy if exists "Owners read item photos" on storage.objects;
create policy "Owners read item photos" on storage.objects for select to authenticated using (
  bucket_id='delivery-item-photos' and (storage.foldername(name))[1]=(select auth.uid())::text
  and exists(select 1 from public.users u where u.id=(select auth.uid()) and u.account_status='active')
);
drop policy if exists "Customer can upload own item photos" on storage.objects;
create policy "Customer can upload own item photos" on storage.objects for insert to authenticated with check (
  bucket_id='delivery-item-photos' and (storage.foldername(name))[1]=(select auth.uid())::text
  and exists(select 1 from public.users u where u.id=(select auth.uid()) and u.account_status='active')
);
update storage.buckets set public=false,file_size_limit=10485760,allowed_mime_types=array['image/jpeg','image/png','image/webp','application/pdf'] where id='driver-documents';
update storage.buckets set public=false,file_size_limit=5242880,allowed_mime_types=array['image/jpeg','image/png','image/webp'] where id='delivery-item-photos';
-- This compatibility check needs no definer privileges. Use the existing scoped guard.
create or replace function public.is_admin() returns boolean language sql stable security invoker set search_path='' as $$
 select godrop_private.admin_has_scope(auth.uid(),'any')
$$;
revoke all on function public.is_admin() from public,anon;
grant execute on function public.is_admin() to authenticated,service_role;
