create table public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  username text unique not null check (username ~ '^[a-z0-9_]{3,20}$'),
  display_name text not null,
  created_at timestamptz default now()
);
create table public.friendships (
  id bigserial primary key,
  requester uuid not null references public.profiles(id) on delete cascade,
  addressee uuid not null references public.profiles(id) on delete cascade,
  status text not null default 'pending' check (status in ('pending','accepted')),
  created_at timestamptz default now(),
  check (requester <> addressee),
  unique (requester, addressee)
);
create table public.conversations (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('direct','group')),
  name text,
  created_by uuid references public.profiles(id),
  created_at timestamptz default now()
);
create table public.members (
  conversation_id uuid references public.conversations(id) on delete cascade,
  user_id uuid references public.profiles(id) on delete cascade,
  primary key (conversation_id, user_id)
);
create table public.messages (
  id bigserial primary key,
  conversation_id uuid not null references public.conversations(id) on delete cascade,
  sender_id uuid not null references public.profiles(id),
  body text not null check (char_length(body) between 1 and 4000),
  created_at timestamptz default now()
);
create index on public.messages (conversation_id, id);
create index on public.members (user_id);

alter table public.profiles enable row level security;
alter table public.friendships enable row level security;
alter table public.conversations enable row level security;
alter table public.members enable row level security;
alter table public.messages enable row level security;

create or replace function public.is_member(cid uuid) returns boolean
language sql security definer set search_path = public stable as
$$ select exists(select 1 from members where conversation_id = cid and user_id = auth.uid()) $$;

create or replace function public.are_friends(a uuid, b uuid) returns boolean
language sql security definer set search_path = public stable as
$$ select exists(select 1 from friendships where status='accepted' and ((requester=a and addressee=b) or (requester=b and addressee=a))) $$;

-- profiles: signed-in users can read all (needed for search), edit only own
create policy profiles_read on public.profiles for select to authenticated using (true);
create policy profiles_update on public.profiles for update to authenticated using (id = auth.uid()) with check (id = auth.uid());

-- friendships
create policy fr_read on public.friendships for select to authenticated using (requester = auth.uid() or addressee = auth.uid());
create policy fr_insert on public.friendships for insert to authenticated with check (requester = auth.uid() and status = 'pending');
create policy fr_accept on public.friendships for update to authenticated using (addressee = auth.uid()) with check (addressee = auth.uid() and status = 'accepted');
create policy fr_delete on public.friendships for delete to authenticated using (requester = auth.uid() or addressee = auth.uid());

-- conversations / members: only through membership; creation through RPC
create policy conv_read on public.conversations for select to authenticated using (public.is_member(id));
create policy mem_read on public.members for select to authenticated using (public.is_member(conversation_id));
create policy mem_leave on public.members for delete to authenticated using (user_id = auth.uid());

-- messages
create policy msg_read on public.messages for select to authenticated using (public.is_member(conversation_id));
create policy msg_send on public.messages for insert to authenticated with check (sender_id = auth.uid() and public.is_member(conversation_id));

-- signup trigger
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles(id, username, display_name)
  values (new.id, lower(new.raw_user_meta_data->>'username'),
          coalesce(nullif(new.raw_user_meta_data->>'display_name',''), new.raw_user_meta_data->>'username'));
  return new;
end $$;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

-- RPCs
create or replace function public.start_direct(other uuid) returns uuid
language plpgsql security definer set search_path = public as $$
declare cid uuid;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  if not public.are_friends(auth.uid(), other) then raise exception 'not friends'; end if;
  select c.id into cid from conversations c
   where c.kind='direct'
     and exists(select 1 from members m where m.conversation_id=c.id and m.user_id=auth.uid())
     and exists(select 1 from members m where m.conversation_id=c.id and m.user_id=other) limit 1;
  if cid is null then
    insert into conversations(kind, created_by) values ('direct', auth.uid()) returning id into cid;
    insert into members values (cid, auth.uid()), (cid, other);
  end if;
  return cid;
end $$;

create or replace function public.create_group(gname text, member_ids uuid[]) returns uuid
language plpgsql security definer set search_path = public as $$
declare cid uuid; u uuid;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  if gname is null or char_length(trim(gname)) = 0 then raise exception 'name required'; end if;
  insert into conversations(kind, name, created_by) values ('group', trim(gname), auth.uid()) returning id into cid;
  insert into members values (cid, auth.uid());
  foreach u in array member_ids loop
    if u <> auth.uid() and public.are_friends(auth.uid(), u) then
      insert into members values (cid, u) on conflict do nothing;
    end if;
  end loop;
  return cid;
end $$;

create or replace function public.add_to_group(cid uuid, uid uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_member(cid) then raise exception 'not a member'; end if;
  if (select kind from conversations where id=cid) <> 'group' then raise exception 'not a group'; end if;
  if not public.are_friends(auth.uid(), uid) then raise exception 'not friends'; end if;
  insert into members values (cid, uid) on conflict do nothing;
end $$;

revoke all on function public.start_direct, public.create_group, public.add_to_group from public, anon;
grant execute on function public.start_direct, public.create_group, public.add_to_group, public.is_member, public.are_friends to authenticated;

-- table privileges: authenticated only, never anon
revoke all on all tables in schema public from anon;
grant select, update on public.profiles to authenticated;
grant select, insert, update, delete on public.friendships to authenticated;
grant select on public.conversations to authenticated;
grant select, delete on public.members to authenticated;
grant select, insert on public.messages to authenticated;
grant usage, select on all sequences in schema public to authenticated;

alter publication supabase_realtime add table public.messages;
alter publication supabase_realtime add table public.friendships;
alter publication supabase_realtime add table public.members;
