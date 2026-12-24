// @ts-nocheck
// Ovrto — "mcp" Edge Function: lets Claude (or any MCP client) work in Ovrto as the signed-in person.
// Sign-in is Supabase Auth's OAuth 2.1 server; the person approves on Ovrto's consent page (consent.html).
// Every read and write goes through PostgREST with the person's own token, so Row Level Security decides what
// they can see and change — money, salaries and passwords stay as private as in the app.
import { TOOLS, callTool } from './tools.js';
const URL_ = globalThis.Deno?.env.get('SUPABASE_URL');
const ANON_ = globalThis.Deno?.env.get('SUPABASE_ANON_KEY');
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, content-type, mcp-protocol-version, mcp-session-id', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Expose-Headers': 'WWW-Authenticate' };
const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

export async function handle(req, env = { url: URL_, anon: ANON_ }, f = fetch) {
  const u = new URL(req.url);
  const base = `${env.url}/functions/v1/mcp`;
  const meta = `${base}/.well-known/oauth-protected-resource`;
  const J = (o, status = 200, extra = {}) => new Response(o === null ? null : JSON.stringify(o), { status, headers: Object.assign({ 'Content-Type': 'application/json' }, CORS, extra) });
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (u.pathname.endsWith('/.well-known/oauth-protected-resource')) {
    return J({ resource: base, authorization_servers: [`${env.url}/auth/v1`], bearer_methods_supported: ['header'], resource_name: 'Ovrto' });
  }
  const challenge = { 'WWW-Authenticate': `Bearer resource_metadata="${meta}"` };
  const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
  if (!token) return J({ error: 'unauthorized', error_description: 'Sign in to Ovrto first.' }, 401, challenge);
  const ur = await f(`${env.url}/auth/v1/user`, { headers: { apikey: env.anon, Authorization: `Bearer ${token}` } });
  if (!ur.ok) return J({ error: 'invalid_token', error_description: 'Your Ovrto sign-in expired. Connect again.' }, 401, Object.assign({}, challenge, { 'WWW-Authenticate': challenge['WWW-Authenticate'] + ', error="invalid_token"' }));
  const user = await ur.json();
  if (req.method === 'GET') return J({ error: 'Use POST.' }, 405, { Allow: 'POST' });
  let msg; try { msg = JSON.parse(await req.text()); } catch (_) { return J({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400); }
  const db = makeDb(env, token, user, f);
  const one = async m => {
    if (!m || m.jsonrpc !== '2.0' || typeof m.method !== 'string') return { jsonrpc: '2.0', id: m?.id ?? null, error: { code: -32600, message: 'Invalid request' } };
    const isNote = m.id === undefined || m.id === null;
    try {
      let result;
      if (m.method === 'initialize') {
        const asked = m.params?.protocolVersion; result = { protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0], capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'Ovrto', title: 'Ovrto', version: '1.0.0' },
          instructions: 'Ovrto is the person\'s work app. Use these tools to read their tasks and to put their work into Ovrto: create tasks, update status, due dates and assignees, and add comments. Tasks are named by key like ACME-12. Everything runs as this person and they only see what their role allows. Confirm with the person before changing many tasks at once.' };
      } else if (m.method === 'ping') result = {};
      else if (m.method === 'tools/list') result = { tools: TOOLS };
      else if (m.method === 'tools/call') {
        const out = await callTool(db, String(m.params?.name || ''), m.params?.arguments || {});
        result = { content: [{ type: 'text', text: typeof out === 'string' ? out : JSON.stringify(out, null, 1) }], structuredContent: typeof out === 'object' ? out : undefined };
      } else if (isNote) return null; // notifications/initialized and friends
      else return { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `Unknown method ${m.method}` } };
      return isNote ? null : { jsonrpc: '2.0', id: m.id, result };
    } catch (e) {
      if (m.method === 'tools/call') return { jsonrpc: '2.0', id: m.id, result: { isError: true, content: [{ type: 'text', text: String(e?.message || e).slice(0, 500) }] } };
      return { jsonrpc: '2.0', id: m.id ?? null, error: { code: -32603, message: String(e?.message || e).slice(0, 300) } };
    }
  };
  if (Array.isArray(msg)) { const out = (await Promise.all(msg.map(one))).filter(Boolean); return out.length ? J(out) : new Response(null, { status: 202, headers: CORS }); }
  const out = await one(msg);
  return out ? J(out) : new Response(null, { status: 202, headers: CORS });
}
// PostgREST as the person (their token), so RLS applies to every call
export function makeDb(env, token, user, f) {
  const call = async (path, init = {}) => {
    const r = await f(`${env.url}/rest/v1/${path}`, Object.assign({}, init, { headers: Object.assign({ apikey: env.anon, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, init.headers || {}) }));
    const text = await r.text(); let body = null; try { body = text ? JSON.parse(text) : null; } catch (_) { body = text; }
    if (!r.ok) throw new Error(body?.message || `Ovrto said no (${r.status}).`);
    return body;
  };
  return { user, get: p => call(p), post: (p, row) => call(p, { method: 'POST', headers: { Prefer: 'return=representation' }, body: JSON.stringify(row) }),
    patch: (p, row) => call(p, { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: JSON.stringify(row) }) };
}
if (typeof Deno !== 'undefined' && Deno.serve) Deno.serve(req => handle(req));
