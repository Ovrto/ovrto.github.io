-- Fixes from the full QA review of 24 Dec 2026 (BUG numbers match Ovrto_QA_Report.xlsx)

-- BUG-01: a file in the private "chat" storage opens only for people who can see the message, task or project document it is on
create or replace function public.chat_file_visible(fname text) returns boolean
language plpgsql stable security definer set search_path to 'public' as $$
declare ws uuid; one jsonb := jsonb_build_array(jsonb_build_object('path', fname));
begin
  if auth.uid() is null or split_part(fname, '/', 1) !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then return false; end if;
  ws := split_part(fname, '/', 1)::uuid;
  if not in_ws(ws) then return false; end if;
  if split_part(fname, '/', 2) = auth.uid()::text then return true; end if;
  return exists (select 1 from messages m where m.workspace_id = ws and m.files @> one and can_see_channel(m.channel_id))
      or exists (select 1 from tasks t where t.workspace_id = ws and t.files @> one)
      or exists (select 1 from projects p where p.workspace_id = ws and p.docs @> jsonb_build_array(jsonb_build_object('files', one)));
end $$;
revoke all on function public.chat_file_visible(text) from public, anon;
grant execute on function public.chat_file_visible(text) to authenticated, service_role;
create index if not exists messages_files_idx on public.messages using gin (files jsonb_path_ops);
create index if not exists tasks_files_idx on public.tasks using gin (files jsonb_path_ops);
alter policy "chat files read" on storage.objects using (case when bucket_id = 'chat' then public.chat_file_visible(name) else false end);

-- BUG-02, BUG-03: only admins delete a project, and one with money records only by the people who write its money
drop policy "members use projects" on public.projects;
create policy "members see projects" on public.projects for select using (in_ws(workspace_id));
create policy "members add projects" on public.projects for insert with check (in_ws(workspace_id));
create policy "members edit projects" on public.projects for update using (in_ws(workspace_id)) with check (in_ws(workspace_id));
create policy "admins delete projects" on public.projects for delete using (ws_admin(workspace_id));
create or replace function public.project_money_keep() returns trigger
language plpgsql security definer set search_path to 'public' as $$
begin
  if auth.uid() is not null and not can_edit_project_money(old.id) and exists (select 1 from project_money pm where pm.project_id = old.id
       and (coalesce(pm.contract, '{}'::jsonb) <> '{}'::jsonb or coalesce(pm.payments, '[]'::jsonb) <> '[]'::jsonb or coalesce(pm.costs, '[]'::jsonb) <> '[]'::jsonb)) then
    raise exception 'This project has a contract or payments. Ask the company owner to delete it.';
  end if;
  return old;
end $$;
create trigger projects_money_keep before delete on public.projects for each row execute function public.project_money_keep();

-- BUG-05: a bug is closed by its reviewer (or an admin), not by the person who fixed it
create or replace function public.status_guard() returns trigger
language plpgsql set search_path to 'public' as $$
declare bug boolean; rv uuid;
begin
  if current_user not in ('authenticated', 'anon') or ws_admin(old.workspace_id) then return new; end if;
  bug := exists (select 1 from task_types y where y.id in (old.type_id, new.type_id) and y.is_bug);
  rv := coalesce(old.reviewer_id, (select w.default_reviewer from workspaces w where w.id = old.workspace_id));
  if bug and new.reviewer_id is distinct from old.reviewer_id and new.reviewer_id = auth.uid() and old.assignee_id = auth.uid() and rv is not null and rv <> auth.uid() then
    raise exception 'You can’t review a bug you fixed. Pick someone else.';
  end if;
  if new.status_id is not distinct from old.status_id then return new; end if;
  if bug and rv is not null and rv <> auth.uid()
     and exists (select 1 from statuses s where s.id = new.status_id and s.category = 'done')
     and not exists (select 1 from statuses s where s.id = old.status_id and s.category = 'done')
     and exists (select 1 from statuses s where s.workspace_id = old.workspace_id and s.category = 'review') then
    raise exception 'A bug is closed by its reviewer. Send it to review.';
  end if;
  if old.assignee_id is null or old.assignee_id = auth.uid() or old.turn_owner = auth.uid()::text or old.reviewer_id = auth.uid() then return new; end if;
  raise exception 'Only the task''s developer, its reviewer or an admin can change its status.';
end $$;

-- BUG-06: another admin can't remove the owner or change their role
create or replace function public.owner_stays() returns trigger
language plpgsql set search_path to 'public' as $$
begin
  if current_user in ('authenticated', 'anon') and old.user_id is distinct from auth.uid()
     and exists (select 1 from workspaces w where w.id = old.workspace_id and w.owner_id = old.user_id)
     and (tg_op = 'DELETE' or new.role is distinct from old.role) then
    raise exception 'The owner can’t be removed or changed by another admin.';
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end $$;
create trigger members_owner_stays before delete or update on public.workspace_members for each row execute function public.owner_stays();

-- BUG-07: a login keeps its creator and its company, whoever edits it
create or replace function public.vault_items_keep() returns trigger
language plpgsql set search_path to 'public' as $$
begin
  if current_user in ('authenticated', 'anon') then new.created_by := old.created_by; new.workspace_id := old.workspace_id; new.created_at := old.created_at; end if;
  return new;
end $$;
create trigger vault_items_keep before update on public.vault_items for each row execute function public.vault_items_keep();

-- BUG-08, BUG-09: what was approved stays as approved, and a decision isn't quietly undone
create or replace function public.approvals_guard() returns trigger
language plpgsql security definer set search_path to 'public' as $$
begin
  if new.requested_by is distinct from old.requested_by or new.workspace_id <> old.workspace_id then raise exception 'You can’t move a request to someone else'; end if;
  if (new.state is distinct from old.state or old.state <> 'pending')
     and (new.kind, new.title, new.details, new.amount, new.currency, new.stock_item_id, new.qty, new.approver_id)
         is distinct from (old.kind, old.title, old.details, old.amount, old.currency, old.stock_item_id, old.qty, old.approver_id) and auth.uid() is not null then
    raise exception 'A decided request can’t be changed';
  end if;
  if new.state is distinct from old.state then
    if new.state in ('approved', 'rejected') then
      if not (old.approver_id = auth.uid() or ws_admin(old.workspace_id)) then raise exception 'Only the approver or an admin decides'; end if;
      if old.state <> 'pending' then raise exception 'This request was already decided'; end if;
      if old.requested_by = auth.uid() and not ws_admin(old.workspace_id) then raise exception 'You can’t approve your own request'; end if;
      new.decided_at := now();
    elsif new.state = 'canceled' then
      if old.state <> 'pending' or not (old.requested_by = auth.uid() or ws_admin(old.workspace_id)) then raise exception 'Only a waiting request can be canceled by who asked'; end if;
    elsif new.state = 'received' then
      if old.state <> 'approved' or old.kind <> 'purchase' then raise exception 'Only an approved purchase can be received'; end if;
      new.decided_at := old.decided_at; new.decision_note := old.decision_note;
    else
      raise exception 'A decided request can’t be reopened. Send a new one.';
    end if;
  elsif old.state <> 'pending' and auth.uid() is not null then
    new.decided_at := old.decided_at; new.decision_note := old.decision_note;
  end if;
  return new;
end $$;

-- BUG-10: a purchase goes into stock once
create or replace function public.stock_once() returns trigger
language plpgsql security definer set search_path to 'public' as $$
begin
  if new.approval_id is not null and exists (select 1 from stock_moves where approval_id = new.approval_id) then raise exception 'This purchase is already in stock'; end if;
  return new;
end $$;
create trigger stock_once before insert on public.stock_moves for each row execute function public.stock_once();
create unique index if not exists stock_moves_one_per_approval on public.stock_moves (approval_id) where approval_id is not null;

-- BUG-11: access given until a date ends by itself after that day (with a few hours' room for time zones)
create or replace function public.vault_can_open(item uuid) returns boolean
language sql stable security definer set search_path to 'public' as $$
  select exists (select 1 from vault_grants where item_id = item and user_id = auth.uid() and (until is null or until >= (now() - interval '12 hours')::date))
      or exists (select 1 from vault_items where id = item and created_by = auth.uid());
$$;
alter policy "see who has access" on public.vault_grants using (in_ws(workspace_id) and (user_id = auth.uid() or vault_can_open(item_id)));

-- BUG-12: only the client's own link writes as the client
alter policy "send messages" on public.messages with check (author_id = auth.uid() and kind = 'text' and client_contact_id is null and can_see_channel(channel_id));
create or replace function public.messages_keep() returns trigger
language plpgsql set search_path to 'public' as $$
begin
  new.channel_id := old.channel_id; new.workspace_id := old.workspace_id; new.parent_id := old.parent_id; new.author_id := old.author_id; new.created_at := old.created_at; new.kind := old.kind;
  if current_user in ('authenticated', 'anon') then new.client_contact_id := old.client_contact_id; end if;
  return new;
end $$;

-- BUG-14 (tell the person whose task was taken) and BUG-15 (a task is created in your own name)
do $$
declare d text; a text; b text;
begin
  d := pg_get_functiondef('public.tasks_before()'::regprocedure);
  a := 'new.created_by := coalesce(new.created_by, auth.uid());';
  if position(a in d) = 0 then raise exception 'tasks_before changed: check BUG-15 by hand'; end if;
  d := replace(d, a, 'new.created_by := coalesce(auth.uid(), new.created_by);');
  a := E'  else\n    select * into ty from task_types where id = new.type_id;\n  end if;';
  if position(a in d) = 0 then raise exception 'tasks_before changed: check BUG-15 by hand'; end if;
  d := replace(d, a, E'  else\n    if auth.uid() is not null then new.created_by := old.created_by; end if;\n    select * into ty from task_types where id = new.type_id;\n  end if;');
  execute d;
  d := pg_get_functiondef('public.tasks_after()'::regprocedure);
  a := E'  if tg_op = ''UPDATE'' and new.status_id is distinct from old.status_id then';
  if position(a in d) = 0 then raise exception 'tasks_after changed: check BUG-14 by hand'; end if;
  d := replace(d, a, E'  if tg_op = ''UPDATE'' and new.assignee_id is distinct from old.assignee_id and old.assignee_id is not null then\n    update notifications set read_at = now() where user_id = old.assignee_id and task_id = new.id and reason = ''turn'' and read_at is null and new.turn_owner is distinct from old.assignee_id::text;\n    perform notify(old.assignee_id, new.workspace_id, ''reassigned'', ''fyi'', new.id, null);\n  end if;\n' || a);
  execute d;
end $$;

-- BUG-16: no blank titles, no leave that ends before it starts
alter table public.tasks add constraint tasks_title_not_blank check (btrim(title) <> '');
alter table public.leaves add constraint leaves_dates_in_order check (end_date >= start_date);

-- Tidying: trigger-only functions aren't callable from outside; a fixed search path; sign-in checked once per query, not once per row
revoke execute on function public.approvals_guard(), public.client_reply_alert(), public.stock_apply(), public.project_money_keep(), public.owner_stays(), public.vault_items_keep(), public.stock_once() from public, anon, authenticated;
alter function public.contract_path_project(text) set search_path to 'public';
do $$
declare p record; u text; c text; s text;
begin
  for p in select * from pg_policies where schemaname = 'public' and (coalesce(qual, '') || coalesce(with_check, '')) ~ 'auth\.uid\(\)' loop
    u := p.qual; c := p.with_check;
    if (coalesce(u, '') || coalesce(c, '')) ~* 'select auth\.uid\(\)' then continue; end if;
    s := format('alter policy %I on public.%I', p.policyname, p.tablename);
    if u is not null then s := s || ' using (' || replace(u, 'auth.uid()', '(select auth.uid())') || ')'; end if;
    if c is not null then s := s || ' with check (' || replace(c, 'auth.uid()', '(select auth.uid())') || ')'; end if;
    execute s;
  end loop;
end $$;
