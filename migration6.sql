-- v4: invites, recovery codes, pin/mute, reactions, edit
drop trigger if exists enforce_signup_allowlist on auth.users;

alter table public.profiles add column if not exists is_admin boolean not null default false;
alter table public.profiles add column if not exists invited_with text;
revoke update on public.profiles from authenticated;
grant update (display_name) on public.profiles to authenticated;

create table if not exists public.invites (
  code text primary key,
  created_by uuid references public.profiles(id) on delete set null,
  note text check (note is null or char_length(note) <= 60),
  max_uses int not null default 1 check (max_uses between 1 and 100),
  uses int not null default 0,
  revoked boolean not null default false,
  created_at timestamptz default now()
);
alter table public.invites enable row level security;
revoke all on public.invites from anon, authenticated;

create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
declare c text; inv record;
begin
  c := upper(trim(coalesce(new.raw_user_meta_data->>'invite','')));
  select * into inv from invites where code = c for update;
  if not found or inv.revoked or inv.uses >= inv.max_uses then raise exception 'invalid invite'; end if;
  update invites set uses = uses + 1 where code = c;
  insert into public.profiles(id, username, display_name, invited_with)
  values (new.id, lower(new.raw_user_meta_data->>'username'),
          coalesce(nullif(new.raw_user_meta_data->>'display_name',''), new.raw_user_meta_data->>'username'), c);
  return new;
end $$;

create or replace function public.signup_check(uname text, code text) returns text
language plpgsql security definer set search_path = public as $$
declare inv record; c text := upper(trim(coalesce(code,'')));
begin
  if uname is null or uname !~ '^[a-z0-9_]{3,20}$' then return 'bad_username'; end if;
  select * into inv from invites where invites.code = c;
  if not found or inv.revoked or inv.uses >= inv.max_uses then return 'bad_invite'; end if;
  if exists (select 1 from profiles where username = uname) then return 'taken'; end if;
  return 'ok';
end $$;
revoke all on function public.signup_check(text, text) from public;
grant execute on function public.signup_check(text, text) to anon, authenticated;

create or replace function public.am_admin() returns boolean
language sql security definer stable set search_path = public as
$$ select coalesce((select is_admin from profiles where id = auth.uid()), false) $$;
revoke all on function public.am_admin() from public, anon;
grant execute on function public.am_admin() to authenticated;

create or replace function public.create_invite(uses_allowed int default 1, memo text default null) returns text
language plpgsql security definer set search_path = public, extensions as $$
declare h text; c text;
begin
  if not public.am_admin() then raise exception 'not allowed'; end if;
  h := upper(encode(gen_random_bytes(6), 'hex'));
  c := substr(h,1,4) || '-' || substr(h,5,4) || '-' || substr(h,9,4);
  insert into invites(code, created_by, note, max_uses) values (c, auth.uid(), nullif(trim(memo),''), greatest(1, least(coalesce(uses_allowed,1), 100)));
  return c;
end $$;
create or replace function public.list_invites() returns table(code text, note text, max_uses int, uses int, revoked boolean, created_at timestamptz)
language plpgsql security definer set search_path = public as $$
begin
  if not public.am_admin() then raise exception 'not allowed'; end if;
  return query select i.code, i.note, i.max_uses, i.uses, i.revoked, i.created_at from invites i order by i.created_at desc limit 100;
end $$;
create or replace function public.revoke_invite(icode text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.am_admin() then raise exception 'not allowed'; end if;
  update invites set revoked = true where code = upper(trim(icode));
end $$;
revoke all on function public.create_invite(int,text), public.list_invites(), public.revoke_invite(text) from public, anon;
grant execute on function public.create_invite(int,text), public.list_invites(), public.revoke_invite(text) to authenticated;

-- recovery codes
create table if not exists public.recovery (
  user_id uuid primary key references auth.users(id) on delete cascade,
  code_hash text not null,
  fails int not null default 0,
  locked_until timestamptz,
  created_at timestamptz default now()
);
alter table public.recovery enable row level security;
revoke all on public.recovery from anon, authenticated;

create or replace function public.make_recovery_code(uid uuid) returns text
language plpgsql security definer set search_path = public, extensions as $$
declare h text := upper(encode(gen_random_bytes(10), 'hex'));
begin
  insert into recovery(user_id, code_hash, fails, locked_until) values (uid, crypt(h, gen_salt('bf')), 0, null)
  on conflict (user_id) do update set code_hash = excluded.code_hash, fails = 0, locked_until = null, created_at = now();
  return substr(h,1,4)||'-'||substr(h,5,4)||'-'||substr(h,9,4)||'-'||substr(h,13,4)||'-'||substr(h,17,4);
end $$;
revoke all on function public.make_recovery_code(uuid) from public, anon, authenticated;

create or replace function public.new_recovery_code() returns text
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  return public.make_recovery_code(auth.uid());
end $$;
revoke all on function public.new_recovery_code() from public, anon;
grant execute on function public.new_recovery_code() to authenticated;

create or replace function public.reset_password(uname text, code text, newpass text) returns text
language plpgsql security definer set search_path = public, extensions as $$
declare uid uuid; r recovery; norm text;
begin
  select id into uid from profiles where username = lower(trim(coalesce(uname,'')));
  if uid is null then return 'bad'; end if;
  select * into r from recovery where user_id = uid for update;
  if not found then return 'bad'; end if;
  if r.locked_until is not null and r.locked_until > now() then return 'locked'; end if;
  if newpass is null or char_length(newpass) < 6 or char_length(newpass) > 72 then return 'weak'; end if;
  norm := upper(regexp_replace(coalesce(code,''), '[^0-9A-Fa-f]', '', 'g'));
  if crypt(norm, r.code_hash) <> r.code_hash then
    if r.fails + 1 >= 5 then
      update recovery set fails = 0, locked_until = now() + interval '1 hour' where user_id = uid;
    else
      update recovery set fails = fails + 1 where user_id = uid;
    end if;
    return 'bad';
  end if;
  update auth.users set encrypted_password = crypt(newpass, gen_salt('bf')), updated_at = now() where id = uid;
  delete from auth.sessions where user_id = uid;
  return 'ok:' || public.make_recovery_code(uid);
end $$;
revoke all on function public.reset_password(text,text,text) from public;
grant execute on function public.reset_password(text,text,text) to anon, authenticated;

-- pin / mute
create table if not exists public.conv_prefs (
  conversation_id uuid references public.conversations(id) on delete cascade,
  user_id uuid references public.profiles(id) on delete cascade,
  pinned boolean not null default false,
  muted boolean not null default false,
  primary key (conversation_id, user_id)
);
alter table public.conv_prefs enable row level security;
drop policy if exists prefs_sel on public.conv_prefs;
create policy prefs_sel on public.conv_prefs for select to authenticated using (user_id = auth.uid());
revoke all on public.conv_prefs from anon, authenticated;
grant select on public.conv_prefs to authenticated;
create or replace function public.set_pref(cid uuid, p_pinned boolean default null, p_muted boolean default null) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_member(cid) then raise exception 'not a member'; end if;
  insert into conv_prefs(conversation_id, user_id, pinned, muted)
  values (cid, auth.uid(), coalesce(p_pinned,false), coalesce(p_muted,false))
  on conflict (conversation_id, user_id) do update
    set pinned = coalesce(p_pinned, conv_prefs.pinned), muted = coalesce(p_muted, conv_prefs.muted);
end $$;
revoke all on function public.set_pref(uuid,boolean,boolean) from public, anon;
grant execute on function public.set_pref(uuid,boolean,boolean) to authenticated;

-- reactions
create table if not exists public.reactions (
  message_id bigint references public.messages(id) on delete cascade,
  user_id uuid references public.profiles(id) on delete cascade,
  conversation_id uuid not null references public.conversations(id) on delete cascade,
  emoji text not null check (char_length(emoji) between 1 and 16),
  created_at timestamptz default now(),
  primary key (message_id, user_id)
);
create index if not exists reactions_conv on public.reactions (conversation_id);
alter table public.reactions enable row level security;
drop policy if exists react_sel on public.reactions;
create policy react_sel on public.reactions for select to authenticated using (public.is_member(conversation_id));
revoke all on public.reactions from anon, authenticated;
grant select on public.reactions to authenticated;
create or replace function public.react(mid bigint, e text) returns void
language plpgsql security definer set search_path = public as $$
declare cid uuid;
begin
  select conversation_id into cid from messages where id = mid and deleted_at is null;
  if cid is null or not public.is_member(cid) then raise exception 'not allowed'; end if;
  if e is null or char_length(trim(e)) = 0 then
    delete from reactions where message_id = mid and user_id = auth.uid();
  else
    insert into reactions(message_id, user_id, conversation_id, emoji) values (mid, auth.uid(), cid, left(trim(e), 16))
    on conflict (message_id, user_id) do update set emoji = excluded.emoji, created_at = now();
  end if;
end $$;
revoke all on function public.react(bigint,text) from public, anon;
grant execute on function public.react(bigint,text) to authenticated;

-- edit
alter table public.messages add column if not exists edited_at timestamptz;
create or replace function public.edit_message(mid bigint, nb text) returns void
language plpgsql security definer set search_path = public as $$
begin
  nb := trim(coalesce(nb,''));
  if char_length(nb) < 1 or char_length(nb) > 4000 then raise exception 'bad text'; end if;
  update messages set body = nb, edited_at = now()
   where id = mid and sender_id = auth.uid() and kind = 'text' and deleted_at is null;
  if not found then raise exception 'not allowed'; end if;
end $$;
revoke all on function public.edit_message(bigint,text) from public, anon;
grant execute on function public.edit_message(bigint,text) to authenticated;

alter publication supabase_realtime add table public.reactions;
select 'ok' as done;
