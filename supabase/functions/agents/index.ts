// @ts-nocheck
// Ovrto — "agents" Edge Function (Supabase → Edge Functions → name it: agents)
// Each department's agent drafts one thing (a message, a task, a checklist) from facts the person can already see,
// and the CEO's weekly brief (op: brief). The app shows the draft; nothing is saved until the person presses the app's own button.
// Uses the workspace's Gemini key from the private app_secrets table (only this function, with the service role, reads it).
import { EXPERTS } from './experts.js';
import { AGENT_SKILLS, agentPrompt, whoIs } from './skills.js';
export { EXPERTS, AGENT_SKILLS, agentPrompt };
const URL_ = globalThis.Deno?.env.get('SUPABASE_URL');
const KEY_ = globalThis.Deno?.env.get('SUPABASE_SERVICE_ROLE_KEY');
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type', 'Access-Control-Allow-Methods': 'POST, OPTIONS' };
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: Object.assign({ 'Content-Type': 'application/json' }, CORS) });

export async function handle(req, env = { url: URL_, key: KEY_ }, f = fetch) {
  const rest = async (path, init = {}) => {
    const r = await f(`${env.url}/rest/v1/${path}`, Object.assign({}, init, { headers: Object.assign({ apikey: env.key, Authorization: `Bearer ${env.key}`, 'Content-Type': 'application/json' }, init.headers || {}) }));
    if (!r.ok) throw new Error(`${path}: ${r.status}`);
    return r.json();
  };
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  try {
    let payload = {}; try { payload = JSON.parse(await req.text() || '{}'); } catch (_) { /* not JSON */ }
    const ws = String(payload.ws || '');
    if (!/^[0-9a-f-]{36}$/i.test(ws)) return json({ error: 'Unknown workspace.' }, 400);
    const cfg = Object.fromEntries((await rest(`app_secrets?select=name,value&name=in.(%22gemini_key:${ws}%22,%22gemini_model:${ws}%22)`)).map(x => [x.name, x.value]));
    if (payload.op === 'brief') return await brief(req, payload, env, f, rest, cfg);
    return await agent(req, payload, env, f, rest, cfg);
  } catch (e) {
    return json({ error: 'Something went wrong. Try again.' }, 500);
  }
}
async function memberOf(req, ws, env, f, rest) {
  const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  const ur = await f(`${env.url}/auth/v1/user`, { headers: { apikey: env.key, Authorization: `Bearer ${token}` } });
  if (!ur.ok) return { error: json({ error: 'Sign in again, then retry.' }, 401) };
  const user = await ur.json();
  if (!/^[0-9a-f-]{36}$/i.test(ws)) return { error: json({ error: 'Unknown workspace.' }, 400) };
  const mem = await rest(`workspace_members?select=user_id&workspace_id=eq.${ws}&user_id=eq.${user.id}`);
  if (!mem.length) return { error: json({ error: 'You are not in this workspace.' }, 403) };
  return { user };
}
const AI_DEFAULT = 'gemini-3.5-flash';
const AI_FALLBACKS = ['gemini-3.5-flash', 'gemini-3.5-flash-lite'];
async function gemini(f, key, model, parts, ms = 25000) {
  let fast = true; // little thinking = answers in seconds, not half a minute
  const one = async m => {
    const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctl ? setTimeout(() => ctl.abort(), ms) : null;
    try {
      return await f(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(m)}:generateContent`, { method: 'POST', signal: ctl?.signal,
        headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' },
        body: JSON.stringify({ contents: [{ role: 'user', parts }], generationConfig: Object.assign({ responseMimeType: 'application/json', temperature: 0.2 }, fast ? { thinkingConfig: { thinkingLevel: 'low' } } : {}) }) });
    } catch (e) {
      if (e?.name === 'AbortError') return { ok: false, status: 504, text: async () => '', json: async () => ({}) };
      throw e;
    } finally { if (timer) clearTimeout(timer); }
  };
  const tried = []; let next = model || AI_DEFAULT; let last = null, body = '';
  while (next && tried.length < 3) {
    tried.push(next);
    last = await one(next);
    if (last.ok) return last;
    body = last.status === 504 ? '' : await last.text().catch(() => '');
    if (fast && last.status === 400 && /thinking/i.test(body)) { fast = false; tried.pop(); continue; } // this model doesn't take the setting: ask again without it
    if (![404, 500, 503, 504].includes(last.status)) break;
    const hint = (body.match(/use models\/([\w.-]+)/) || [])[1];
    next = [hint, ...AI_FALLBACKS].find(x => x && !tried.includes(x));
  }
  return { ok: false, status: last?.status || 500, text: async () => body, json: async () => ({}) };
}
async function agent(req, payload, env, f, rest, cfg) {
  const ws = String(payload.ws || '');
  const who = await memberOf(req, ws, env, f, rest); if (who.error) return who.error;
  const skill = String(payload.skill || '');
  if (!AGENT_SKILLS[skill]) return json({ error: 'Unknown agent job.' }, 400);
  const key = cfg['gemini_key:' + ws]; const model = cfg['gemini_model:' + ws] || AI_DEFAULT;
  if (!key) return json({ error: 'AI is off for this workspace. An admin can turn it on in Settings → AI.' });
  const facts = payload.facts && typeof payload.facts === 'object' ? payload.facts : {};
  if (facts.money) {
    const can = await f(`${env.url}/rest/v1/rpc/can_see_some_money`, { method: 'POST', headers: { apikey: env.key, Authorization: req.headers.get('Authorization') || '', 'Content-Type': 'application/json' }, body: JSON.stringify({ ws }) }).then(r => r.ok ? r.json() : false).catch(() => false);
    if (can !== true) delete facts.money;
  }
  const sections = Array.isArray(payload.sections) ? payload.sections.map(x => String(x).slice(0, 60)).slice(0, 10) : [];
  const me = await whoIs(rest, ws, who.user.id, String(payload.dept || ''));
  const r = await gemini(f, key, model, [{ text: agentPrompt(skill, facts, payload.text, sections, me.who, me.ws, payload.lang === 'ar' ? 'ar' : 'en') }], 30000);
  if (!r.ok) return json({ error: r.status === 504 ? 'The AI took too long. Try again.' : r.status === 429 ? 'The AI is busy (free limit reached). Try again in a minute.' : 'AI didn’t answer. Try again.' });
  const out = await r.json();
  const text = (out?.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('');
  let d; try { d = JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, '')); } catch (_) { return json({ error: 'AI answered in an unexpected way. Try again.' }); }
  const kind = AGENT_SKILLS[skill][0]; const s = (v, n) => String(v ?? '').slice(0, n);
  if (kind === 'text') return json({ draft: { kind, text: s(d.text, 6000) } });
  if (kind === 'items') return json({ draft: { kind, items: (Array.isArray(d.items) ? d.items : []).map(x => s(x, 200)).filter(Boolean).slice(0, 25) } });
  if (kind === 'recs') {
    // one-tap actions only from a closed list; the app checks each again against the task and the person's rights before showing it
    const act = a => { if (!a || typeof a !== 'object') return undefined; const key = s(a.key, 20); if (!key) return undefined;
      if (a.do === 'next' && a.move) return { do: 'next', key, move: s(a.move, 40) };
      if (a.do === 'split' && Array.isArray(a.items)) { const items = a.items.map(x => s(x, 140).trim()).filter(Boolean).slice(0, 8); return items.length ? { do: 'split', key, items } : undefined; }
      if (a.do === 'ask' && a.to && a.text) return { do: 'ask', key, to: s(a.to, 80), text: s(a.text, 600) };
      if (a.do === 'due' && /^\d{4}-\d{2}-\d{2}$/.test(String(a.date || ''))) return { do: 'due', key, date: String(a.date) };
      return undefined; };
    return json({ draft: { kind, recs: (Array.isArray(d.recs) ? d.recs : []).map(x => ({ text: s(x?.text, 400), key: s(x?.key, 20), action: act(x?.action) })).filter(x => x.text).slice(0, 5) } });
  }
  if (kind === 'messages') return json({ draft: { kind, messages: (Array.isArray(d.messages) ? d.messages : []).map(m => ({ to: s(m?.to, 120), text: s(m?.text, 1500) })).filter(m => m.text).slice(0, 20) } });
  const secs = {}; for (const [k, v] of Object.entries(d.sections && typeof d.sections === 'object' ? d.sections : {})) secs[s(k, 60)] = s(v, 4000);
  return json({ draft: { kind, title: s(d.title, 200), sections: secs } });
}
export function briefPrompt(facts) {
  return `You are a chief of staff with 10+ years of experience writing a short weekly brief for the CEO of the company, from the facts below (JSON).
Write in clear, plain English for a busy reader. No greetings, no headings, no emojis, no hype.
Answer with JSON only: {"summary":"3 to 5 sentences: what was delivered, how the money stands, and the biggest risk","decisions":["things that need the CEO or a manager to decide or unblock, max 3, each one short sentence"],"good":["max 2 short wins worth mentioning"]}
Rules:
- Use only the facts given. Never invent numbers, names, clients, dates or reasons. If a fact is missing, leave it out.
- Money amounts: keep them exactly as given, with their currency.
- Mention people only by the names given, and never anyone's salary.
- If there is nothing for decisions or good, use an empty list.
Facts:
${JSON.stringify(facts).slice(0, 12000)}`;
}
async function brief(req, payload, env, f, rest, cfg) {
  const ws = String(payload.ws || '');
  const who = await memberOf(req, ws, env, f, rest); if (who.error) return who.error;
  const key = cfg['gemini_key:' + ws]; const model = cfg['gemini_model:' + ws] || AI_DEFAULT;
  if (!key) return json({ error: 'AI is off for this workspace. An admin can turn it on in Settings → AI.' });
  const facts = payload.facts && typeof payload.facts === 'object' ? payload.facts : null;
  if (!facts) return json({ error: 'Nothing to summarise yet.' });
  if (facts.money) {
    const can = await f(`${env.url}/rest/v1/rpc/can_see_money`, { method: 'POST', headers: { apikey: env.key, Authorization: req.headers.get('Authorization') || '', 'Content-Type': 'application/json' }, body: JSON.stringify({ ws }) }).then(r => r.ok ? r.json() : false).catch(() => false);
    if (can !== true) delete facts.money;
  }
  const r = await gemini(f, key, model, [{ text: briefPrompt(facts) }], 25000);
  if (!r.ok) return json({ error: r.status === 504 ? 'The AI took too long. Try again.' : r.status === 429 ? 'The AI is busy (free limit reached). Try again in a minute.' : 'AI didn’t answer. Try again.' });
  const out = await r.json();
  const text = (out?.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('');
  let d; try { d = JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, '')); } catch (_) { return json({ error: 'AI answered in an unexpected way. Try again.' }); }
  const list = (a, n) => (Array.isArray(a) ? a : []).map(x => String(x || '').slice(0, 300)).filter(Boolean).slice(0, n);
  return json({ brief: { summary: String(d.summary || '').slice(0, 1500), decisions: list(d.decisions, 3), good: list(d.good, 2) } });
}

if (typeof Deno !== 'undefined' && Deno.serve) Deno.serve(req => handle(req));

