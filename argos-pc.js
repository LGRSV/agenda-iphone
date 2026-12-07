/* Tela "Casa" (ARGOS) pelo servidor do PC de casa (06/12/2026), sem Supabase.
   Usa o mesmo pareamento da agenda (localStorage agenda_pc_servidor_v1: token do aparelho e
   endereço do túnel, que vem do servidor-pc.json do site) e as rotas /api/argos/* do
   ~/agenda-servidor. Aviso de mensagem nova pelo mesmo long-poll da agenda (/api/aguardar,
   document_key "argos_chat"). Anexos de até 20 GB vão em partes de 8 MB pelo mesmo túnel;
   o envio fica gravado no PC, então uma parte repetida ou um PC reiniciado no meio não estraga
   o arquivo. Sem o pareamento (ou com o PC fora e login do Supabase), argos.html usa o Supabase. */
(function (root) {
  'use strict';
  const PC_KEY = 'agenda_pc_servidor_v1';
  const URL_FILE = './servidor-pc.json';
  const PARTE = 8 * 1024 * 1024;
  const opcoes = { espera: 3000, timeout: 20000, intervaloBusca: 30000 };

  const cfg = () => { try { return JSON.parse(root.localStorage.getItem(PC_KEY) || '{}') || {}; } catch (_) { return {}; } };
  const salvar = patch => root.localStorage.setItem(PC_KEY, JSON.stringify({ ...cfg(), ...patch }));
  const ativo = () => !!cfg().token;
  const dormir = ms => new Promise(r => setTimeout(r, ms));
  const erroRede = m => Object.assign(new Error(m || 'PC fora do ar'), { rede: true });

  let buscadaEm = 0;
  async function endereco(forcar = false) {
    const p = cfg();
    if (p.urlManual) return String(p.urlManual).replace(/\/$/, '');
    if (p.url && !forcar) return p.url;
    if (forcar && Date.now() - buscadaEm < opcoes.intervaloBusca) return p.url || '';   // no máximo uma busca forçada a cada 30 s
    if (forcar) buscadaEm = Date.now();
    try {
      const r = await root.fetch(`${URL_FILE}?t=${Date.now()}`, { cache: 'no-store' });
      const j = r.ok ? await r.json() : {};
      if (j && /^https:\/\//.test(String(j.url || ''))) { salvar({ url: String(j.url).replace(/\/$/, '') }); return cfg().url; }
    } catch (_) { /* sem rede: fica com a última */ }
    return p.url || '';
  }

  const mensagemDe = (status, data) => ({
    401: 'Este aparelho foi desconectado do PC. Pareie de novo com um código.',
    403: 'Este aparelho não tem acesso à tela Casa no PC.'
  }[status] || (data && data.erro) || `PC respondeu ${status}`);

  async function pedir(caminho, { method = 'GET', body, timeout = opcoes.timeout, outra = true } = {}) {
    const base = await endereco();
    if (!base) throw erroRede('Endereço do PC ainda desconhecido (o PC está ligado?)');
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const t = ctrl ? setTimeout(() => ctrl.abort(), timeout) : 0;
    let r;
    try {
      r = await root.fetch(base + caminho, {
        method, cache: 'no-store', signal: ctrl ? ctrl.signal : undefined,
        headers: { Authorization: `Bearer ${cfg().token}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined
      });
    } catch (_) {
      // túnel mudou de endereço (PC reiniciou): busca o servidor-pc.json de novo e tenta uma vez
      if (outra && !cfg().urlManual) {
        const nova = await endereco(true);
        if (nova && nova !== base) return pedir(caminho, { method, body, timeout, outra: false });
      }
      throw erroRede('PC fora do ar');
    } finally { if (t) clearTimeout(t); }
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(mensagemDe(r.status, data)), { status: r.status, data });
    return data;
  }

  // ---------------------------------------------------------------- chat
  const chat = desdeVersao => pedir('/api/argos/chat' + (desdeVersao != null ? `?desde_versao=${Number(desdeVersao)}` : ''));
  const novoId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  async function enviar(texto, anexo) {
    const corpo = { texto, cliente_id: novoId(), ...(anexo ? { anexo } : {}) };
    try { return await pedir('/api/argos/chat', { method: 'POST', body: corpo }); }
    catch (e) {   // a resposta pode ter se perdido: o mesmo cliente_id não duplica no PC
      if (!e.rede) throw e;
      await dormir(opcoes.espera);
      return pedir('/api/argos/chat', { method: 'POST', body: corpo });
    }
  }

  // Long-poll da agenda: chama aoMudar() quando chega "argos_chat" (ou o servidor reiniciou).
  // Roda só com a tela visível. Devolve uma função para parar.
  function vigiar(aoMudar) {
    let parado = false, seq = -1, boot = '', erros = 0;
    const doc = root.document;
    (async () => {
      while (!parado) {
        if (doc && doc.hidden) { await new Promise(ok => doc.addEventListener('visibilitychange', ok, { once: true })); continue; }
        try {
          const r = await pedir(`/api/aguardar?dono=joao&desde=${seq}&boot=${encodeURIComponent(boot)}`, { timeout: 45000 });
          const primeiro = seq < 0;
          seq = Number(r.seq); boot = String(r.boot || ''); erros = 0;
          if ((r.mudancas || []).some(m => m.document_key === 'argos_chat') || (r.reiniciou && !primeiro)) await aoMudar();
        } catch (e) {
          if (e.status === 401 || e.status === 403) return;
          erros++;
          await dormir(Math.min(60000, 5000 * 2 ** Math.min(erros, 4)));
        }
      }
    })();
    return () => { parado = true; };
  }

  // ---------------------------------------------------------------- anexos
  // subir(metodo, url, corpo, cabecalhos, aoProgredir) -> json (XHR no navegador, com progresso)
  async function repetir(fn, vezes) {
    let ultimo;
    for (let t = 0; t < vezes; t++) {
      try { return await fn(); } catch (e) {
        ultimo = e;
        if ([401, 403, 404, 409, 413, 507].includes(e.status)) break;
        if (e.rede || !e.status) await endereco(true);   // o túnel pode ter mudado
        await dormir(opcoes.espera * (t + 1));
      }
    }
    throw ultimo;
  }
  async function enviarArquivo(file, ui, subir) {
    const cab = json => ({ Authorization: `Bearer ${cfg().token}`, ...(json ? { 'Content-Type': 'application/json' } : {}) });
    const base = async () => { const b = await endereco(); if (!b) throw erroRede(); return b + '/api/argos/upload'; };
    const { envio } = await repetir(async () => subir('POST', (await base()) + '/iniciar',
      JSON.stringify({ nome: file.name, tamanho: file.size }), cab(true)), 2);
    ui && ui.estado && ui.estado('direto ao PC');
    for (let ini = 0; ini < file.size; ini += PARTE) {
      const pedaco = file.slice(ini, Math.min(file.size, ini + PARTE));
      await repetir(async () => subir('PUT', `${await base()}/parte?envio=${envio}&ini=${ini}`, pedaco, cab(false),
        b => ui && ui.progresso && ui.progresso(ini + b)), 8);
      ui && ui.progresso && ui.progresso(Math.min(file.size, ini + PARTE));
    }
    ui && ui.estado && ui.estado('guardando no Drive');
    return repetir(async () => subir('POST', (await base()) + '/concluir', JSON.stringify({ envio }), cab(true)), 4);
  }

  const api = { ativo, cfg, endereco, pedir, chat, enviar, vigiar, enviarArquivo, opcoes, PARTE };
  root.ArgosPc = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
