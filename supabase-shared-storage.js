/* Sincronização compartilhada da Agenda Lagares — usuário + e-mail, sem senha. */
(() => {
  'use strict';

  const MODULE_URL = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';
  const CONFIG_KEY = 'agenda_supabase_config_v1';
  const DIRTY_KEY = 'agenda_shared_dirty_v1';
  const BUTTON_ID = 'supabaseStorageBtn';
  const DIALOG_ID = 'supabaseStorageDialog';
  const DOT_ID = 'supabaseStorageDot';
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
  const knownVersions = () => {
    const v = json(localStorage.getItem(VERSIONS_KEY) || '{}', {});
    return v && v.owner === ownerId() && v.v && typeof v.v === 'object' ? v.v : {};
  };
  const saveVersions = patch => originalSetItem.call(localStorage, VERSIONS_KEY, JSON.stringify({ owner: ownerId(), v: { ...knownVersions(), ...patch } }));
  // Falhas seguidas (ex.: 402 de cota, sem rede) aumentam a espera entre as
  // tentativas automáticas: 1, 2, 4, 8, 16 e no máximo 30 min. Sucesso zera.
  const BACKOFF_MIN = 60000, BACKOFF_MAX = 30 * 60000;
  let falhas = 0, esperaAte = 0;
  const emEspera = () => Date.now() < esperaAte;
  const registrarFalha = () => { falhas++; esperaAte = Date.now() + Math.min(BACKOFF_MAX, BACKOFF_MIN * 2 ** (falhas - 1)); };
  const registrarSucesso = () => { falhas = 0; esperaAte = 0; };

  const json = (value, fallback) => { try { const v = JSON.parse(value); return v == null ? fallback : v; } catch (_) { return fallback; } };
  const cfg = () => json(localStorage.getItem(CONFIG_KEY) || '{}', {});
  const saveCfg = patch => originalSetItem.call(localStorage, CONFIG_KEY, JSON.stringify({ ...cfg(), ...patch }));
  const ownerId = () => String(cfg().workspaceOwnerId || session?.user?.id || '');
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
  async function serverPayload(sb, key) {
    const { data, error } = await sb.from('agenda_documents')
      .select('payload').eq('user_id', ownerId()).eq('document_key', key).maybeSingle();
    if (error) throw error;
    return data ? data.payload : undefined;
  }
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
  async function reconcileForPush(sb, key, localPayload) {
    try {
      const server = await serverPayload(sb, key);
      if (server == null) return localPayload;
      if (key === 'tasks' && Array.isArray(localPayload)) {
        let serverTrash = [];
        try { serverTrash = await serverPayload(sb, 'trash'); } catch (_) { /* sem a lixeira do servidor, usa só a local */ }
        return mergeTasks(localPayload, server, tombstones(serverTrash));
      }
      if (key === 'notes' && server && typeof server === 'object' && !Array.isArray(server) && localPayload && typeof localPayload === 'object' && !Array.isArray(localPayload)) return mergeNotes(localPayload, server);
    } catch (_) { /* em caso de falha, envia o local mesmo (comportamento antigo) */ }
    return localPayload;
  }

  async function pushDocs(keys = Object.keys(DOCUMENTS), silent = false) {
    const sb = await requireAccess();
    syncing = true; render('Enviando…');
    const pushed = [];
    let recovered = false;
    try {
      for (const key of keys) {
        let payload = read(key);
        if (isSuspiciouslyEmpty(key, payload)) { recovered = true; continue; }
        // Lugares/visitas carimbados por outra conta (troca de conta no mesmo
        // aparelho com pendência antiga): nunca sobem para a conta atual.
        if (NESTED_IN_SETTINGS[key] && payload && typeof payload === 'object' && payload.owner != null && String(payload.owner) !== ownerId()) {
          const d = dirty(); delete d[key]; saveDirty(d); continue;
        }
        if (MERGE_KEYS.has(key)) {
          const merged = await reconcileForPush(sb, key, payload);
          if (JSON.stringify(merged) !== JSON.stringify(payload)) { write(key, merged); notifySync(key); }
          payload = merged;
        }
        let dbKey = key;
        let dbPayload = payload;
        if (key === 'settings' || NESTED_IN_SETTINGS[key]) {
          const current = await serverPayload(sb, 'settings');
          const base = current && typeof current === 'object' && !Array.isArray(current) ? current : {};
          dbKey = 'settings';
          // rotas: mescla por dia e por aparelho com o que já está no servidor, para
          // um aparelho com cópia velha não apagar o dia gravado por outro. Sem o
          // rotas.js nesta página, não envia (fica pendente até a agenda abrir).
          if (key === 'rotas') {
            const mesclar = window.AgendaRotas && window.AgendaRotas.mesclar;
            if (typeof mesclar !== 'function') continue;
            const merged = mesclar(payload, base.rotas);
            if (JSON.stringify(merged) !== JSON.stringify(payload)) { write(key, merged); notifySync(key); }
            payload = merged;
          }
          dbPayload = NESTED_IN_SETTINGS[key]
            ? { ...base, [NESTED_IN_SETTINGS[key]]: payload }
            : { ...base, ...(payload && typeof payload === 'object' ? payload : {}) };
        }
        const { data: up, error } = await sb.from('agenda_documents').upsert({
          user_id: ownerId(), document_key: dbKey, payload: dbPayload, device_id: deviceId()
        }, { onConflict: 'user_id,document_key' }).select('version');
        if (error) throw error;
        // Depois do envio o servidor tem exatamente a cópia local, então a nova
        // versão já é "conhecida" e o próximo ciclo não baixa de volta. Exceção:
        // settings, que pode trazer campos gravados por outro aparelho (base
        // acima) — esse fica para o ciclo baixar.
        const novaVersao = Array.isArray(up) && up[0] ? up[0].version : null;
        if (dbKey !== 'settings' && novaVersao != null) saveVersions({ [dbKey]: novaVersao });
        pushed.push(key);
      }
      const d = dirty(); pushed.forEach(k => delete d[k]); saveDirty(d);
      if (pushed.length) saveCfg({ lastSyncAt: new Date().toISOString() });
      if (!silent && pushed.length) toast('Agenda enviada ao Supabase.');
      if (recovered) { toast('Dados locais vazios detectados — restaurando da nuvem em vez de apagar.'); pullAll().catch(() => {}); }
      lastError = '';
    } finally { syncing = false; render(); }
  }

  // Baixa a agenda inteira (keys = null) ou só os documentos indicados.
  async function pullDocs(keys = null) {
    const sb = await requireAccess();
    syncing = true; render('Baixando…');
    try {
      let query = sb.from('agenda_documents').select('document_key,payload,version').eq('user_id', ownerId());
      if (keys) query = query.in('document_key', keys);
      const { data, error } = await query;
      if (error) throw error;
      let changed = false;
      for (const row of data || []) {
        if (!DOCUMENTS[row.document_key]) continue;
        if (row.document_key === 'settings' && row.payload && typeof row.payload === 'object') {
          for (const [virtualDoc, field] of Object.entries(NESTED_IN_SETTINGS)) {
            if (!Object.prototype.hasOwnProperty.call(row.payload, field)) continue;
            if (JSON.stringify(read(virtualDoc)) !== JSON.stringify(row.payload[field])) {
              write(virtualDoc, row.payload[field]); changed = true;
            }
          }
        }
        const before = JSON.stringify(read(row.document_key));
        const after = JSON.stringify(row.payload ?? DOCUMENTS[row.document_key][1]);
        if (before !== after) { write(row.document_key, row.payload); changed = true; }
      }
      const vers = {};
      for (const row of data || []) if (row.version != null) vers[row.document_key] = row.version;
      if (keys) saveVersions(vers);
      else originalSetItem.call(localStorage, VERSIONS_KEY, JSON.stringify({ owner: ownerId(), v: vers }));
      if (keys) { const d = dirty(); keys.forEach(k => delete d[k]); saveDirty(d); }
      else saveDirty({});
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
    if (checando || syncing || !session?.user || !ownerId() || document.hidden) return;
    if (!force && emEspera()) return;
    if (Object.keys(dirty()).some(k => DOCUMENTS[k])) return;
    checando = true;
    try {
      const sb = await requireAccess();
      const { data, error } = await sb.from('agenda_documents').select('document_key,version').eq('user_id', ownerId());
      if (error) throw error;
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
      if (falhas === 1) toast(`Supabase: ${lastError}`);
    } finally { checando = false; }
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

  function toast(message) {
    let el = document.querySelector('.toast');
    if (!el) { el = document.createElement('div'); el.className = 'toast'; document.body.appendChild(el); }
    el.textContent = message; el.classList.add('show');
    clearTimeout(el.__t); el.__t = setTimeout(() => el.classList.remove('show'), 2800);
  }

  function handle(error) { lastError = String(error?.message || error || 'Erro de sincronização'); syncing = false; render(); toast(`Supabase: ${lastError}`); }

  function ensureUI() {
    const actions = document.querySelector('.head-actions');
    if (!actions || document.getElementById(BUTTON_ID)) return;
    const button = document.createElement('button');
    button.id = BUTTON_ID; button.className = 'icon-btn'; button.type = 'button'; button.title = 'Sincronização';
    button.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M13.5 2 5 13h7l-1.5 9L19 11h-7z"/></svg><span id="supabaseStorageDot"></span>';
    button.addEventListener('click', openDialog); actions.insertBefore(button, actions.firstChild); render();
  }

  function openDialog() {
    let dialog = document.getElementById(DIALOG_ID);
    if (!dialog) {
      dialog = document.createElement('dialog'); dialog.id = DIALOG_ID;
      dialog.innerHTML = `<section class="modal"><h3>Sincronização</h3><p id="sharedSyncStatus"></p><div class="supabase-grid"><button class="primary wide" id="sharedSyncNow" type="button">Sincronizar agora</button><button class="secondary wide" id="sharedAccess" type="button">Vincular usuário e e-mail</button></div><div class="actions"><button class="secondary" id="sharedClose" type="button">Fechar</button></div></section>`;
      document.body.appendChild(dialog);
      dialog.querySelector('#sharedClose').onclick = () => dialog.close();
      dialog.querySelector('#sharedSyncNow').onclick = () => syncNow().catch(handle);
      dialog.querySelector('#sharedAccess').onclick = () => { dialog.close(); document.getElementById('agendaLoginOverlay')?.classList.add('open'); };
    }
    const c = cfg();
    dialog.querySelector('#sharedSyncStatus').textContent = session?.user && c.workspaceOwnerId
      ? `Conectado à agenda de ${c.username || 'usuário'}. Última sincronização: ${c.lastSyncAt ? new Date(c.lastSyncAt).toLocaleString('pt-BR') : 'ainda não realizada'}.`
      : 'Este aparelho ainda precisa ser vinculado usando usuário e e-mail.';
    if (!dialog.open) dialog.showModal();
  }

  function render(message = '') {
    const dot = document.getElementById(DOT_ID);
    if (!dot) return;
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

  async function boot() {
    patchStorage(); ensureUI();
    new MutationObserver(ensureUI).observe(document.body, { childList: true, subtree: true });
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
    document.addEventListener('visibilitychange', () => { if (!document.hidden) resyncIfLinked(); });
    window.addEventListener('online', resyncIfLinked);
    setInterval(() => { checkVersions().catch(() => {}); }, 60000);
  }

  // getAccessToken: token da sessão atual (renovado pelo cliente se expirou), para
  // chamar Edge Functions protegidas como a jarvis-claude.
  const getAccessToken = async () => {
    try { const sb = await getClient(); const r = await sb.auth.getSession(); return r?.data?.session?.access_token || null; }
    catch (_) { return null; }
  };
  window.SupabaseAgenda = { getConfig: cfg, openDialog, pushAll: () => pushDocs(), pullAll: () => checkVersions({ force: true }), pullFull: pullAll, pushDirty: syncNow, syncNow, getUser: () => session?.user || null, getAccessToken };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
})();
