// @ts-nocheck
// The tools Claude can use in Ovrto. Each runs as the signed-in person through `db` (their own token, RLS applies).
const PRI = { urgent: 1, high: 2, medium: 3, low: 4, none: 0 };
const PRI_NAME = ['none', 'urgent', 'high', 'medium', 'low'];
const ws_ = { type: 'string', description: 'Which workspace (company), by name or task prefix. Leave out to use the person\'s current one.' };
const key_ = { type: 'string', description: 'The task key, like ACME-12.' };
const who_ = { type: 'string', description: 'A teammate\'s email or name, or "me".' };
export const TOOLS = [
  { name: 'whoami', title: 'Who am I in Ovrto', description: 'The signed-in person and the Ovrto workspaces they belong to.', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
  { name: 'list_my_tasks', title: 'My tasks', description: 'The person\'s open tasks: whose turn it is (default), or everything assigned to them.', annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: { workspace: ws_, which: { type: 'string', enum: ['my_turn', 'assigned', 'both'], description: 'my_turn = waiting on them now; assigned = theirs as developer/owner; both (default).' }, limit: { type: 'integer', minimum: 1, maximum: 100 } } } },
  { name: 'search_tasks', title: 'Find tasks', description: 'Search open (or all) tasks the person can see by words in the title, optionally by project, person or status.', annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: { query: { type: 'string' }, workspace: ws_, project: { type: 'string' }, assignee: who_, status: { type: 'string' }, include_closed: { type: 'boolean' }, limit: { type: 'integer', minimum: 1, maximum: 100 } } } },
  { name: 'get_task', title: 'Open a task', description: 'One task with its description, checklist and latest comments.', annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: { key: key_ }, required: ['key'] } },
  { name: 'create_task', title: 'Add a task to Ovrto', description: 'Create a task in Ovrto (the person\'s work goes in here). If no one is named, it is assigned to the person. Returns the new key.',
    inputSchema: { type: 'object', required: ['title'], properties: { title: { type: 'string', maxLength: 200 }, description: { type: 'string', maxLength: 8000 }, workspace: ws_, type: { type: 'string', description: 'Task type name or key, e.g. Task, Bug, Feature, BRD, Follow-up.' }, project: { type: 'string', description: 'Project name.' }, assignee: who_, due_date: { type: 'string', description: 'YYYY-MM-DD' }, priority: { type: 'string', enum: ['urgent', 'high', 'medium', 'low', 'none'] }, checklist: { type: 'array', items: { type: 'string' }, maxItems: 30 } } } },
  { name: 'update_task', title: 'Update a task', description: 'Change a task\'s status (e.g. In Progress, In Review, Done), title, due date, assignee or priority, and/or add a note as a comment.',
    inputSchema: { type: 'object', required: ['key'], properties: { key: key_, status: { type: 'string' }, title: { type: 'string', maxLength: 200 }, due_date: { type: ['string', 'null'], description: 'YYYY-MM-DD, or null to clear' }, assignee: who_, priority: { type: 'string', enum: ['urgent', 'high', 'medium', 'low', 'none'] }, note: { type: 'string', maxLength: 4000 } } } },
  { name: 'add_comment', title: 'Comment on a task', description: 'Add a comment to a task.', inputSchema: { type: 'object', required: ['key', 'text'], properties: { key: key_, text: { type: 'string', maxLength: 4000 } } } },
  { name: 'list_projects', title: 'Projects', description: 'The projects in the workspace.', annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: { workspace: ws_ } } },
  { name: 'list_people', title: 'Team', description: 'The people in the workspace, with their department, for assigning work.', annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: { workspace: ws_ } } },
];
const enc = encodeURIComponent;
const norm = s => String(s || '').trim().toLowerCase();
async function workspaces(db) {
  const mem = await db.get(`workspace_members?select=workspace_id,role,department&user_id=eq.${db.user.id}`);
  if (!mem.length) throw new Error('You are not in any Ovrto workspace yet.');
  const ws = await db.get(`workspaces?select=id,name,prefix,default_reviewer&id=in.(${mem.map(m => m.workspace_id).join(',')})`);
  const pref = (await db.get(`prefs?select=last_workspace&user_id=eq.${db.user.id}`).catch(() => []))[0]?.last_workspace;
  return { list: ws.map(w => Object.assign({}, w, { role: mem.find(m => m.workspace_id === w.id)?.role })), current: pref };
}
async function pickWs(db, name) {
  const { list, current } = await workspaces(db);
  if (name) { const n = norm(name); const w = list.find(x => norm(x.name) === n || norm(x.prefix) === n) || list.find(x => norm(x.name).includes(n)); if (!w) throw new Error(`No workspace called "${name}". You are in: ${list.map(x => x.name).join(', ')}.`); return w; }
  return list.find(x => x.id === current) || list[0];
}
async function ctx(db, ws) {
  const [statuses, types, projects, members] = await Promise.all([
    db.get(`statuses?select=id,key,name,category,is_default,position&workspace_id=eq.${ws.id}&order=position`),
    db.get(`task_types?select=id,key,name,is_bug,default_status&workspace_id=eq.${ws.id}&order=position`),
    db.get(`projects?select=id,name&workspace_id=eq.${ws.id}&order=name`),
    db.get(`workspace_members?select=user_id,role,department&workspace_id=eq.${ws.id}`)]);
  const profiles = members.length ? await db.get(`profiles?select=id,full_name,email&id=in.(${members.map(m => m.user_id).join(',')})`) : [];
  const name = id => profiles.find(p => p.id === id)?.full_name || profiles.find(p => p.id === id)?.email || null;
  return { ws, statuses, types, projects, members, profiles, name };
}
const closed = (c, t) => ['done', 'canceled', 'cancelled'].includes(c.statuses.find(s => s.id === t.status_id)?.category);
const keyOf = (c, t) => `${c.ws.prefix}-${t.number}`;
const brief = (c, t, me) => ({ key: keyOf(c, t), title: t.title, status: c.statuses.find(s => s.id === t.status_id)?.name || null, type: c.types.find(x => x.id === t.type_id)?.name || null,
  project: c.projects.find(p => p.id === t.project_id)?.name || null, assignee: c.name(t.assignee_id), whose_turn: t.turn_owner === me ? 'you' : t.turn_owner === 'admins' ? 'admins' : t.turn_owner === 'client' ? 'client' : c.name(t.turn_owner),
  due: t.due_date || null, priority: PRI_NAME[t.priority || 0] });
function person(c, who, me) {
  if (!who) return null; const n = norm(who); if (n === 'me') return me;
  const p = c.profiles.find(x => norm(x.email) === n) || c.profiles.find(x => norm(x.full_name) === n) || c.profiles.filter(x => norm(x.full_name).split(/\s+/)[0] === n.split(/\s+/)[0]);
  if (Array.isArray(p)) { if (p.length === 1) return p[0].id; throw new Error(p.length ? `More than one "${who}": ${p.map(x => x.full_name).join(', ')}. Use the full name or email.` : `No one called "${who}" in ${c.ws.name}. People: ${c.profiles.map(x => x.full_name).filter(Boolean).join(', ')}.`); }
  return p.id;
}
async function byKey(db, key) {
  const m = String(key || '').trim().match(/^([A-Za-z0-9]+)-(\d+)$/); if (!m) throw new Error('A task key looks like ACME-12.');
  const { list } = await workspaces(db); const ws = list.find(w => norm(w.prefix) === norm(m[1])); if (!ws) throw new Error(`No workspace with the prefix ${m[1]}.`);
  const c = await ctx(db, ws);
  const [t] = await db.get(`tasks?select=*&workspace_id=eq.${ws.id}&number=eq.${m[2]}`);
  if (!t) throw new Error(`${key} not found (or you can't see it).`);
  return { c, t };
}
const status = (c, s) => { if (!s) return null; const n = norm(s); const st = c.statuses.find(x => norm(x.name) === n || norm(x.key) === n) || c.statuses.find(x => norm(x.category) === n) || c.statuses.find(x => norm(x.name).includes(n));
  if (!st) throw new Error(`No status "${s}". Statuses: ${c.statuses.map(x => x.name).join(', ')}.`); return st; };
const day = d => { if (d == null) return null; if (!/^\d{4}-\d{2}-\d{2}$/.test(String(d))) throw new Error('Dates look like 2026-12-31.'); return d; };
export async function callTool(db, name, a) {
  const me = db.user.id;
  if (name === 'whoami') { const { list, current } = await workspaces(db); const [p] = await db.get(`profiles?select=full_name,email&id=eq.${me}`); return { name: p?.full_name || null, email: p?.email || db.user.email, workspaces: list.map(w => ({ name: w.name, prefix: w.prefix, role: w.role, current: w.id === current })) }; }
  if (name === 'list_projects') { const c = await ctx(db, await pickWs(db, a.workspace)); return { workspace: c.ws.name, projects: c.projects.map(p => p.name) }; }
  if (name === 'list_people') { const c = await ctx(db, await pickWs(db, a.workspace)); return { workspace: c.ws.name, people: c.members.map(m => ({ name: c.name(m.user_id), email: c.profiles.find(p => p.id === m.user_id)?.email || null, department: m.department || null, role: m.role })) }; }
  if (name === 'list_my_tasks') {
    const c = await ctx(db, await pickWs(db, a.workspace)); const which = a.which || 'both'; const lim = Math.min(Number(a.limit) || 40, 100);
    const f = which === 'my_turn' ? `turn_owner=eq.${me}` : which === 'assigned' ? `assignee_id=eq.${me}` : `or=(turn_owner.eq.${me},assignee_id.eq.${me})`;
    const ts = (await db.get(`tasks?select=*&workspace_id=eq.${c.ws.id}&${f}&order=due_date.asc.nullslast,updated_at.desc&limit=300`)).filter(t => !closed(c, t)).slice(0, lim);
    return { workspace: c.ws.name, count: ts.length, tasks: ts.map(t => brief(c, t, me)) };
  }
  if (name === 'search_tasks') {
    const c = await ctx(db, await pickWs(db, a.workspace)); const lim = Math.min(Number(a.limit) || 30, 100); const q = [];
    if (a.query) q.push(`title=ilike.${enc('*' + String(a.query).replace(/[*,()]/g, ' ') + '*')}`);
    if (a.project) { const p = c.projects.find(x => norm(x.name) === norm(a.project)) || c.projects.find(x => norm(x.name).includes(norm(a.project))); if (!p) throw new Error(`No project "${a.project}". Projects: ${c.projects.map(x => x.name).join(', ')}.`); q.push(`project_id=eq.${p.id}`); }
    if (a.assignee) q.push(`assignee_id=eq.${person(c, a.assignee, me)}`);
    if (a.status) q.push(`status_id=eq.${status(c, a.status).id}`);
    const ts = (await db.get(`tasks?select=*&workspace_id=eq.${c.ws.id}${q.length ? '&' + q.join('&') : ''}&order=updated_at.desc&limit=300`)).filter(t => a.include_closed || a.status || !closed(c, t)).slice(0, lim);
    return { workspace: c.ws.name, count: ts.length, tasks: ts.map(t => brief(c, t, me)) };
  }
  if (name === 'get_task') {
    const { c, t } = await byKey(db, a.key);
    const cm = await db.get(`comments?select=body,author_id,created_at&task_id=eq.${t.id}&order=created_at.desc&limit=10`).catch(() => []);
    return Object.assign(brief(c, t, me), { description: String(t.description || '').slice(0, 6000), checklist: (t.checklist || []).map(x => `${x.done ? '[x]' : '[ ]'} ${x.text}`), created: t.created_at, comments: cm.reverse().map(x => ({ by: c.name(x.author_id), at: x.created_at, text: String(x.body || '').slice(0, 1500) })) });
  }
  if (name === 'create_task') {
    const title = String(a.title || '').trim(); if (!title) throw new Error('A task needs a title.');
    const c = await ctx(db, await pickWs(db, a.workspace));
    const ty = a.type ? (c.types.find(x => norm(x.name) === norm(a.type) || norm(x.key) === norm(a.type)) || (() => { throw new Error(`No task type "${a.type}". Types: ${c.types.map(x => x.name).join(', ')}.`); })()) : (c.types.find(x => x.key === 'task') || c.types.find(x => !x.is_bug) || c.types[0]);
    const proj = a.project ? (c.projects.find(x => norm(x.name) === norm(a.project)) || c.projects.find(x => norm(x.name).includes(norm(a.project))) || (() => { throw new Error(`No project "${a.project}". Projects: ${c.projects.map(x => x.name).join(', ')}.`); })()) : null;
    const st = (ty && c.statuses.find(s => s.id === ty.default_status)) || c.statuses.find(s => s.is_default) || c.statuses.find(s => s.category === 'unstarted') || c.statuses[0];
    const row = { id: crypto.randomUUID(), workspace_id: c.ws.id, title: title.slice(0, 200), description: String(a.description || '').slice(0, 8000), type_id: ty?.id || null, status_id: st?.id || null, project_id: proj?.id || null,
      assignee_id: person(c, a.assignee, me) || me, reviewer_id: c.ws.default_reviewer || null, created_by: me, due_date: day(a.due_date || null), priority: PRI[a.priority || 'none'] ?? 0,
      flags: [], fields: { via: 'claude' }, checklist: (Array.isArray(a.checklist) ? a.checklist : []).slice(0, 30).map(x => ({ id: crypto.randomUUID(), text: String(x).slice(0, 300), done: false })), gate_checks: [], sendbacks: 0 };
    const [t] = await db.post('tasks', row);
    return Object.assign({ created: true }, brief(c, t || row, me));
  }
  if (name === 'update_task') {
    const { c, t } = await byKey(db, a.key); const ch = {};
    if (a.status) ch.status_id = status(c, a.status).id;
    if (a.title) ch.title = String(a.title).slice(0, 200);
    if ('due_date' in a) ch.due_date = day(a.due_date);
    if (a.assignee) ch.assignee_id = person(c, a.assignee, me);
    if (a.priority) ch.priority = PRI[a.priority] ?? 0;
    let t2 = t;
    if (Object.keys(ch).length) { ch.updated_at = new Date().toISOString(); [t2] = await db.patch(`tasks?id=eq.${t.id}`, ch); if (!t2) throw new Error(`You can't change ${a.key}.`); }
    if (a.note) await db.post('comments', { id: crypto.randomUUID(), task_id: t.id, author_id: me, body: String(a.note).slice(0, 4000), mentions: [] });
    if (!Object.keys(ch).length && !a.note) throw new Error('Nothing to change: give a status, title, due date, assignee, priority or note.');
    return Object.assign({ updated: true }, brief(c, t2, me));
  }
  if (name === 'add_comment') {
    const { c, t } = await byKey(db, a.key); const text = String(a.text || '').trim(); if (!text) throw new Error('Write the comment text.');
    await db.post('comments', { id: crypto.randomUUID(), task_id: t.id, author_id: me, body: text.slice(0, 4000), mentions: [] });
    return { commented: true, key: keyOf(c, t) };
  }
  throw new Error(`Unknown tool ${name}.`);
}
