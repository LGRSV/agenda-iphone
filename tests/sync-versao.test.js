/* Sincronização leve: o ciclo só pergunta a versão e baixa o que mudou; aba
   escondida não sincroniza; falha (ex.: 402 de cota) espera cada vez mais.
   Roda: node tests/sync-versao.test.js (sem dependências) */
'use strict';
const fs = require('fs'), path = require('path'), assert = require('assert'), { pathToFileURL } = require('url');

// ---- servidor falso ----
const server = {
  tasks: { payload: [{ id: 'a', text: 'Tarefa A' }], version: 5 },
  notes: { payload: { a: { texto: 'n' } }, version: 3 },
  trash: { payload: [{ at: 1, task: { id: 'z' } }], version: 2 },
  settings: { payload: { tema: 'noite' }, version: 9 }
};
const log = [];          // cada consulta feita: { cols, keys }
let falhar = null;       // mensagem de erro a devolver (simula 402)
let stampHandler = null, subscribeStatus = 'SUBSCRIBED';

function query(table) {
  const q = { table, cols: '', keys: null, upsertRow: null };
  const api = {
    select(cols) { q.cols = cols; return api; },
    eq() { return api; },
    in(_c, keys) { q.keys = keys; return api; },
    upsert(row) { q.upsertRow = row; return api; },
    maybeSingle() { q.single = true; return api; },
    then(res, rej) {
      log.push({ cols: q.cols, keys: q.keys, upsert: !!q.upsertRow });
      if (falhar) return Promise.resolve({ data: null, error: { message: falhar } }).then(res, rej);
      if (q.upsertRow) {
        const d = server[q.upsertRow.document_key] || (server[q.upsertRow.document_key] = { version: 0 });
        d.payload = q.upsertRow.payload; d.version++;
        return Promise.resolve({ data: [{ version: d.version }], error: null }).then(res, rej);
      }
      let rows = Object.entries(server).map(([document_key, d]) => ({ document_key, payload: d.payload, version: d.version }));
      if (q.keys) rows = rows.filter(r => q.keys.includes(r.document_key));
      if (q.single) return Promise.resolve({ data: rows.find(r => r) ? { payload: rows[0].payload } : null, error: null }).then(res, rej);
      if (!q.cols.includes('payload')) rows = rows.map(({ document_key, version }) => ({ document_key, version }));
      return Promise.resolve({ data: rows, error: null }).then(res, rej);
    }
  };
  return api;
}
const mockDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'sync-versao-'));
const mockFile = path.join(mockDir, 'supabase-mock.mjs');
fs.writeFileSync(mockFile, 'export const createClient = (...a) => globalThis.__mockClient(...a);');
globalThis.__mockClient = () => ({
  auth: {
    getSession: async () => ({ data: { session: { user: { id: 'dono' }, access_token: 't' } }, error: null }),
    onAuthStateChange() {}
  },
  from: query,
  channel() {
    const ch = { on(_t, _f, cb) { stampHandler = cb; return ch; }, subscribe(cb) { cb(subscribeStatus); return ch; } };
    return ch;
  },
  removeChannel: async () => {}
});

// ---- navegador falso ----
class Storage {
  constructor() { this.m = new Map(); }
  getItem(k) { return this.m.has(k) ? this.m.get(k) : null; }
  setItem(k, v) { this.m.set(k, String(v)); }
  removeItem(k) { this.m.delete(k); }
}
globalThis.Storage = Storage;
globalThis.localStorage = new Storage();
let agora = 1800000000000;
Date.now = () => agora;
const intervalos = [];
globalThis.setInterval = fn => { intervalos.push(fn); return intervalos.length; };
const docListeners = {};
globalThis.document = {
  readyState: 'complete', hidden: false, body: {},
  addEventListener(ev, fn) { (docListeners[ev] = docListeners[ev] || []).push(fn); },
  querySelector: () => null, getElementById: () => null,
  createElement: () => ({ classList: { add() {}, remove() {} }, appendChild() {} })
};
document.body.appendChild = () => {};
globalThis.MutationObserver = class { observe() {} };
globalThis.window = globalThis;
globalThis.addEventListener = () => {};
globalThis.dispatchEvent = () => {};
globalThis.CustomEvent = class { constructor(t, o) { this.type = t; this.detail = o && o.detail; } };
localStorage.setItem('agenda_supabase_config_v1', JSON.stringify({ url: 'https://x.supabase.co', publishableKey: 'pk', workspaceOwnerId: 'dono', deviceId: 'eu' }));

let src = fs.readFileSync(path.join(__dirname, '..', 'supabase-shared-storage.js'), 'utf8');
src = src.replace('https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm', pathToFileURL(mockFile).href);
const espera = () => new Promise(r => setImmediate(r));
const flush = async () => { for (let i = 0; i < 20; i++) await espera(); };
const tick = async () => { intervalos.forEach(f => f()); await flush(); };
const payloadQueries = () => log.filter(l => l.cols.includes('payload') && !l.upsert);
const versionQueries = () => log.filter(l => l.cols === 'document_key,version');

(async () => {
  new Function(src)();
  await flush();

  // 1) primeira abertura, sem versões conhecidas: baixa tudo uma vez
  assert.strictEqual(payloadQueries().length, 1, 'boot deveria baixar tudo uma vez');
  assert.strictEqual(payloadQueries()[0].keys, null);
  assert.deepStrictEqual(JSON.parse(localStorage.getItem('agenda_lagares_v3')), server.tasks.payload);
  const vers = JSON.parse(localStorage.getItem('agenda_shared_versions_v1'));
  assert.deepStrictEqual(vers, { owner: 'dono', v: { tasks: 5, notes: 3, trash: 2, settings: 9 } });

  // 2) ciclo sem mudança: só pergunta a versão
  log.length = 0;
  await tick();
  assert.strictEqual(versionQueries().length, 1);
  assert.strictEqual(payloadQueries().length, 0, 'sem mudança não pode baixar payload');

  // 3) outra pessoa mudou as tarefas: baixa só tasks
  server.tasks = { payload: [{ id: 'a', text: 'Tarefa A' }, { id: 'b', text: 'B' }], version: 6 };
  log.length = 0;
  await tick();
  assert.strictEqual(payloadQueries().length, 1);
  assert.deepStrictEqual(payloadQueries()[0].keys, ['tasks']);
  assert.strictEqual(JSON.parse(localStorage.getItem('agenda_lagares_v3')).length, 2);

  // 4) aba em segundo plano: nada; ao voltar, checa
  document.hidden = true; log.length = 0;
  await tick();
  assert.strictEqual(log.length, 0, 'aba escondida não pode consultar');
  document.hidden = false;
  docListeners.visibilitychange.forEach(f => f());
  await flush();
  assert.strictEqual(versionQueries().length, 1, 'ao voltar deve checar');

  // 5) realtime: aviso do próprio envio é ignorado; aviso novo dispara checagem
  stampHandler({ new: { document_key: 'tasks', version: 6 } });
  // 6) envio local grava a versão nova e o ciclo não baixa de volta
  log.length = 0;
  localStorage.setItem('agenda_lagares_v3', JSON.stringify([{ id: 'a', text: 'Tarefa A' }, { id: 'b', text: 'B' }, { id: 'c', text: 'C', syncRev: 1 }]));
  await window.SupabaseAgenda.syncNow();
  await flush();
  assert.strictEqual(server.tasks.version, 7);
  assert.strictEqual(JSON.parse(localStorage.getItem('agenda_shared_versions_v1')).v.tasks, 7);
  log.length = 0;
  await tick();
  assert.strictEqual(payloadQueries().length, 0, 'não deve rebaixar o que acabou de enviar');

  // 7) 402: falha, espera crescente, sem laço de tentativas
  falhar = 'Service for this project is restricted due to the following violations: exceed_egress_quota.';
  log.length = 0;
  await tick();                       // falha 1 -> espera 1 min
  assert.strictEqual(log.length, 1);
  await tick(); await tick();         // ainda na espera
  assert.strictEqual(log.length, 1, 'não pode repetir durante a espera');
  agora += 61000; await tick();       // falha 2 -> espera 2 min
  assert.strictEqual(log.length, 2);
  agora += 61000; await tick();
  assert.strictEqual(log.length, 2, 'segunda espera deve ser de 2 min');
  agora += 61000; await tick();       // falha 3 -> espera 4 min
  assert.strictEqual(log.length, 3);
  agora += 3 * 60000; await tick();
  assert.strictEqual(log.length, 3, 'terceira espera deve ser de 4 min');
  // volta o serviço: próxima tentativa depois da espera funciona e zera
  falhar = null;
  agora += 61000 + 1; await tick();
  assert.strictEqual(versionQueries().length, 4);
  await tick();
  assert.strictEqual(versionQueries().length, 5, 'depois do sucesso volta ao ciclo normal');

  // 8) troca de dono da agenda: versões antigas não valem
  localStorage.setItem('agenda_supabase_config_v1', JSON.stringify({ url: 'https://x.supabase.co', publishableKey: 'pk', workspaceOwnerId: 'outro', deviceId: 'eu' }));
  log.length = 0;
  await tick();
  assert.strictEqual(payloadQueries().length, 1);
  assert.strictEqual(payloadQueries()[0].keys.length, 4, 'outro dono: baixa tudo');

  fs.rmSync(mockDir, { recursive: true, force: true });
  console.log('ok: sincronização por versão');
})().catch(e => { console.error(e); process.exit(1); });
