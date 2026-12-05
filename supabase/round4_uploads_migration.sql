-- Round 4: authenticated direct-to-private-storage uploads.
-- Run after schema.sql and round3_migration.sql.

insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
values (
  'dante-sources','dante-sources',false,10485760,
  array['application/pdf','application/vnd.openxmlformats-officedocument.wordprocessingml.document','image/png','image/jpeg','image/webp']
)
on conflict (id) do update
set public=false,file_size_limit=10485760,allowed_mime_types=excluded.allowed_mime_types;

drop policy if exists "workspace members add private Dante uploads" on storage.objects;
create policy "workspace members add private Dante uploads" on storage.objects
for insert to authenticated with check (
  bucket_id='dante-sources'
  and (storage.foldername(name))[2] in ('policies','images','logos')
  and exists (
    select 1 from public.workspace_members wm
    where wm.workspace_id=((storage.foldername(name))[1])::uuid
      and wm.user_id=(select auth.uid())
      and ((storage.foldername(name))[2] <> 'logos' or wm.role='admin')
  )
);
