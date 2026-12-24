-- A company gets the task types of each job it has (Test run for QA, Proposal, Demo and Site survey for pre-sales, BRD for product...),
-- when someone holds that job or an admin turns the department on. Existing types are never changed.
create or replace function public.ensure_job_types(ws uuid) returns integer
language plpgsql security definer set search_path to 'public' as $$
declare cfg jsonb; ks text[]; need text[]; st uuid; pos int; n int := 0; r record;
begin
  select departments into cfg from workspaces where id = ws; if not found then return 0; end if;
  perform pg_advisory_xact_lock(hashtext('types:' || ws::text));
  select array_agg(distinct coalesce((select x->>'base' from jsonb_array_elements(coalesce(cfg->'custom', '[]'::jsonb)) x where x->>'k' = d.k), d.k)) into ks from (
    select department k from workspace_members where workspace_id = ws and department is not null
    union select unnest(extra_departments) from workspace_members where workspace_id = ws
    union select jsonb_array_elements_text(case when jsonb_typeof(cfg->'on') = 'array' then cfg->'on' else '[]'::jsonb end)) d;
  if ks is null then return 0; end if;
  select array_agg(distinct t) into need from (
    select unnest(case
      when k in ('backend', 'frontend', 'mobile') then array['feature', 'bug', 'improvement', 'chore', 'task']
      when k = 'qa' then array['testrun', 'testcase', 'bug', 'task']
      when k in ('design', 'data') then array['task', 'feature', 'improvement']
      when k in ('devops', 'embedded') then array['chore', 'bug', 'task', 'improvement']
      when k = 'hardware' then array['task', 'bug', 'issue', 'chore']
      when k in ('hwlead', 'field') then array['task', 'issue', 'survey', 'followup']
      when k = 'support' then array['bug', 'issue', 'followup', 'task']
      when k = 'product' then array['feature', 'brd', 'improvement', 'bug', 'task']
      when k = 'pm' then array['task', 'followup', 'brd', 'issue']
      when k = 'sales' then array['followup', 'task', 'demo']
      when k = 'presales' then array['proposal', 'demo', 'survey', 'followup']
      else array['task', 'followup', 'issue'] end) t from unnest(ks) k) x;
  select id into st from statuses where workspace_id = ws and key = 'todo' limit 1;
  st := coalesce(st, (select id from statuses where workspace_id = ws and is_default limit 1), (select id from statuses where workspace_id = ws order by position limit 1));
  select coalesce(max(position), 0) into pos from task_types where workspace_id = ws;
  for r in select * from (values
      (1, 'feature', 'Feature', '#1F55B8', 'spark', '["Why","Scope","Ref / Source"]', false),
      (2, 'bug', 'Bug', '#B42318', 'bug', '["Steps to reproduce","Expected","Actual","Environment"]', true),
      (3, 'improvement', 'Improvement', '#0E6A6E', 'arrow', '["Why","Change"]', false),
      (4, 'chore', 'Chore', '#5F686E', 'dot', '[]', false),
      (5, 'testcase', 'Test cases', '#6A3FB5', 'square', '["Feature / screen","Test cases","Ref / Source"]', false),
      (6, 'testrun', 'Test run', '#8A5300', 'square', '["Build / environment","What was tested","Bugs found"]', false),
      (7, 'brd', 'BRD', '#2F6A2F', 'square', '["Goal","Requirements","Acceptance criteria","Ref / Source"]', false),
      (8, 'demo', 'Demo', '#0E6A6E', 'spark', '["What to show","Who attends","Where and when"]', false),
      (9, 'survey', 'Site survey', '#8A5300', 'dot', '["Site and access","Power and network","What we recommend","Photos"]', false),
      (10, 'proposal', 'Technical proposal', '#2A44B0', 'arrow', '["What the client needs","Our solution","Items and quantities","Timeline"]', false),
      (11, 'task', 'Task', '#1F55B8', 'dot', '["Details"]', false),
      (12, 'followup', 'Follow-up', '#0E6A6E', 'arrow', '["Who and what"]', false),
      (13, 'issue', 'Problem', '#B42318', 'bug', '["What happened","Where"]', false)
    ) v(o, k, nm, col, ic, tpl, bug) where v.k = any(need) order by o loop
    -- the same job under a name the company chose itself counts as there
    if exists (select 1 from task_types where workspace_id = ws and (key = r.k or lower(name) = lower(r.nm) or (r.bug and is_bug))) then continue; end if;
    pos := pos + 1; n := n + 1;
    insert into task_types (workspace_id, key, name, color, icon, template, default_status, auto_route, is_bug, position) values (ws, r.k, r.nm, r.col, r.ic, r.tpl::jsonb, st, r.bug, r.bug, pos);
  end loop;
  return n;
end $$;
revoke all on function public.ensure_job_types(uuid) from public, anon, authenticated;
create or replace function public.job_types_follow() returns trigger
language plpgsql security definer set search_path to 'public' as $$
begin
  perform ensure_job_types(case when tg_table_name = 'workspaces' then (to_jsonb(new)->>'id')::uuid else (to_jsonb(new)->>'workspace_id')::uuid end);
  return null;
end $$;
revoke all on function public.job_types_follow() from public, anon, authenticated;
create trigger members_job_types after insert or update of department, extra_departments on public.workspace_members for each row execute function public.job_types_follow();
create trigger workspaces_job_types after update of departments on public.workspaces for each row when (new.departments is distinct from old.departments) execute function public.job_types_follow();
select ensure_job_types(id) from workspaces;

-- Time off is asked for with its first and last day
alter table public.approvals add column if not exists start_date date, add column if not exists end_date date;
alter table public.approvals add constraint approvals_dates_in_order check (start_date is null or end_date is null or end_date >= start_date);
do $$
declare d text; a text := '(new.kind, new.title, new.details, new.amount, new.currency, new.stock_item_id, new.qty, new.approver_id)'; b text := '(old.kind, old.title, old.details, old.amount, old.currency, old.stock_item_id, old.qty, old.approver_id)';
begin
  d := pg_get_functiondef('public.approvals_guard()'::regprocedure);
  if position(a in d) = 0 or position(b in d) = 0 then raise exception 'Apply 20261224_qa_fixes.sql first'; end if;
  execute replace(replace(d, a, replace(a, 'new.approver_id)', 'new.approver_id, new.start_date, new.end_date)')), b, replace(b, 'old.approver_id)', 'old.approver_id, old.start_date, old.end_date)'));
end $$;
