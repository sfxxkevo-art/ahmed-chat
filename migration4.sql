-- presence: return server time so clients can correct for clock skew
drop function if exists public.touch();
create or replace function public.touch() returns timestamptz
language sql security definer set search_path = public as
$$ update profiles set last_seen = now() where id = auth.uid() returning now() $$;
revoke all on function public.touch() from public, anon;
grant execute on function public.touch() to authenticated;

-- messages: images, voice, soft delete
alter table public.messages add column if not exists media_path text check (media_path is null or char_length(media_path) < 300);
alter table public.messages add column if not exists deleted_at timestamptz;
alter table public.messages drop constraint if exists messages_kind_check;
alter table public.messages add constraint messages_kind_check check (kind in ('text','sticker','image','voice'));
alter table public.messages drop constraint if exists messages_content_check;
alter table public.messages add constraint messages_content_check check (
  deleted_at is not null
  or (kind = 'text' and char_length(body) between 1 and 4000)
  or (kind = 'sticker' and sticker_path is not null)
  or (kind in ('image','voice') and media_path is not null and char_length(body) <= 1000));
drop policy if exists msg_send on public.messages;
create policy msg_send on public.messages for insert to authenticated with check (
  sender_id = auth.uid() and public.is_member(conversation_id)
  and deleted_at is null
  and (media_path is null or media_path like conversation_id::text || '/' || auth.uid()::text || '/%')
  and (reply_to is null or exists (select 1 from public.messages m where m.id = messages.reply_to and m.conversation_id = messages.conversation_id)));

create or replace function public.delete_message(mid bigint) returns text
language plpgsql security definer set search_path = public as $$
declare old text;
begin
  select media_path into old from messages where id = mid and sender_id = auth.uid() and deleted_at is null;
  if not found then raise exception 'not allowed'; end if;
  update messages set deleted_at = now(), body = '', sticker_path = null, media_path = null where id = mid;
  return old;
end $$;
revoke all on function public.delete_message(bigint) from public, anon;
grant execute on function public.delete_message(bigint) to authenticated;

-- read state
create table if not exists public.reads (
  conversation_id uuid references public.conversations(id) on delete cascade,
  user_id uuid references public.profiles(id) on delete cascade,
  last_read_id bigint not null default 0,
  primary key (conversation_id, user_id)
);
alter table public.reads enable row level security;
drop policy if exists reads_sel on public.reads;
create policy reads_sel on public.reads for select to authenticated using (public.is_member(conversation_id));
revoke all on public.reads from anon, authenticated;
grant select on public.reads to authenticated;

create or replace function public.mark_read(cid uuid, mid bigint) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_member(cid) then raise exception 'not a member'; end if;
  insert into reads(conversation_id, user_id, last_read_id) values (cid, auth.uid(), mid)
  on conflict (conversation_id, user_id) do update set last_read_id = greatest(reads.last_read_id, excluded.last_read_id);
end $$;
revoke all on function public.mark_read(uuid, bigint) from public, anon;
grant execute on function public.mark_read(uuid, bigint) to authenticated;

create or replace function public.unread_summary()
returns table(conversation_id uuid, unread bigint, last_at timestamptz, last_id bigint)
language sql stable security invoker set search_path = public as $$
  select m.conversation_id,
         count(*) filter (where m.id > coalesce(r.last_read_id, 0) and m.sender_id <> auth.uid() and m.deleted_at is null),
         max(m.created_at), max(m.id)
  from messages m
  left join reads r on r.conversation_id = m.conversation_id and r.user_id = auth.uid()
  group by m.conversation_id, r.last_read_id
$$;
revoke all on function public.unread_summary() from public, anon;
grant execute on function public.unread_summary() to authenticated;

-- private media bucket: only members of the conversation can read; 5MB cap; audio + jpeg only
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('media', 'media', false, 5242880, array['audio/webm','audio/mp4','audio/ogg','image/jpeg'])
on conflict (id) do update set public = false, file_size_limit = 5242880, allowed_mime_types = array['audio/webm','audio/mp4','audio/ogg','image/jpeg'];
drop policy if exists media_read on storage.objects;
drop policy if exists media_ins on storage.objects;
drop policy if exists media_del on storage.objects;
create policy media_read on storage.objects for select to authenticated
  using (bucket_id = 'media' and public.is_member(((storage.foldername(name))[1])::uuid));
create policy media_ins on storage.objects for insert to authenticated
  with check (bucket_id = 'media' and (storage.foldername(name))[2] = auth.uid()::text
              and public.is_member(((storage.foldername(name))[1])::uuid));
create policy media_del on storage.objects for delete to authenticated
  using (bucket_id = 'media' and (storage.foldername(name))[2] = auth.uid()::text);
