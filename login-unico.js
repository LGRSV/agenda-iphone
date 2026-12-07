/* Login único pelo servidor do PC (07/12/2026). O Supabase está bloqueado (402); um aparelho
   pareado com o PC (localStorage agenda_pc_servidor_v1, "Conectar ao PC") vale como login em
   todas as páginas. pedir() fala com o servidor do PC pelo túnel (servidor-pc.json) e, se a rede
   bloquear o túnel (ex.: Energisa), pela ponte da Vercel. semSupabase() mostra um aviso no lugar
   do ./?locked=1 nas telas que ainda dependem do Supabase. */
(function (root) {
  'use strict';
  const PC_KEY = 'agenda_pc_servidor_v1';
  const URL_FILE = './servidor-pc.json';
  const PONTE = 'https://agenda-ponte-pc.vercel.app';
  const PONTE_KEY = 'agenda_pc_via_ponte';

  const cfg = () => { try { return JSON.parse(root.localStorage.getItem(PC_KEY) || '{}') || {}; } catch (_) { return {}; } };
  const salvar = patch => root.localStorage.setItem(PC_KEY, JSON.stringify({ ...cfg(), ...patch }));
  const pareado = () => !!cfg().token;
  const usuario = () => { const p = cfg(); return p.token && p.usuario ? { id: p.usuario.user_id, nome: p.usuario.nome } : null; };
  function temSupabase() {
    try {
      for (let i = 0; i < root.localStorage.length; i++) {
        const k = root.localStorage.key(i);
        if (!k || !/^sb-.*-auth-token$/.test(k)) continue;
        const r = JSON.parse(root.localStorage.getItem(k) || 'null'), s = r && (r.currentSession || r.session || r);
        if (s && (s.refresh_token || s.access_token)) return true;
      }
    } catch (_) {}
    return false;
  }

  let ponteMem = false;
  const viaPonte = () => { try { return root.sessionStorage.getItem(PONTE_KEY) === '1'; } catch (_) { return ponteMem; } };
  const marcarPonte = v => { ponteMem = v; try { v ? root.sessionStorage.setItem(PONTE_KEY, '1') : root.sessionStorage.removeItem(PONTE_KEY); } catch (_) {} };

  let buscadaEm = 0;
  async function endereco(forcar = false) {
    const p = cfg();
    if (p.urlManual) return String(p.urlManual).replace(/\/$/, '');
    if (viaPonte()) return PONTE;
    if (p.url && !forcar) return p.url;
    if (forcar && Date.now() - buscadaEm < 30000) return p.url || '';
    buscadaEm = Date.now();
    try {
      const r = await root.fetch(`${URL_FILE}?t=${Date.now()}`, { cache: 'no-store' });
      const j = r.ok ? await r.json() : {};
      if (j && /^https:\/\//.test(String(j.url || ''))) { salvar({ url: String(j.url).replace(/\/$/, '') }); return cfg().url; }
    } catch (_) {}
    return p.url || '';
  }

  const erroRede = m => Object.assign(new Error(m || 'PC fora do ar'), { rede: true });
  const mensagem = (status, data) => ({
    401: 'Este aparelho foi desconectado do PC. Pareie de novo com um código.',
    403: 'Este aparelho não tem acesso a esta função no PC.'
  }[status] || (data && data.erro) || `PC respondeu ${status}`);

  // resposta: 'json' (padrão) ou 'blob' -> {status, blob, headers}
  async function pedir(caminho, { method = 'GET', body, timeout = 20000, resposta = 'json', outra = true } = {}) {
    const base = await endereco();
    if (!base) throw erroRede('Endereço do PC ainda desconhecido (o PC está ligado?)');
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    let estourou = false;
    const t = ctrl ? setTimeout(() => { estourou = true; ctrl.abort(); }, timeout) : 0;
    let r;
    try {
      r = await root.fetch(base + caminho, {
        method, cache: 'no-store', signal: ctrl ? ctrl.signal : undefined,
        headers: { Authorization: `Bearer ${cfg().token}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined
      });
    } catch (_) {
      if (estourou) throw erroRede('O PC demorou para responder');
      if (outra && !cfg().urlManual) {
        if (viaPonte()) { marcarPonte(false); throw erroRede(); }   // a próxima tenta o túnel de novo
        const nova = await endereco(true);   // o túnel muda de endereço quando o PC reinicia
        if (nova && nova !== base) { try { return await pedir(caminho, { method, body, timeout, resposta, outra: false }); } catch (e) { if (e.status) throw e; } }
        marcarPonte(true);                   // rede que bloqueia o túnel: vai pela ponte da Vercel
        try { return await pedir(caminho, { method, body, timeout, resposta, outra: false }); } catch (e) { if (e.status) throw e; marcarPonte(false); }
      }
      throw erroRede();
    } finally { if (t) clearTimeout(t); }
    if (resposta === 'blob' && r.ok) return { status: r.status, headers: r.headers, blob: r.status === 204 ? null : await r.blob() };
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(mensagem(r.status, data)), { status: r.status, data });
    return data;
  }

  function aviso(texto) {
    const doc = root.document;
    const fazer = () => {
      let d = doc.getElementById('loginUnicoAviso');
      if (!d) {
        d = doc.createElement('div'); d.id = 'loginUnicoAviso'; d.setAttribute('role', 'status');
        d.style.cssText = 'position:fixed;inset:0;z-index:2147483000;display:grid;place-items:center;background:rgba(8,9,12,.96);padding:24px;font:16px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#f7f8fb;text-align:center';
        d.innerHTML = '<div style="max-width:420px"><p data-t style="margin:0 0 12px;line-height:1.45;font-weight:600"></p><p style="margin:0 0 18px;color:#9da5b3;font-size:13px;line-height:1.4">Este aparelho está conectado ao servidor do PC; esta tela ainda não foi passada para ele.</p><a href="./" style="display:inline-block;padding:10px 18px;border-radius:12px;background:#25d366;color:#063;font-weight:700;text-decoration:none">Voltar à agenda</a></div>';
        doc.body.appendChild(d);
      }
      d.querySelector('[data-t]').textContent = texto;
    };
    if (doc.body) fazer(); else doc.addEventListener('DOMContentLoaded', fazer);
  }

  // Sem sessão do Supabase: aparelho pareado vê o aviso; os outros vão para o login, como antes.
  function semSupabase(texto) {
    if (!pareado()) { root.location.replace('./?locked=1'); return false; }
    aviso(texto || 'Esta função ainda usa o Supabase (bloqueado até o ciclo virar).');
    return true;
  }

  const api = { cfg, pareado, usuario, temSupabase, endereco, pedir, semSupabase, aviso, PONTE };
  root.LoginUnico = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
