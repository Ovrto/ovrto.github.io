/* Ovrto: the page Supabase sends people to when Claude (or another app) asks to work in Ovrto as them.
   Signed in → show who is asking and what it can do → Allow / Don't allow → back to the app with the answer.
   Not signed in → remember this page, sign in on Ovrto, and Ovrto brings them back here. */
(() => {
  const URL_ = 'https://epictdzctjgbsctobejh.supabase.co';
  const KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImVwaWN0ZHpjdGpnYnNjdG9iZWpoIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTMwMzk1NTIsImV4cCI6MjEwODYxNTU1Mn0.AOFai2W36-RmzBX7-4BCq-B9B7a4N5mXB3p0ziAUveE';
  const $ = id => document.getElementById(id);
  let lang = (() => { try { return JSON.parse(localStorage.getItem('baton.lang')) || (navigator.language || '').slice(0, 2); } catch { return 'en'; } })() === 'ar' ? 'ar' : 'en';
  const T = {
    ask: { en: n => `${n} wants to work in Ovrto as you`, ar: n => `${n} عايز يشتغل في Ovrto باسمك` },
    lead: { en: 'If you allow it, it can:', ar: 'لو سمحت، هيقدر:' },
    as: { en: e => `Signed in as ${e}`, ar: e => `داخل باسم ${e}` },
    signin: { en: 'Sign in to Ovrto first', ar: 'ادخل على Ovrto الأول' },
    signinLead: { en: 'Taking you to the sign-in page. You will come back here after.', ar: 'هنوديك لصفحة الدخول، وبعدها هترجع هنا.' },
    bad: { en: 'This link is not valid any more', ar: 'اللينك ده مبقاش شغال' },
    badLead: { en: 'Go back to Claude and connect Ovrto again.', ar: 'ارجع لـ Claude ووصّل Ovrto تاني.' },
    sending: { en: 'Going back…', ar: 'بنرجعك…' },
    fail: { en: 'Something went wrong. Try again.', ar: 'حصلت مشكلة. جرّب تاني.' },
    app: { en: 'An app', ar: 'تطبيق' },
  };
  const t = (k, x) => { const v = T[k][lang]; return typeof v === 'function' ? v(x) : v; };
  let state = { kind: 'loading' };
  const paint = () => {
    document.documentElement.lang = lang; document.documentElement.dir = lang === 'ar' ? 'rtl' : 'ltr';
    $('lang').textContent = lang === 'ar' ? 'English' : 'عربي';
    document.querySelectorAll('[data-en]').forEach(el => { el.textContent = el.dataset[lang]; });
    const lead = $('lead'); lead.classList.remove('err');
    if (state.kind === 'ask') { $('title').textContent = t('ask', state.client || t('app')); lead.textContent = t('lead'); $('who').textContent = t('as', state.email); }
    if (state.kind === 'signin') { $('title').textContent = t('signin'); lead.textContent = t('signinLead'); }
    if (state.kind === 'bad') { $('title').textContent = t('bad'); lead.textContent = t('badLead'); }
    if (state.kind === 'error') { lead.textContent = t('fail'); lead.classList.add('err'); }
    if (state.kind === 'going') { $('title').textContent = t('sending'); lead.textContent = ''; }
    $('ask').hidden = !(state.kind === 'ask' || (state.kind === 'error' && state.wasAsk));
    document.title = $('title').textContent;
  };
  $('lang').addEventListener('click', () => { lang = lang === 'ar' ? 'en' : 'ar'; try { localStorage.setItem('baton.lang', JSON.stringify(lang)); } catch {} paint(); });
  const go = url => { state = { kind: 'going' }; paint(); location.replace(url); };
  async function start() {
    const id = new URLSearchParams(location.search).get('authorization_id');
    if (!id || !/^[\w-]{8,200}$/.test(id)) { state = { kind: 'bad' }; return paint(); }
    const lib = window.__pkLib || window.supabase;
    if (!lib?.createClient) { state = { kind: 'error' }; return paint(); }
    const sb = lib.createClient(URL_, KEY, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false } });
    const { data: s } = await sb.auth.getSession();
    if (!s?.session) {
      state = { kind: 'signin' }; paint();
      try { localStorage.setItem('baton.oauthReturn', JSON.stringify(location.href)); } catch {}
      setTimeout(() => location.replace('./'), 900); return;
    }
    const { data, error } = await sb.auth.oauth.getAuthorizationDetails(id);
    if (error || !data) { state = { kind: 'bad' }; return paint(); }
    if (data.redirect_url && !data.authorization_id) return go(data.redirect_url); // they already allowed this app
    state = { kind: 'ask', client: data.client?.name || data.client?.client_name || '', email: data.user?.email || s.session.user?.email || '' }; paint();
    const decide = async yes => {
      $('yes').disabled = $('no').disabled = true;
      const r = yes ? await sb.auth.oauth.approveAuthorization(id) : await sb.auth.oauth.denyAuthorization(id);
      if (r.error || !r.data?.redirect_url) { $('yes').disabled = $('no').disabled = false; state = Object.assign({}, state, { kind: 'error', wasAsk: true }); return paint(); }
      go(r.data.redirect_url);
    };
    $('yes').addEventListener('click', () => decide(true));
    $('no').addEventListener('click', () => decide(false));
  }
  paint(); start().catch(() => { state = { kind: 'error' }; paint(); });
})();
