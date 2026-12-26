/* Sincronização compartilhada da Agenda Lagares — usuário + e-mail, sem senha.
   Dois "backends" para os mesmos documentos (06/12/2026):
   - "supabase": tabela agenda_documents do Supabase (como sempre foi);
   - "pc": servidor no PC de casa (~/agenda-servidor), achado pelo servidor-pc.json
     publicado no próprio site. Ligado quando o aparelho foi pareado com um código
     ("Conectar ao PC"); aí nenhum desses documentos passa pelo Supabase. */
(() => {
  'use strict';

  const MODULE_URL = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';
  const CONFIG_KEY = 'agenda_supabase_config_v1';
  const DIRTY_KEY = 'agenda_shared_dirty_v1';
  const BUTTON_ID = 'supabaseStorageBtn';
  const DIALOG_ID = 'supabaseStorageDialog';
  const DOT_ID = 'supabaseStorageDot';
  // Servidor no PC: {token, url, urlManual, dono:{nome,user_id}, usuario:{...}, aparelho:{id,nome}, donos:[], pronto}
  // O token só existe aqui (no servidor fica o hash). pronto = já fez a carga inicial neste aparelho.
  const PC_KEY = 'agenda_pc_servidor_v1';
  const PC_URL_FILE = './servidor-pc.json';
  // Ponte na Vercel para redes que bloqueiam o túnel (ex.: rede da empresa). Ela lê o
  // mesmo servidor-pc.json e repassa tudo ao PC; o token continua exigido pelo PC.
  const PC_PONTE = 'https://agenda-ponte-pc.vercel.app';
  const DOCUMENTS = {
    tasks: ['agenda_lagares_v3', []],
    notes: ['agenda_notas_v1', {}],
    rules: ['agenda_lagares_rules_v1', []],
    training_logs: ['agenda_treino_logs_v1', {}],
    training_meta: ['agenda_treino_meta_v1', {}],
    settings: ['agenda_lagares_config_v1', {}],
    trash: ['agenda_lixeira_v1', []],
    history: ['agenda_historico_v1', []],
    investments: ['agenda_investimentos_v1', {}],
    accounts: ['agenda_contas_v1', {}],
    refaturamentos: ['agenda_refaturamentos_v1', []],
    // Lugares e visitas do Jarvis (localizacao.js). São objetos {v, itens:[]}
    // de propósito: um array vazio cairia no guard de "payload vazio" abaixo.
    lugares: ['agenda_lugares_v1', {}],
    visitas: ['agenda_visitas_v1', {}],
    // Resumo das rotas do dia (rotas.js): só números e linha simplificada, nunca
    // pontos brutos. Objeto {v, dias:{}} pelo mesmo motivo de lugares/visitas.
    rotas: ['agenda_rotas_v1', {}],
    // Resumo da Saúde (acessos.js, vindo do Atalhos): só passos e minutos de sono por dia.
    saude: ['agenda_saude_v1', {}]
  };
  // A tabela antiga aceita apenas as chaves históricas. Dados financeiros
  // adicionais ficam aninhados em "settings" para sincronizar sem exigir uma
  // migração destrutiva no banco já em produção.
  const NESTED_IN_SETTINGS = {
    investments: 'investments',
    accounts: 'accounts',
    refaturamentos: 'refaturamentos',
    lugares: 'lugares',
    visitas: 'visitas',
    rotas: 'rotas',
    saude: 'saude'
  };
  const LOCAL_TO_DOC = new Map(Object.entries(DOCUMENTS).map(([doc, [key]]) => [key, doc]));
  const originalSetItem = Storage.prototype.setItem;
  const originalRemoveItem = Storage.prototype.removeItem;
  let client = null;
  let session = null;
  let syncing = false;
  let internalWrite = false;
  let timer = 0;
  let realtime = null;
  let realtimeOk = false;
  let lastError = '';
  // Economia de tráfego (06/12/2026: o projeto estourou a cota de saída do
  // Supabase porque cada aba baixava a agenda inteira, ~1,8 MB, a cada 60 s).
  // Agora o ciclo só pergunta a versão de cada documento (poucos bytes) e baixa
  // apenas o que mudou. As versões conhecidas ficam numa chave própria, presa ao
  // dono da agenda: trocou de conta, tudo é baixado de novo.
  const VERSIONS_KEY = 'agenda_shared_versions_v1';
  // As versões do PC e as do Supabase são contagens diferentes: o dono gravado
  // junto leva o prefixo "pc:" no modo PC, então trocar de backend baixa de novo.
  const versionOwner = () => (modoPc() ? 'pc:' : '') + ownerId();
  const knownVersions = () => {
    const v = json(localStorage.getItem(VERSIONS_KEY) || '{}', {});
    return v && v.owner === versionOwner() && v.v && typeof v.v === 'object' ? v.v : {};
  };
  const saveVersions = patch => originalSetItem.call(localStorage, VERSIONS_KEY, JSON.stringify({ owner: versionOwner(), v: { ...knownVersions(), ...patch } }));
  // Falhas seguidas (ex.: 402 de cota, sem rede) aumentam a espera entre as
  // tentativas automáticas: 1, 2, 4, 8, 16 e no máximo 30 min. Sucesso zera.
  // No PC não há cota: 15 s, 30 s... até 5 min (o PC pode estar só reiniciando).
  const BACKOFF_MIN = 60000, BACKOFF_MAX = 30 * 60000;
  const PC_BACKOFF_MIN = 15000, PC_BACKOFF_MAX = 5 * 60000;
  let falhas = 0, esperaAte = 0;
  const emEspera = () => Date.now() < esperaAte;
  const registrarFalha = () => {
    falhas++;
    const [min, max] = modoPc() ? [PC_BACKOFF_MIN, PC_BACKOFF_MAX] : [BACKOFF_MIN, BACKOFF_MAX];
    esperaAte = Date.now() + Math.min(max, min * 2 ** (falhas - 1));
  };
  const registrarSucesso = () => { falhas = 0; esperaAte = 0; avisouPcFora = false; };

  const json = (value, fallback) => { try { const v = JSON.parse(value); return v == null ? fallback : v; } catch (_) { return fallback; } };
  const cfg = () => json(localStorage.getItem(CONFIG_KEY) || '{}', {});
  const saveCfg = patch => originalSetItem.call(localStorage, CONFIG_KEY, JSON.stringify({ ...cfg(), ...patch }));
  const pcCfg = () => json(localStorage.getItem(PC_KEY) || '{}', {});
  const savePc = patch => originalSetItem.call(localStorage, PC_KEY, JSON.stringify({ ...pcCfg(), ...patch }));
  const modoPc = () => !!pcCfg().token;
  const ownerId = () => modoPc() ? String(pcCfg().dono?.user_id || '') : String(cfg().workspaceOwnerId || session?.user?.id || '');
  // Aparelho ligado a uma agenda (com sessão do Supabase ou pareado com o PC).
  const linked = () => modoPc() ? !!ownerId() : !!(session?.user && cfg().workspaceOwnerId);
  // Sincronização automática: no PC só depois da carga inicial deste aparelho
  // (senão um PC vazio, ou com só uma tarefa do Jarvis, apagaria a agenda local).
  const autoSync = () => linked() && (!modoPc() || !!pcCfg().pronto);
  const deviceId = () => {
    const existing = String(cfg().deviceId || '').trim();
    if (existing) return existing;
    const generated = (globalThis.crypto?.randomUUID?.() || `agenda-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    saveCfg({ deviceId: generated });
    return generated;
  };
  const notifySync = documentKey => {
    try { window.dispatchEvent(new CustomEvent('agenda:remote-sync', { detail: { documentKey } })); } catch (_) {}
  };
  const read = doc => json(localStorage.getItem(DOCUMENTS[doc][0]), structuredClone(DOCUMENTS[doc][1]));
  const write = (doc, payload) => {
    internalWrite = true;
    try { originalSetItem.call(localStorage, DOCUMENTS[doc][0], JSON.stringify(payload ?? structuredClone(DOCUMENTS[doc][1]))); }
    finally { internalWrite = false; }
  };
  const dirty = () => json(localStorage.getItem(DIRTY_KEY) || '{}', {});
  const saveDirty = value => originalSetItem.call(localStorage, DIRTY_KEY, JSON.stringify(value));

  async function getClient() {
    if (client) return client;
    const c = cfg();
    if (!c.url || !c.publishableKey) throw new Error('Backend da Agenda não configurado.');
    const { createClient } = await import(MODULE_URL);
    client = createClient(c.url, c.publishableKey, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false } });
    const result = await client.auth.getSession();
    if (result.error) throw result.error;
    session = result.data.session;
    client.auth.onAuthStateChange((_event, next) => { session = next; render(); });
    return client;
  }

  async function requireAccess() {
    const sb = await getClient();
    if (!session?.user) throw new Error('Entre com usuário e e-mail antes de sincronizar.');
    if (!ownerId()) throw new Error('Este aparelho ainda não foi vinculado à sua agenda.');
    return sb;
  }

  // ---------------------------------------------------------------- backends
  // Mesma interface nos dois: versions(), docs(keys|null), doc(key) -> {payload, version},
  // upsert(key, payload, baseVersion) -> {version}. Só o PC usa baseVersion (o servidor
  // recusa com 409 se outro aparelho gravou depois da leitura; aí o envio mescla de novo).
  const supabaseBackend = {
    nome: 'Supabase',
    async versions() {
      const sb = await requireAccess();
      const { data, error } = await sb.from('agenda_documents').select('document_key,version').eq('user_id', ownerId());
      if (error) throw error;
      return data || [];
    },
    async docs(keys) {
      const sb = await requireAccess();
      let query = sb.from('agenda_documents').select('document_key,payload,version').eq('user_id', ownerId());
      if (keys) query = query.in('document_key', keys);
      const { data, error } = await query;
      if (error) throw error;
      return data || [];
    },
    async doc(key) {
      const sb = await requireAccess();
      const { data, error } = await sb.from('agenda_documents')
        .select('payload').eq('user_id', ownerId()).eq('document_key', key).maybeSingle();
      if (error) throw error;
      return { payload: data ? data.payload : undefined, version: null };
    },
    async upsert(key, payload) {
      const sb = await requireAccess();
      const { data: up, error } = await sb.from('agenda_documents').upsert({
        user_id: ownerId(), document_key: key, payload, device_id: deviceId()
      }, { onConflict: 'user_id,document_key' }).select('version');
      if (error) throw error;
      return { version: Array.isArray(up) && up[0] ? up[0].version : null };
    }
  };

  // PC: fetch com o token do pareamento. A URL do túnel muda quando o PC reinicia;
  // ela vem do servidor-pc.json do próprio site (ou do endereço digitado à mão).
  let pcOnline = null, pcUrlBuscadaEm = 0, viaPonte = false;
  async function descobrirUrlPc(forcar = false) {
    const p = pcCfg();
    if (p.urlManual) return String(p.urlManual).replace(/\/$/, '');
    if (viaPonte) return PC_PONTE;
    if (p.url && !forcar) return p.url;
    if (forcar && Date.now() - pcUrlBuscadaEm < 30000) return p.url || '';
    pcUrlBuscadaEm = Date.now();
    try {
      const r = await fetch(`${PC_URL_FILE}?t=${Date.now()}`, { cache: 'no-store' });
      const j = r.ok ? await r.json() : {};
      if (j && /^https:\/\//.test(String(j.url || ''))) { savePc({ url: String(j.url).replace(/\/$/, '') }); return pcCfg().url; }
    } catch (_) { /* sem rede: fica com a última conhecida */ }
    return p.url || '';
  }
  const pcMensagem = (status, data) => ({
    401: 'Este aparelho foi desconectado do PC. Pareie de novo com um código.',
    403: 'Sem permissão para esta agenda no PC.',
    409: 'Outro aparelho gravou ao mesmo tempo.',
    422: 'O PC recusou um envio vazio (proteção contra apagar a agenda).'
  }[status] || `PC respondeu ${status}${data && data.erro ? ` (${data.erro})` : ''}.`);
  async function pcFetch(path, { method = 'GET', body, timeout = 20000, tentarOutraUrl = true } = {}) {
    const base = await descobrirUrlPc();
    if (!base) { pcOnline = false; throw new Error('Endereço do PC ainda desconhecido (o PC está ligado?).'); }
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const t = ctrl ? setTimeout(() => ctrl.abort(), timeout) : 0;
    let r;
    try {
      r = await fetch(base + path, {
        method, cache: 'no-store', signal: ctrl ? ctrl.signal : undefined,
        headers: { Authorization: `Bearer ${pcCfg().token}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined
      });
    } catch (error) {
      // Rede caiu ou o túnel mudou de endereço: busca o servidor-pc.json de novo e tenta uma vez.
      if (tentarOutraUrl && !pcCfg().urlManual) {
        const nova = await descobrirUrlPc(true);
        if (nova && nova !== base && !viaPonte) {
          try { return await pcFetch(path, { method, body, timeout, tentarOutraUrl: false }); }
          catch (e) { if (e.status) throw e; }
        }
        // Túnel bloqueado nesta rede: tenta pela ponte da Vercel (fica nela até recarregar).
        if (!viaPonte) {
          viaPonte = true;
          try { return await pcFetch(path, { method, body, timeout, tentarOutraUrl: false }); }
          catch (e) { if (e.status) throw e; viaPonte = false; }
        }
      }
      pcOnline = false;
      throw new Error('PC fora do ar, salvando no aparelho.');
    } finally { if (t) clearTimeout(t); }
    const data = await r.json().catch(() => ({}));
    pcOnline = true;
    if (!r.ok) { const e = new Error(pcMensagem(r.status, data)); e.status = r.status; e.data = data; throw e; }
    return data;
  }
  const pcBackend = {
    nome: 'PC',
    async versions() { return (await pcFetch('/api/versoes')).documentos || []; },
    async docs(keys) { return (await pcFetch(`/api/docs${keys ? `?chaves=${keys.map(encodeURIComponent).join(',')}` : ''}`)).documentos || []; },
    async doc(key) {
      try { const d = await pcFetch(`/api/docs/${encodeURIComponent(key)}`); return { payload: d.payload, version: d.version }; }
      catch (error) { if (error.status === 404) return { payload: undefined, version: 0 }; throw error; }
    },
    async upsert(key, payload, baseVersion) {
      const body = { payload, device_id: deviceId() };
      if (baseVersion != null) body.base_version = baseVersion;
      const r = await pcFetch(`/api/docs/${encodeURIComponent(key)}`, { method: 'PUT', body });
      return { version: r.version };
    }
  };
  const backend = () => modoPc() ? pcBackend : supabaseBackend;

  // Nunca deixa um dispositivo que já sincronizou antes sobrescrever a agenda
  // compartilhada com um estado vazio. Isso acontece, por exemplo, quando o
  // iOS limpa o localStorage de um app pouco usado, ou quando a troca de
  // sessão dispara o reset local de workspace (prepareBlankWorkspace, em
  // index.html) — sem essa trava, o próximo push automático apagaria as
  // tarefas de todo mundo que compartilha a mesma agenda.
  function isEmptyPayload(payload) {
    if (Array.isArray(payload)) return payload.length === 0;
    if (payload && typeof payload === 'object') return Object.keys(payload).length === 0;
    return true;
  }
  function isSuspiciouslyEmpty(key, payload) {
    if (!cfg().lastSyncAt) return false; // dispositivo novo, nunca sincronizou: vazio é esperado
    return isEmptyPayload(payload);
  }

  // Documentos que devem ser MESCLADOS com o servidor antes de enviar, em vez
  // de sobrescritos. Sem isso, um aparelho com a cópia antiga apagava do
  // servidor as tarefas que outra pessoa (ou um lançamento no servidor) tinha
  // adicionado — porque o envio era um overwrite total do array local.
  // Só tasks e notes: rules não entra (senão uma regra recorrente apagada de
  // propósito ressuscitaria a cada envio).
  const MERGE_KEYS = new Set(['tasks', 'notes']);
  // {payload, version} do servidor (version só é conhecida no PC; no Supabase vem null).
  const serverDoc = key => backend().doc(key);
  async function serverPayload(key) { return (await serverDoc(key)).payload; }
  function trashIdSet() {
    const t = read('trash');
    return new Set((Array.isArray(t) ? t : []).map(x => String(x && x.id)));
  }
  // Lápides: id -> quando foi para a lixeira (o mais recente entre a lixeira
  // deste aparelho e a do servidor). Sem isso, um aparelho que ainda não tinha
  // baixado a lixeira nova devolvia ao servidor as tarefas apagadas em outro
  // lugar, porque a união por id abaixo sempre mantinha a cópia local.
  function tombstones(serverTrash) {
    const out = new Map();
    const add = arr => (Array.isArray(arr) ? arr : []).forEach(e => {
      const id = e && e.task ? e.task.id : e && e.id;
      if (id == null) return;
      const at = Number(e.at) || 0, k = String(id);
      if (!out.has(k) || at > out.get(k)) out.set(k, at);
    });
    add(read('trash')); add(serverTrash);
    return out;
  }
  // Apagada depois da última edição -> continua apagada. Restaurar da lixeira
  // grava syncRev novo (lixeira.js), então a tarefa restaurada passa.
  const enterrada = (it, tombs) => {
    const at = tombs && tombs.get(String(it.id));
    return at != null && at > 0 && (Number(it.syncRev) || 0) < at;
  };
  function mergeTasks(localArr, serverArr, tombs) {
    const drop = trashIdSet();
    const byId = new Map();
    (Array.isArray(serverArr) ? serverArr : []).forEach(it => { if (it && it.id != null && !drop.has(String(it.id)) && !enterrada(it, tombs)) byId.set(String(it.id), it); });
    (Array.isArray(localArr) ? localArr : []).forEach(it => {
      if (!it || it.id == null) return;
      if (enterrada(it, tombs)) return;
      const id = String(it.id);
      const serverItem = byId.get(id);
      if (serverItem && Number(serverItem.syncRev || 0) > Number(it.syncRev || 0)) return;
      byId.set(id, it); // edição mais nova vence
    });
    // Colapsa cópias de uma mesma tarefa compartilhada que ficaram com ids
    // diferentes mas o mesmo sharedFrom (senão a união por id as multiplicaria).
    const byShare = new Map(); const out = [];
    for (const it of byId.values()) {
      const sf = it && it.sharedFrom ? String(it.sharedFrom) : '';
      if (!sf) { out.push(it); continue; }
      const prev = byShare.get(sf);
      if (!prev) { byShare.set(sf, it); out.push(it); }
      else if (it.done && !prev.done) { prev.done = true; } // mantém uma, preservando conclusão
    }
    return collapseDuplicates(out);
  }
  // A união por id acima só sabe crescer: se um aparelho tem 770 tarefas e o
  // servidor tem 845 (75 cópias antigas com ids diferentes mas mesmo texto/data),
  // o resultado volta a ser 845 e as duplicatas nunca somem do servidor. Aqui a
  // lista é colapsada de verdade antes de subir — com a mesma regra da agenda:
  // a cópia que tem nota vence, e duas cópias com notas diferentes sobrevivem,
  // porque são lançamentos distintos e não repetição.
  // notes: notas ja lidas (collapseDuplicates le uma vez; antes era um parse por tarefa).
  function noteSig(id, notes) {
    try {
      const n = (notes || read('notes') || {})[String(id)];
      if (!n || typeof n !== 'object') return '';
      const keep = {};
      Object.keys(n).sort().forEach(k => {
        const v = n[k];
        if (v === '' || v == null || (Array.isArray(v) && !v.length) || v === false) return;
        keep[k] = v;
      });
      const s = JSON.stringify(keep);
      return s === '{}' ? '' : s;
    } catch (_) { return ''; }
  }
  function collapseDuplicates(arr) {
    if (!Array.isArray(arr)) return arr;
    const seen = new Map(), sig = new Map(), out = [], notes = read('notes') || {};
    for (const t of arr) {
      if (!t || !t.text) { out.push(t); continue; }
      const mine = noteSig(t.id, notes);
      const key = `${t.text}|${t.date || ''}|${t.time || ''}|${t.tag || ''}`;
      const idx = seen.get(key);
      if (idx === undefined) { seen.set(key, out.length); sig.set(key, mine); out.push(t); continue; }
      const kept = out[idx], keptSig = sig.get(key) || '';
      if (mine && keptSig && mine !== keptSig) { out.push(t); continue; }
      const replace = (!!mine !== !!keptSig) ? !!mine
        : ((!!t.sharedFrom !== !!kept.sharedFrom) ? !!t.sharedFrom
        : ((!!t.done !== !!kept.done) ? !!t.done : false));
      if (replace) {
        if (kept.done) t.done = true;
        if (kept.sharedFrom && !t.sharedFrom) t.sharedFrom = kept.sharedFrom;
        out[idx] = t; sig.set(key, mine || keptSig);
      } else {
        if (t.done) kept.done = true;
        if (t.sharedFrom && !kept.sharedFrom) kept.sharedFrom = t.sharedFrom;
      }
    }
    return out;
  }
  // Mesma regra das tarefas: a nota local vence, a não ser que a do servidor
  // tenha syncRev maior (foi gravada depois que este aparelho baixou a cópia).
  // Sem isso, um aparelho com a cópia antiga desfazia campos gravados por outro
  // aparelho ou direto no servidor (ex.: categoria e tipo dos lançamentos).
  function mergeNotes(localObj, serverObj) {
    const out = { ...serverObj };
    Object.keys(localObj).forEach(id => {
      const mine = localObj[id], theirs = serverObj[id];
      if (theirs && typeof theirs === 'object' && mine && typeof mine === 'object' && Number(theirs.syncRev || 0) > Number(mine.syncRev || 0)) return;
      out[id] = mine;
    });
    return out;
  }
  // Devolve { payload: mesclado, version: versão do servidor que serviu de base (ou null) }.
  async function reconcileForPush(key, localPayload) {
    try {
      const { payload: server, version } = await serverDoc(key);
      if (server == null) return { payload: localPayload, version };
      if (key === 'tasks' && Array.isArray(localPayload)) {
        let serverTrash = [];
        try { serverTrash = await serverPayload('trash'); } catch (_) { /* sem a lixeira do servidor, usa só a local */ }
        return { payload: mergeTasks(localPayload, server, tombstones(serverTrash)), version };
      }
      if (key === 'notes' && server && typeof server === 'object' && !Array.isArray(server) && localPayload && typeof localPayload === 'object' && !Array.isArray(localPayload)) return { payload: mergeNotes(localPayload, server), version };
      return { payload: localPayload, version };
    } catch (_) { /* em caso de falha, envia o local mesmo (comportamento antigo) */ }
    return { payload: localPayload, version: null };
  }

  // 26/12/2026: baixar ou enviar leva alguns segundos, e o que a pessoa marcava nesse
  // meio-tempo era coberto pela cópia antiga (a tarefa voltava a ficar aberta). Aqui só o que
  // mudou neste aparelho desde "base" entra por cima de "servidor"; base null = entra tudo.
  function juntarEdicao(key, base, local, servidor) {
    if (key === 'tasks') {
      const antes = new Map((Array.isArray(base) ? base : []).map(t => [String(t && t.id), JSON.stringify(t)]));
      const mudou = (Array.isArray(local) ? local : []).filter(t => t && antes.get(String(t.id)) !== JSON.stringify(t));
      return mergeTasks(mudou, servidor, tombstones());
    }
    const antes = base && typeof base === 'object' ? base : {};
    return mergeNotes(Object.fromEntries(Object.entries(local || {}).filter(([id, v]) => JSON.stringify(antes[id]) !== JSON.stringify(v))), servidor || {});
  }

  // Envia um documento. Devolve 'ok', 'skip' (não enviar agora) ou 'recovered'
  // (vazio suspeito: baixa do servidor em vez de apagar).
  async function pushOne(key, lido = {}) {
    let payload = read(key);
    lido[key] = dirty()[key]; // carimbo da última edição que está indo neste envio
    if (isSuspiciouslyEmpty(key, payload)) return 'recovered';
    // Lugares/visitas carimbados por outra conta (troca de conta no mesmo
    // aparelho com pendência antiga): nunca sobem para a conta atual.
    if (NESTED_IN_SETTINGS[key] && payload && typeof payload === 'object' && payload.owner != null && String(payload.owner) !== ownerId()) {
      const d = dirty(); delete d[key]; saveDirty(d); return 'skip';
    }
    let baseVersion = null;
    if (MERGE_KEYS.has(key)) {
      const { payload: recebido, version } = await reconcileForPush(key, payload);
      const local = read(key); // pode ter mudado durante a espera
      const merged = JSON.stringify(local) === JSON.stringify(payload) ? recebido : juntarEdicao(key, payload, local, recebido);
      lido[key] = dirty()[key];
      if (JSON.stringify(merged) !== JSON.stringify(local)) { write(key, merged); notifySync(key); }
      payload = merged; baseVersion = version;
    }
    let dbKey = key;
    let dbPayload = payload;
    if (key === 'settings' || NESTED_IN_SETTINGS[key]) {
      const { payload: current, version } = await serverDoc('settings');
      baseVersion = version;
      const base = current && typeof current === 'object' && !Array.isArray(current) ? current : {};
      dbKey = 'settings';
      // rotas: mescla por dia e por aparelho com o que já está no servidor, para
      // um aparelho com cópia velha não apagar o dia gravado por outro. Sem o
      // rotas.js nesta página, não envia (fica pendente até a agenda abrir).
      if (key === 'rotas') {
        const mesclar = window.AgendaRotas && window.AgendaRotas.mesclar;
        if (typeof mesclar !== 'function') return 'skip';
        const merged = mesclar(payload, base.rotas);
        if (JSON.stringify(merged) !== JSON.stringify(payload)) { write(key, merged); notifySync(key); }
        payload = merged;
      }
      dbPayload = NESTED_IN_SETTINGS[key]
        ? { ...base, [NESTED_IN_SETTINGS[key]]: payload }
        : { ...base, ...(payload && typeof payload === 'object' ? payload : {}) };
    }
    const { version: novaVersao } = await backend().upsert(dbKey, dbPayload, baseVersion);
    // Depois do envio o servidor tem exatamente a cópia local, então a nova
    // versão já é "conhecida" e o próximo ciclo não baixa de volta. Exceção:
    // settings, que pode trazer campos gravados por outro aparelho (base
    // acima) — esse fica para o ciclo baixar.
    if (dbKey !== 'settings' && novaVersao != null) saveVersions({ [dbKey]: novaVersao });
    return 'ok';
  }

  async function pushDocs(keys = Object.keys(DOCUMENTS), silent = false) {
    if (!modoPc()) await requireAccess();
    syncing = true; render('Enviando…');
    const pushed = [], lido = {};
    let recovered = false; const recoveredKeys = [];
    try {
      for (const key of keys) {
        // 409 do PC = outro aparelho (ou o Jarvis) gravou entre a leitura e o envio:
        // lê de novo, mescla de novo e reenvia (até 3 vezes).
        for (let tentativa = 0; ; tentativa++) {
          let r;
          try { r = await pushOne(key, lido); }
          catch (error) {
            if (error && error.status === 409 && tentativa < 3) continue;
            if (error && error.status === 422) { r = 'recovered'; }
            else throw error;
          }
          if (r === 'recovered') { recovered = true; recoveredKeys.push(NESTED_IN_SETTINGS[key] ? 'settings' : key); }
          else if (r === 'ok') pushed.push(key);
          break;
        }
      }
      // Editado durante o envio: continua pendente e sobe no próximo.
      const d = dirty(); pushed.forEach(k => { if (d[k] === lido[k]) delete d[k]; }); saveDirty(d);
      if (pushed.length) saveCfg({ lastSyncAt: new Date().toISOString() });
      if (!silent && pushed.length) toast(modoPc() ? 'Agenda enviada ao PC.' : 'Agenda enviada ao Supabase.');
      if (recovered) { toast('Dados locais vazios detectados — restaurando da nuvem em vez de apagar.'); (modoPc() ? pullDocs([...new Set(recoveredKeys)]) : pullAll()).catch(() => {}); }
      lastError = '';
      if (modoPc()) registrarSucesso();
    } finally { syncing = false; render(); }
  }

  // Baixa a agenda inteira (keys = null) ou só os documentos indicados.
  async function pullDocs(keys = null) {
    if (!modoPc()) await requireAccess();
    syncing = true; render('Baixando…');
    try {
      const inicio = {}, pendente = keys && modoPc() ? dirty() : {};
      for (const k of Object.keys(DOCUMENTS)) inicio[k] = localStorage.getItem(DOCUMENTS[k][0]);
      const data = await backend().docs(keys);
      let changed = false;
      const manter = new Set(); // editado aqui e ainda não enviado: continua pendente
      const receber = (k, novo) => {
        const local = read(k), sujo = pendente[k] && !isEmptyPayload(local);
        if (sujo || localStorage.getItem(DOCUMENTS[k][0]) !== inicio[k]) {
          manter.add(k);
          if (!MERGE_KEYS.has(k)) return;
          novo = juntarEdicao(k, sujo ? null : json(inicio[k], null), local, novo);
        }
        if (JSON.stringify(local) !== JSON.stringify(novo ?? DOCUMENTS[k][1])) { write(k, novo); changed = true; }
      };
      for (const row of data || []) {
        if (!DOCUMENTS[row.document_key]) continue;
        if (row.document_key === 'settings' && row.payload && typeof row.payload === 'object') {
          for (const [virtualDoc, field] of Object.entries(NESTED_IN_SETTINGS)) {
            if (!Object.prototype.hasOwnProperty.call(row.payload, field)) continue;
            receber(virtualDoc, row.payload[field]);
          }
        }
        receber(row.document_key, row.payload);
      }
      const vers = {};
      for (const row of data || []) if (row.version != null) vers[row.document_key] = row.version;
      if (keys) saveVersions(vers);
      else originalSetItem.call(localStorage, VERSIONS_KEY, JSON.stringify({ owner: versionOwner(), v: vers }));
      const d = dirty();
      (keys || Object.keys(d)).forEach(k => { if (!manter.has(k)) delete d[k]; });
      saveDirty(d);
      saveCfg({ lastSyncAt: new Date().toISOString() }); lastError = '';
      if (changed) notifySync('all');
      return data || [];
    } finally { syncing = false; render(); }
  }
  const pullAll = () => pullDocs(null);

  // Ciclo leve: pergunta só document_key + version (algumas centenas de bytes)
  // e baixa apenas os documentos cuja versão mudou. Não roda com a aba em
  // segundo plano nem enquanto houver envio pendente (a fila de envio mescla
  // com o servidor). force = ação do usuário/aviso do realtime: ignora a espera
  // crescente, mas nunca a aba escondida.
  let checando = false;
  async function checkVersions({ force = false } = {}) {
    if (checando || syncing || !autoSync() || document.hidden) return;
    if (!force && emEspera()) return;
    const pendente = Object.keys(dirty()).some(k => DOCUMENTS[k]);
    // Supabase: com envio pendente não checa (a fila de envio cuida). PC: o que
    // ficou salvo só no aparelho enquanto o PC estava fora sobe primeiro (mesclando).
    if (pendente && !modoPc()) return;
    checando = true;
    try {
      if (pendente) {
        await syncNow();
        if (lastError && Object.keys(dirty()).some(k => DOCUMENTS[k])) throw new Error(lastError);
      }
      const data = await backend().versions();
      const known = knownVersions();
      const changed = (data || [])
        .filter(r => DOCUMENTS[r.document_key])
        .filter(r => known[r.document_key] !== r.version || (MERGE_KEYS.has(r.document_key) && isEmptyPayload(read(r.document_key))))
        .map(r => r.document_key);
      if (changed.length) await pullDocs(changed);
      registrarSucesso();
      if (lastError) { lastError = ''; render(); }
    } catch (error) {
      registrarFalha();
      lastError = String(error?.message || error || 'Erro de sincronização');
      syncing = false; render();
      if (falhas === 1) toast(`${backend().nome}: ${lastError}`);
    } finally { checando = false; }
    if (modoPc()) { laçoAvisos(); return; }
    if (!realtimeOk && !emEspera() && Date.now() - ultimaInscricao > 10 * 60000) subscribe().catch(() => {});
  }

  // Envios automáticos em fila: dois pushDocs sobrepostos fazem read-modify-write
  // da mesma linha "settings" e o segundo regrava o campo do primeiro com o
  // valor antigo (perda de atualização em rede lenta).
  let fila = Promise.resolve();
  function enfileirar(keys) {
    fila = fila.then(() => (keys.length ? pushDocs(keys, true) : undefined)).catch(handle);
    return fila;
  }
  async function syncNow() {
    const keys = Object.keys(dirty()).filter(k => DOCUMENTS[k]);
    if (keys.length) await enfileirar(keys);
  }

  function markDirty(doc) {
    const d = dirty(); d[doc] = Date.now(); saveDirty(d);
    clearTimeout(timer);
    if (modoPc() && !pcCfg().pronto) { render(); return; } // só depois da carga inicial
    if (modoPc() && emEspera()) { render(); return; }       // PC fora do ar: fica salvo aqui; o ciclo reenvia
    // Envia TODAS as chaves sujas, não só a última: duas gravações seguidas
    // (ex.: lugares e depois visitas) cancelavam o timer anterior e a primeira
    // ficava presa em agenda_shared_dirty_v1 até alguém abrir o Jarvis.
    timer = setTimeout(() => enfileirar(Object.keys(dirty()).filter(k => DOCUMENTS[k])), 1400);
  }

  function patchStorage() {
    if (Storage.prototype.setItem.__agendaSharedPatched) return;
    function setItem(key, value) {
      const result = originalSetItem.call(this, key, value);
      if (this === localStorage && !internalWrite && LOCAL_TO_DOC.has(String(key))) markDirty(LOCAL_TO_DOC.get(String(key)));
      return result;
    }
    function removeItem(key) {
      const result = originalRemoveItem.call(this, key);
      if (this === localStorage && !internalWrite && LOCAL_TO_DOC.has(String(key))) markDirty(LOCAL_TO_DOC.get(String(key)));
      return result;
    }
    setItem.__agendaSharedPatched = true;
    Storage.prototype.setItem = setItem;
    Storage.prototype.removeItem = removeItem;
  }

  // Realtime só de "carimbos" (agenda_doc_stamps: documento + versão, preenchida
  // por gatilho no banco). Antes a inscrição era em agenda_documents e cada
  // mudança reenviava a lista inteira de tarefas (~1,2 MB) para cada aparelho;
  // agora chega um aviso de poucos bytes e o ciclo leve baixa só o que mudou.
  // Sem a tabela de carimbos, o canal falha e o ciclo de 60 s continua valendo.
  let ultimaInscricao = 0, avisoTimer = 0;
  async function subscribe() {
    const sb = await requireAccess();
    ultimaInscricao = Date.now();
    if (realtime) { try { await sb.removeChannel(realtime); } catch (_) {} realtime = null; }
    realtimeOk = false;
    realtime = sb.channel(`agenda-stamps-${ownerId()}`).on('postgres_changes', {
      event: '*', schema: 'public', table: 'agenda_doc_stamps', filter: `user_id=eq.${ownerId()}`
    }, payload => {
      const row = payload.new || {};
      if (!DOCUMENTS[row.document_key]) return;
      if (row.version != null && knownVersions()[row.document_key] === row.version) return; // o próprio envio
      clearTimeout(avisoTimer);
      avisoTimer = setTimeout(() => { checkVersions({ force: true }).catch(() => {}); }, 1200);
    }).subscribe(status => { realtimeOk = status === 'SUBSCRIBED'; });
  }

  // PC: aviso de mudança por long-poll (/api/aguardar segura a resposta até 25 s e
  // devolve só {document_key, version}). Roda só com a aba visível; ao esconder,
  // termina depois da espera atual. "boot" muda quando o servidor reinicia.
  let lpAtivo = false, lpSeq = -1, lpBoot = '', lpErros = 0;
  const dormir = ms => new Promise(r => setTimeout(r, ms));
  async function laçoAvisos() {
    if (lpAtivo || !modoPc() || !pcCfg().pronto || document.hidden) return;
    lpAtivo = true;
    try {
      while (modoPc() && pcCfg().pronto && !document.hidden) {
        try {
          const r = await pcFetch(`/api/aguardar?desde=${lpSeq}&boot=${encodeURIComponent(lpBoot)}`, { timeout: 45000 });
          const primeiro = lpSeq < 0;
          lpSeq = Number(r.seq); lpBoot = String(r.boot || ''); lpErros = 0; realtimeOk = true;
          const known = knownVersions();
          const novidade = (r.mudancas || []).some(m => DOCUMENTS[m.document_key] && known[m.document_key] !== m.version);
          if (novidade || (r.reiniciou && !primeiro)) {
            clearTimeout(avisoTimer);
            avisoTimer = setTimeout(() => { checkVersions({ force: true }).catch(() => {}); }, 800);
          }
        } catch (error) {
          realtimeOk = false;
          if (error && (error.status === 401 || error.status === 403)) { lastError = error.message; render(); break; }
          lpErros++;
          await dormir(Math.min(60000, 5000 * 2 ** Math.min(lpErros, 4)));
        }
      }
    } finally { lpAtivo = false; }
  }

  function toast(message) {
    let el = document.querySelector('.toast');
    if (!el) { el = document.createElement('div'); el.className = 'toast'; document.body.appendChild(el); }
    el.textContent = message; el.classList.add('show');
    clearTimeout(el.__t); el.__t = setTimeout(() => el.classList.remove('show'), 2800);
  }

  // PC fora do ar avisa uma vez só (até voltar); o resto continua salvo no aparelho.
  let avisouPcFora = false;
  function handle(error) {
    lastError = String(error?.message || error || 'Erro de sincronização'); syncing = false; render();
    if (modoPc() && !error?.status) { if (avisouPcFora) return; avisouPcFora = true; }
    toast(`${backend().nome}: ${lastError}`);
  }

  function ensureUI() {
    const actions = document.querySelector('.head-actions');
    if (!actions || document.getElementById(BUTTON_ID)) return;
    const button = document.createElement('button');
    button.id = BUTTON_ID; button.className = 'icon-btn'; button.type = 'button'; button.title = 'Sincronização';
    button.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M13.5 2 5 13h7l-1.5 9L19 11h-7z"/></svg><span id="supabaseStorageDot"></span>';
    button.addEventListener('click', openDialog); actions.insertBefore(button, actions.firstChild); render();
  }

  // ---------------------------------------------------------------- PC: parear, carga inicial, desconectar
  async function conectarPc(codigo, urlManual) {
    const manual = String(urlManual || '').trim().replace(/\/$/, '');
    if (manual && !/^https?:\/\//.test(manual)) throw new Error('Endereço do PC deve começar com https://');
    originalSetItem.call(localStorage, PC_KEY, JSON.stringify({ urlManual: manual || undefined, url: pcCfg().url }));
    const base = await descobrirUrlPc(true);
    if (!base) throw new Error('Não achei o endereço do PC. Confira se o servidor está ligado ou digite o endereço.');
    let r;
    const parear = b => fetch(`${b}/api/parear`, { method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ codigo }) });
    try { r = await parear(base); }
    catch (_) {
      // Rede que bloqueia o túnel (ex.: empresa): pareia pela ponte e fixa a ponte neste aparelho.
      if (manual || base === PC_PONTE) throw new Error('O PC não respondeu. Ele está ligado?');
      try { r = await parear(PC_PONTE); } catch (__) { throw new Error('O PC não respondeu (nem pelo túnel nem pela ponte). Ele está ligado?'); }
      originalSetItem.call(localStorage, PC_KEY, JSON.stringify({ ...pcCfg(), urlManual: PC_PONTE }));
    }
    const data = await r.json().catch(() => ({}));
    if (!r.ok || !data.token) throw new Error(r.status === 429 ? 'Muitas tentativas. Espere 10 minutos.' : 'Código inválido ou vencido. Gere outro no PC.');
    savePc({ token: data.token, dono: data.dono, usuario: data.usuario, aparelho: data.aparelho, donos: data.donos || [], pronto: false, conectadoEm: new Date().toISOString() });
    // Aparelho novo (nunca entrou no Supabase): a agenda passa a ser a do dono pareado.
    // Se já tinha agenda, não troca workspaceOwnerId (trocar apaga os dados locais em prepareBlankWorkspace).
    if (!cfg().workspaceOwnerId) saveCfg({ workspaceOwnerId: data.dono.user_id });
    return data;
  }

  const NOMES_DOC = { tasks: 'tarefas', notes: 'notas', rules: 'regras', training_logs: 'treinos', training_meta: 'treino (ajustes)', settings: 'ajustes e financeiro', trash: 'lixeira', history: 'histórico' };
  const dbKeyOf = k => (k === 'settings' || NESTED_IN_SETTINGS[k]) ? 'settings' : k;
  // Carga inicial: manda o que está neste aparelho. Tarefas e notas são MESCLADAS
  // com o que o PC já tiver (nada se perde). Qualquer outro documento que no PC
  // esteja numa versão maior do que a conhecida aqui só é substituído com confirmação.
  async function enviarTudoAoPc({ confirmar = msg => window.confirm(msg) } = {}) {
    if (!modoPc()) throw new Error('Conecte este aparelho ao PC primeiro.');
    const servidor = await pcBackend.versions();
    const known = knownVersions();
    const locais = Object.keys(DOCUMENTS).filter(k => !isEmptyPayload(read(k)));
    const conflitos = servidor.filter(r => !MERGE_KEYS.has(r.document_key) && Number(r.version) > Number(known[r.document_key] || 0)
      && locais.some(k => dbKeyOf(k) === r.document_key));
    let enviar = locais;
    if (conflitos.length) {
      const lista = conflitos.map(c => `${NOMES_DOC[c.document_key] || c.document_key} (versão ${c.version})`).join(', ');
      const ok = confirmar(`O PC já tem uma versão mais nova de: ${lista}.\n\nOK = substituir pelo que está neste aparelho.\nCancelar = manter o que está no PC para esses (o resto é enviado).\n\nTarefas e notas são sempre mescladas.`);
      if (!ok) { const pular = new Set(conflitos.map(c => c.document_key)); enviar = locais.filter(k => !pular.has(dbKeyOf(k))); }
    }
    const d = dirty(); enviar.forEach(k => { d[k] = Date.now(); }); saveDirty(d);
    savePc({ pronto: true });
    await pushDocs(enviar, true);
    await checkVersions({ force: true });
    laçoAvisos();
    return { enviados: enviar, conflitos: conflitos.map(c => c.document_key) };
  }
  async function baixarTudoDoPc({ confirmar = msg => window.confirm(msg) } = {}) {
    if (!modoPc()) throw new Error('Conecte este aparelho ao PC primeiro.');
    const servidor = await pcBackend.versions();
    if (!servidor.length) throw new Error('O PC ainda está vazio. Use "Enviar tudo deste aparelho ao PC".');
    if (!confirmar('Substituir os dados deste aparelho pelos que estão no PC?')) return false;
    savePc({ pronto: true });
    await pullAll();
    laçoAvisos();
    return true;
  }
  function desconectarPc() {
    localStorage.removeItem(PC_KEY);
    originalSetItem.call(localStorage, VERSIONS_KEY, '{}');
  }

  // Agenda de outra pessoa que deu acesso a este aparelho no PC (parceiro.js, mesada-sync.js).
  // Devolve linhas no formato do Supabase: [{user_id, document_key, payload}].
  async function lerDocsParceiro(keys) {
    const outros = (pcCfg().donos || []).filter(d => d && d.user_id && d.user_id !== ownerId());
    const linhas = [];
    for (const d of outros) {
      try {
        const r = await pcFetch(`/api/docs?dono=${encodeURIComponent(d.user_id)}&chaves=${keys.join(',')}`);
        (r.documentos || []).forEach(x => linhas.push({ user_id: d.user_id, document_key: x.document_key, payload: x.payload, updated_at: x.updated_at }));
      } catch (_) { /* sem acesso ou PC fora: segue */ }
    }
    return linhas;
  }

  function statusPc() {
    const p = pcCfg(), pend = Object.keys(dirty()).filter(k => DOCUMENTS[k]).length;
    if (!p.pronto) return 'Conectado ao PC. Falta a carga inicial: envie os dados deste aparelho (ou baixe os do PC).';
    if (syncing) return 'Sincronizando com o PC…';
    if (pcOnline === false || (lastError && !pcOnline)) return `PC fora do ar, salvando no aparelho${pend ? ` (${pend} documento${pend > 1 ? 's' : ''} esperando)` : ''}.`;
    if (lastError) return `Atenção: ${lastError}`;
    if (pend) return `Enviando ${pend} alteração${pend > 1 ? 'ões' : ''} ao PC…`;
    return 'Sincronizado com o PC.';
  }

  function openDialog() {
    let dialog = document.getElementById(DIALOG_ID);
    if (!dialog) {
      dialog = document.createElement('dialog'); dialog.id = DIALOG_ID;
      dialog.innerHTML = `<section class="modal"><style>#${DIALOG_ID} .pc-form{display:grid;gap:8px;margin:10px 0}#${DIALOG_ID} .pc-form input{min-height:40px;padding:8px 10px;font-size:16px;letter-spacing:.08em;text-transform:uppercase}#${DIALOG_ID} .pc-form input#pcUrlManual{letter-spacing:0;text-transform:none;font-size:13px}#${DIALOG_ID} .pc-info{font-size:12px;color:var(--muted)}#${DIALOG_ID} .supabase-grid{display:grid;gap:8px}#${DIALOG_ID} details summary{font-size:12px;color:var(--muted)}</style>
        <h3>Sincronização</h3><p id="sharedSyncStatus"></p><p class="pc-info" id="pcInfo"></p>
        <div id="pcConectar"><p class="pc-info">Conectar ao PC de casa: no PC rode <b>python agenda_servidor.py parear "nome do aparelho" --dono joao</b> e digite o código.</p>
          <form class="pc-form" id="pcForm"><input id="pcCodigo" autocomplete="one-time-code" autocapitalize="characters" spellcheck="false" placeholder="Código (ex.: K7M4-Q9TZ)" required>
          <details><summary>Endereço do PC (opcional)</summary><input id="pcUrlManual" inputmode="url" spellcheck="false" placeholder="https://…trycloudflare.com"></details>
          <button class="primary wide" type="submit">Conectar ao PC</button></form></div>
        <div class="supabase-grid" id="pcAcoes">
          <button class="primary wide" id="sharedSyncNow" type="button">Sincronizar agora</button>
          <button class="secondary wide" id="pcEnviarTudo" type="button">Enviar tudo deste aparelho ao PC</button>
          <button class="secondary wide" id="pcBaixarTudo" type="button">Baixar tudo do PC para este aparelho</button>
          <button class="secondary wide" id="pcDesconectar" type="button">Desconectar do PC (volta ao Supabase)</button>
          <button class="secondary wide" id="sharedAccess" type="button">Vincular usuário e e-mail</button>
        </div><div class="actions"><button class="secondary" id="sharedClose" type="button">Fechar</button></div></section>`;
      document.body.appendChild(dialog);
      const q = s => dialog.querySelector(s);
      const ocupado = async (fn, msg) => {
        q('#sharedSyncStatus').textContent = msg;
        try { await fn(); } catch (error) { handle(error); } finally { atualizar(); }
      };
      q('#sharedClose').onclick = () => dialog.close();
      q('#sharedSyncNow').onclick = () => ocupado(async () => {
        if (modoPc() && !pcCfg().pronto) throw new Error('Faça antes a carga inicial (enviar ou baixar).');
        await syncNow(); await checkVersions({ force: true });
      }, 'Sincronizando…');
      q('#sharedAccess').onclick = () => { dialog.close(); document.getElementById('agendaLoginOverlay')?.classList.add('open'); };
      q('#pcForm').onsubmit = event => {
        event.preventDefault();
        ocupado(async () => {
          await conectarPc(q('#pcCodigo').value, q('#pcUrlManual').value);
          q('#pcCodigo').value = '';
          toast('Aparelho conectado ao PC.');
          setTimeout(() => location.reload(), 700);
        }, 'Conectando ao PC…');
      };
      q('#pcEnviarTudo').onclick = () => ocupado(async () => {
        const r = await enviarTudoAoPc();
        toast(`Enviado ao PC: ${r.enviados.length} documento(s).`);
      }, 'Enviando tudo ao PC…');
      q('#pcBaixarTudo').onclick = () => ocupado(async () => { if (await baixarTudoDoPc()) toast('Dados do PC baixados.'); }, 'Baixando do PC…');
      q('#pcDesconectar').onclick = () => {
        if (!window.confirm('Desconectar este aparelho do PC? Os dados continuam neste aparelho.')) return;
        desconectarPc(); location.reload();
      };
    }
    function atualizar() {
      const c = cfg(), p = pcCfg(), q = s => dialog.querySelector(s);
      const pc = modoPc();
      q('#pcConectar').hidden = pc;
      ['#pcEnviarTudo', '#pcBaixarTudo', '#pcDesconectar'].forEach(s => { q(s).hidden = !pc; });
      q('#sharedAccess').hidden = pc;
      q('#sharedSyncNow').hidden = pc ? !p.pronto : false;
      q('#sharedSyncStatus').textContent = pc ? statusPc() : session?.user && c.workspaceOwnerId
        ? `Conectado à agenda de ${c.username || 'usuário'}. Última sincronização: ${c.lastSyncAt ? new Date(c.lastSyncAt).toLocaleString('pt-BR') : 'ainda não realizada'}.`
        : 'Este aparelho ainda precisa ser vinculado usando usuário e e-mail.';
      q('#pcInfo').textContent = pc
        ? `${p.aparelho?.nome || 'Aparelho'} · agenda de ${p.dono?.nome || '?'}${p.usuario && p.usuario.nome !== p.dono?.nome ? ` (como ${p.usuario.nome})` : ''} · última sincronização: ${c.lastSyncAt ? new Date(c.lastSyncAt).toLocaleString('pt-BR') : 'ainda não'}`
        : '';
    }
    dialog.__atualizar = atualizar;
    atualizar();
    if (!dialog.open) dialog.showModal();
  }

  function render(message = '') {
    const dialog = document.getElementById(DIALOG_ID);
    if (dialog && dialog.open && dialog.__atualizar && !message) { try { dialog.__atualizar(); } catch (_) {} }
    const dot = document.getElementById(DOT_ID);
    if (!dot) return;
    if (modoPc()) {
      const fora = pcOnline === false;
      dot.className = syncing ? 'syncing' : (lastError || fora || !pcCfg().pronto) ? 'error' : 'online';
      dot.title = message || (pcCfg().pronto ? statusPc() : 'PC: falta a carga inicial');
      return;
    }
    dot.className = syncing ? 'syncing' : lastError ? 'error' : session?.user && cfg().workspaceOwnerId ? 'online' : '';
    dot.title = message || lastError || (session?.user && cfg().workspaceOwnerId ? 'Agenda sincronizada' : 'Vincule este aparelho');
  }

  // Rede/realtime do iOS cai silenciosamente quando o app fica em segundo
  // plano. Sem isso, o dispositivo podia ficar horas com dados desatualizados
  // e, ao voltar, um push automático (markDirty) sobrescrevia o servidor com
  // esse estado velho. Ao voltar ao primeiro plano faz a checagem leve de
  // versão (e reconecta o realtime se caiu); a cada 60 s, só com a aba visível.
  function resyncIfLinked() {
    if (!realtimeOk) ultimaInscricao = 0; // voltou do segundo plano: pode reinscrever já
    checkVersions({ force: true }).catch(() => {});
  }

  // Modo PC: nada de Supabase para os documentos. Pendência local sobe primeiro
  // (mesclando), depois baixa só o que mudou; sem carga inicial, só avisa.
  async function bootPc() {
    if (!pcCfg().pronto) {
      render();
      setTimeout(() => { try { openDialog(); } catch (_) {} }, 900);
      return;
    }
    try {
      pcFetch('/api/eu').then(eu => savePc({ donos: eu.donos || [], dono: eu.dono, usuario: eu.usuario })).catch(() => {});
      if (!Object.keys(knownVersions()).length && !Object.keys(dirty()).some(k => DOCUMENTS[k])) await pullAll();
      else await checkVersions({ force: true });
    } catch (error) { registrarFalha(); handle(error); }
    laçoAvisos();
  }

  // Link de um clique: .../agenda-iphone/#parear=ABCD-EFGH conecta este aparelho ao PC e baixa a agenda.
  async function parearPeloLink() {
    const m = /(?:^#|&)parear=([A-Z0-9]{4}-?[A-Z0-9]{4})/i.exec(location.hash || '');
    if (!m) return false;
    history.replaceState(null, '', location.pathname + location.search);
    if (modoPc() && pcCfg().pronto) { toast('Este aparelho já está conectado ao PC.'); return false; }
    try {
      toast('Conectando ao PC…');
      await conectarPc(m[1].toUpperCase(), '');
      const servidor = await pcBackend.versions();
      savePc({ pronto: true });
      if (servidor.length) await pullAll();
      toast('Conectado ao PC e agenda baixada.');
      setTimeout(() => location.reload(), 900);
      return true;
    } catch (error) { toast(error.message || String(error)); return false; }
  }

  async function boot() {
    patchStorage(); ensureUI();
    if (typeof location !== 'undefined' && /parear=/i.test(location.hash || '') && await parearPeloLink()) return;
    new MutationObserver(ensureUI).observe(document.body, { childList: true, subtree: true });
    document.addEventListener('visibilitychange', () => { if (!document.hidden) resyncIfLinked(); });
    window.addEventListener('online', resyncIfLinked);
    setInterval(() => { checkVersions().catch(() => {}); }, 60000);
    if (modoPc()) return bootPc();
    try {
      await getClient();
      if (session?.user && cfg().workspaceOwnerId) {
        // Envio pendente de outra sessão: mantém o comportamento antigo (a nuvem
        // vence). Sem pendência e com versões conhecidas: só o que mudou.
        const pendente = Object.keys(dirty()).some(k => DOCUMENTS[k]);
        if (pendente || !Object.keys(knownVersions()).length) await pullAll();
        else await checkVersions({ force: true });
        await subscribe();
      }
    } catch (error) { registrarFalha(); handle(error); }
  }

  // getAccessToken: token da sessão atual (renovado pelo cliente se expirou), para
  // chamar Edge Functions protegidas como a jarvis-claude.
  const getAccessToken = async () => {
    try { const sb = await getClient(); const r = await sb.auth.getSession(); return r?.data?.session?.access_token || null; }
    catch (_) { return null; }
  };
  const getUser = () => modoPc() ? (pcCfg().usuario ? { id: pcCfg().usuario.user_id, nome: pcCfg().usuario.nome } : null) : (session?.user || null);
  window.SupabaseAgenda = {
    getConfig: cfg, openDialog, openPcDialog: openDialog, pushAll: () => pushDocs(), pullAll: () => checkVersions({ force: true }), pullFull: pullAll,
    pushDirty: syncNow, syncNow, getUser, getAccessToken,
    // servidor no PC
    modoPc, conectarPc, enviarTudoAoPc, baixarTudoDoPc, desconectarPc, lerDocsParceiro, statusPc,
    pcFetch: (caminho, opcoes) => pcFetch(caminho, opcoes)   // outras telas falam com o servidor do PC (ex.: chat do Jarvis)
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
})();
