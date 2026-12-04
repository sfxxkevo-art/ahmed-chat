create or replace function public.add_to_group(cid uuid, uid uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  if (select created_by from conversations where id=cid) is distinct from auth.uid() then raise exception 'only the creator can add'; end if;
  if (select kind from conversations where id=cid) <> 'group' then raise exception 'not a group'; end if;
  if not public.are_friends(auth.uid(), uid) then raise exception 'not friends'; end if;
  insert into members values (cid, uid) on conflict do nothing;
end $$;
