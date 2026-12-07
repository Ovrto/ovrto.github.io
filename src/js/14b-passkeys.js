/* ═════════════ Passkeys: sign in with your fingerprint or Face ID ═════════════
   Supabase's passkey sign-in is experimental and needs a newer Supabase client than the app uses. So that newer client
   loads only when someone uses a passkey, and it keeps no session of its own: the app's own client stays in charge,
   and the two only hand each other the current tokens. The password keeps working as before. */
const PK_LIB = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.120.0/dist/umd/supabase.min.js';
let pkClientP = null;
const passkeysSupported = () => !!(window.PublicKeyCredential && navigator.credentials && window.isSecureContext);
function passkeyClient() {
  if (pkClientP) return pkClientP;
  pkClientP = (async () => {
    let lib = window.__pkLib; // tests hand in a stand-in
    if (!lib) {
      const before = window.supabase;
      await new Promise((ok, no) => {
        const s = document.createElement('script'); s.src = PK_LIB; s.async = true; s.crossOrigin = 'anonymous';
        s.onload = ok; s.onerror = () => no(new Error('Couldn’t load fingerprint sign-in. Check your connection and try again.'));
        document.head.append(s);
      });
      lib = window.supabase; window.supabase = before; // the app's own client library stays as it was
    }
    const mem = {}; // no storage of its own: it never competes with the app's session
    return lib.createClient(CFG.url, CFG.key, { auth: { experimental: { passkey: true }, persistSession: false, autoRefreshToken: false, detectSessionInUrl: false,
      storage: { getItem: k => mem[k] ?? null, setItem: (k, v) => { mem[k] = v; }, removeItem: k => { delete mem[k]; } } } });
  })();
  pkClientP.catch(() => { pkClientP = null; });
  return pkClientP;
}
function passkeyErr(e) {
  const code = e?.code || '', msg = String(e?.message || e || '');
  if (e?.name === 'NotAllowedError' || /cancel|abort|not allowed/i.test(msg)) return store.get('hasPasskey', false) ? 'Cancelled. Nothing changed.' : 'No fingerprint or Face ID is added on this device yet. Sign in with your password once, and Ovrto will offer to add it.';
  if (code === 'passkey_disabled') return 'Fingerprint sign-in is turned off for Ovrto. An admin can turn it on.';
  if (code === 'webauthn_credential_not_found') return 'This fingerprint or face isn’t linked to an Ovrto account yet. Sign in with your password, then add it in Settings.';
  if (code === 'webauthn_credential_exists') return 'This device is already added.';
  if (code === 'too_many_passkeys') return 'You’ve added the most devices allowed. Remove one first.';
  if (code === 'email_not_confirmed') return 'Confirm your email first, then try again.';
  return msg || 'That didn’t work. Try again, or use your password.';
}
/* the app's client hands its current tokens to the passkey client (no refresh, so nothing gets rotated twice) */
async function passkeyClientSignedIn() {
  const c = await passkeyClient();
  const { data } = await sb.auth.getSession(); const s = data?.session;
  if (!s) throw new Error('Sign in first.');
  const r = await c.auth.setSession({ access_token: s.access_token, refresh_token: s.refresh_token });
  if (r.error) throw r.error;
  return c;
}
async function passkeySignIn(btn) {
  const done = busy(btn, 'Waiting for your fingerprint or face…');
  try {
    const c = await passkeyClient();
    const { data, error } = await c.auth.signInWithPasskey();
    if (error) throw error;
    const s = data?.session; if (!s) throw new Error('No session came back. Try again.');
    const r = await sb.auth.setSession({ access_token: s.access_token, refresh_token: s.refresh_token }); // the app's client takes over
    if (r.error) throw r.error;
    store.set('hasPasskey', true);
  } catch (e) { done(); toast(passkeyErr(e), null, 6000); }
}
/* Settings → Fingerprint & Face ID */
function passkeysPanel() {
  const box = h('div', { class: 'pbody', 'data-passkeys': '1' });
  if (!passkeysSupported()) { box.append(h('p', { class: 'note', text: 'This browser can’t use fingerprint or Face ID sign-in. Try Chrome, Safari or Edge on your phone or laptop.' })); return box; }
  const list = h('div', { class: 'pklist' }, h('p', { class: 'note', text: 'Loading…' }));
  const load = async () => {
    try {
      const c = await passkeyClientSignedIn(); const { data, error } = await c.auth.passkey.list(); if (error) throw error;
      const items = data || []; store.set('hasPasskey', items.length > 0);
      list.replaceChildren(...(items.length ? items.map(k => h('div', { class: 'prow', 'data-passkey': k.id }, icon('key'),
        h('div', { class: 'nm' }, h('div', { text: k.friendly_name || 'Passkey' }), h('div', { class: 'sub', text: `Added ${fmtDate(k.created_at)}${k.last_used_at ? ' · last used ' + fmtDate(k.last_used_at) : ''}` })),
        h('button', { class: 'btn sm ghost danger', onclick: async e => {
          const done = busy(e.currentTarget, 'Removing…');
          try { const c2 = await passkeyClientSignedIn(); const r = await c2.auth.passkey.delete({ passkeyId: k.id }); if (r.error) throw r.error; toast('Removed. That device signs in with the password again.'); load(); }
          catch (err) { done(); toast(passkeyErr(err)); }
        } }, 'Remove'))) : [h('p', { class: 'note', text: 'No devices yet.' })]));
    } catch (e) { list.replaceChildren(h('p', { class: 'note', text: passkeyErr(e) })); }
  };
  const add = h('button', { class: 'btn pri', 'data-passkey-add': '1', onclick: async e => {
    const done = busy(e.currentTarget, 'Waiting for your fingerprint or face…');
    try { const c = await passkeyClientSignedIn(); const { error } = await c.auth.registerPasskey(); if (error) throw error; done(); toast('Added. Next time, sign in with your fingerprint or face.'); store.set('hasPasskey', true); load(); }
    catch (err) { done(); toast(passkeyErr(err), null, 6000); }
  } }, icon('key', 16), 'Add this device');
  box.append(h('p', { class: 'note', text: 'Sign in with your fingerprint or Face ID instead of typing your password. Add each phone or laptop you use. Your password still works.' }), list, h('div', {}, add));
  load();
  return box;
}

/* after a password sign-in: offer Face ID once per device (Not now asks again in 2 weeks) */
function offerPasskey() {
  if (!store.get('offerPasskey', false)) return;
  store.del('offerPasskey');
  if (!passkeysSupported() || store.get('hasPasskey', false) || Date.now() < (store.get('pkLater', 0) || 0) || currentSheet() || !S.session) return;
  openSheet({ title: 'Sign in faster next time?', kind: 'center', key: 'offerPasskey', build: sh => {
    const yes = h('button', { class: 'btn pri', 'data-pk-yes': '1', onclick: async () => {
      const done = busy(yes, 'Waiting for your fingerprint or face…');
      try { const c = await passkeyClientSignedIn(); const { error } = await c.auth.registerPasskey(); if (error) throw error; store.set('hasPasskey', true); closeSheet(true); toast('Added. Next time, sign in with your fingerprint or face.'); }
      catch (e) { done(); toast(passkeyErr(e), null, 6000); }
    } }, icon('key', 16), 'Use fingerprint or Face ID');
    sh.append(h('div', { class: 'sbody' }, h('p', { text: 'Add your fingerprint or Face ID on this device, and you won’t need to type your password here again. Your password still works.' })),
      h('div', { class: 'sfoot' }, h('button', { class: 'btn ghost', 'data-pk-later': '1', onclick: () => { store.set('pkLater', Date.now() + 14 * 864e5); closeSheet(true); } }, 'Not now'), h('span', { class: 'sp' }), yes));
  } });
}
