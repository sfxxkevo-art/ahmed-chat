-- presence
alter table public.profiles add column if not exists last_seen timestamptz default now();
create or replace function public.touch() returns void
language sql security definer set search_path = public as
$$ update profiles set last_seen = now() where id = auth.uid() $$;
revoke all on function public.touch() from public, anon;
grant execute on function public.touch() to authenticated;

-- messages: stickers + replies
alter table public.messages alter column body set default '';
alter table public.messages drop constraint if exists messages_body_check;
alter table public.messages add column if not exists kind text not null default 'text' check (kind in ('text','sticker'));
alter table public.messages add column if not exists sticker_path text check (sticker_path is null or char_length(sticker_path) < 200);
alter table public.messages add column if not exists reply_to bigint references public.messages(id) on delete set null;
alter table public.messages add constraint messages_content_check check (
  (kind = 'text' and char_length(body) between 1 and 4000) or
  (kind = 'sticker' and sticker_path is not null));
drop policy if exists msg_send on public.messages;
create policy msg_send on public.messages for insert to authenticated with check (
  sender_id = auth.uid() and public.is_member(conversation_id)
  and (reply_to is null or exists (select 1 from public.messages m where m.id = messages.reply_to and m.conversation_id = messages.conversation_id)));

-- sticker library (per user)
create table if not exists public.stickers (
  id uuid primary key default gen_random_uuid(),
  owner uuid not null default auth.uid() references public.profiles(id) on delete cascade,
  path text not null,
  animated boolean not null default false,
  created_at timestamptz default now()
);
alter table public.stickers enable row level security;
create policy stk_own_read on public.stickers for select to authenticated using (owner = auth.uid());
create policy stk_own_ins on public.stickers for insert to authenticated with check (owner = auth.uid());
create policy stk_own_del on public.stickers for delete to authenticated using (owner = auth.uid());
revoke all on public.stickers from anon;
grant select, insert, delete on public.stickers to authenticated;

-- private storage bucket, 1 MB cap, image types only
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('stickers', 'stickers', false, 1048576, array['image/webp','image/png','image/gif'])
on conflict (id) do update set public = false, file_size_limit = 1048576, allowed_mime_types = array['image/webp','image/png','image/gif'];
create policy stk_obj_read on storage.objects for select to authenticated using (bucket_id = 'stickers');
create policy stk_obj_ins on storage.objects for insert to authenticated with check (bucket_id = 'stickers' and (storage.foldername(name))[1] = auth.uid()::text);
create policy stk_obj_del on storage.objects for delete to authenticated using (bucket_id = 'stickers' and (storage.foldername(name))[1] = auth.uid()::text);
