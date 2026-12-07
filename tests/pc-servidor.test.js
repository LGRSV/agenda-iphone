/* Backend "pc" da sincronização (servidor no PC de casa, 06/12/2026): sem
   Supabase, carga inicial sem sobrescrever o PC sem confirmar, offline salva no
   aparelho e sobe depois, 409 mescla de novo, aviso de mudança baixa só o que mudou,
   URL do túnel trocada é achada de novo pelo servidor-pc.json.
   Roda: node tests/pc-servidor.test.js (sem dependências) */
'use strict';
const fs = require('fs'), path = require('path'), assert = require('assert');

// ---- servidor do PC falso (mesma API do ~/agenda-servidor) ----
const srv = { docs: {}, seq: 0, boot: 'b1', fora: false, conflitoUmaVez: null, mudancas: [], token: 'pc_tok' };
let urlPublicada = 'https://um.trycloudflare.com';
const urlsVivas = new Set(['https://um.trycloudflare.com']);
const chamadas = [];
const resp = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const vazio = p => Array.isArray(p) ? !p.length : (p && typeof p === 'object' ? !Object.keys(p).length : true);
globalThis.fetch = async (url, opts = {}) => {
  url = String(url);
  if (url.startsWith('./servidor-pc.json')) { chamadas.push('json'); return resp(200, { url: urlPublicada }); }
  const u = new URL(url), base = u.origin, m = opts.method || 'GET';
  chamadas.push(`${m} ${u.pathname}${u.search}`);
  if (srv.fora || !urlsVivas.has(base)) throw new TypeError('Failed to fetch');
  if (u.pathname === '/api/parear') {
    const { codigo } = JSON.parse(opts.body);
    if (codigo !== 'K7M4-Q9TZ') return resp(401, { erro: 'codigo_invalido_ou_vencido' });
    return resp(200, { token: srv.token, aparelho: { id: 1, nome: 'iPhone' }, dono: { nome: 'joao', user_id: 'dono' }, usuario: { nome: 'joao', user_id: 'dono' }, donos: [{ nome: 'joao', user_id: 'dono', modo: 'rw' }, { nome: 'ana', user_id: 'ana-id', modo: 'r' }] });
  }
  if ((opts.headers || {}).Authorization !== `Bearer ${srv.token}`) return resp(401, { erro: 'nao_autorizado' });
  const lista = () => Object.entries(srv.docs).map(([document_key, d]) => ({ document_key, payload: d.payload, version: d.version }));
  if (u.pathname === '/api/eu') return resp(200, { donos: [{ nome: 'joao', user_id: 'dono', modo: 'rw' }, { nome: 'ana', user_id: 'ana-id', modo: 'r' }], dono: { nome: 'joao', user_id: 'dono' }, usuario: { nome: 'joao', user_id: 'dono' } });
  if (u.pathname === '/api/versoes') return resp(200, { documentos: lista().map(({ document_key, version }) => ({ document_key, version })) });
  if (u.pathname === '/api/docs' && m === 'GET') {
    if (u.searchParams.get('dono') === 'ana-id') return resp(200, { documentos: [{ document_key: 'tasks', payload: [{ id: 'da-ana', text: 'Mesada', done: true }] }] });
    const ch = u.searchParams.get('chaves');
    return resp(200, { documentos: ch ? lista().filter(r => ch.split(',').includes(r.document_key)) : lista() });
  }
  const mDoc = u.pathname.match(/^\/api\/docs\/(\w+)$/);
  if (mDoc && m === 'GET') { const d = srv.docs[mDoc[1]]; return d ? resp(200, { document_key: mDoc[1], ...d }) : resp(404, { erro: 'nao_existe', version: 0 }); }
  if (mDoc && m === 'PUT') {
    const key = mDoc[1], body = JSON.parse(opts.body), atual = srv.docs[key];
    const v = atual ? atual.version : 0;
    if (srv.conflitoUmaVez === key) {     // o Jarvis grava no meio do envio
      srv.conflitoUmaVez = null;
      srv.docs[key] = { payload: [...(atual ? atual.payload : []), { id: 'jarvis-2', text: 'Do Jarvis no meio', syncRev: 5 }], version: v + 1 };
      return resp(409, { erro: 'versao_mudou', version: v + 1 });
    }
    if (body.base_version != null && body.base_version !== v) return resp(409, { erro: 'versao_mudou', version: v });
    if (atual && vazio(body.payload) && !vazio(atual.payload)) return resp(422, { erro: 'payload_vazio' });
    srv.docs[key] = { payload: body.payload, version: v + 1, device: body.device_id };
    srv.seq++;
    return resp(200, { document_key: key, version: v + 1 });
  }
  if (u.pathname === '/api/aguardar') {
    const desde = Number(u.searchParams.get('desde'));
    if (desde < 0) return resp(200, { seq: srv.seq, boot: srv.boot, mudancas: [] });
    await new Promise(r => setTimeout(r, 5));
    const muds = srv.mudancas.splice(0);
    return resp(200, { seq: srv.seq, boot: srv.boot, mudancas: muds });
  }
  return resp(404, {});
};

// ---- navegador falso ----
class Storage {
  constructor() { this.m = new Map(); }
  getItem(k) { return this.m.has(k) ? this.m.get(k) : null; }
  setItem(k, v) { this.m.set(k, String(v)); }
  removeItem(k) { this.m.delete(k); }
}
globalThis.Storage = Storage;
globalThis.localStorage = new Storage();
const intervalos = [];
globalThis.setInterval = fn => { intervalos.push(fn); return intervalos.length; };
const realSetTimeout = setTimeout;
globalThis.document = {
  readyState: 'complete', hidden: false, body: { appendChild() {} },
  addEventListener() {}, querySelector: () => null, getElementById: () => null,
  createElement: () => ({ classList: { add() {}, remove() {} }, appendChild() {}, querySelector: () => null })
};
globalThis.MutationObserver = class { observe() {} };
globalThis.window = globalThis;
globalThis.addEventListener = () => {};
const eventos = [];
globalThis.dispatchEvent = e => eventos.push(e.detail && e.detail.documentKey);
globalThis.CustomEvent = class { constructor(t, o) { this.type = t; this.detail = o && o.detail; } };
let respostaConfirm = true; const perguntas = [];
globalThis.confirm = msg => { perguntas.push(msg); return respostaConfirm; };
globalThis.location = { reload() {} };

// Dados reais deste aparelho (o que está no localStorage do iPhone).
localStorage.setItem('agenda_supabase_config_v1', JSON.stringify({ url: 'https://x.supabase.co', publishableKey: 'pk', workspaceOwnerId: 'dono', deviceId: 'iphone', lastSyncAt: '2026-12-01T00:00:00Z' }));
localStorage.setItem('agenda_lagares_v3', JSON.stringify([{ id: 'a', text: 'Tarefa A', syncRev: 1 }, { id: 'b', text: 'Tarefa B', syncRev: 1 }]));
localStorage.setItem('agenda_notas_v1', JSON.stringify({ a: { detail: 'nota' } }));
localStorage.setItem('agenda_lagares_rules_v1', JSON.stringify([{ id: 'r1' }]));
localStorage.setItem('agenda_lagares_config_v1', JSON.stringify({ tema: 'aparelho' }));
localStorage.setItem('agenda_lixeira_v1', JSON.stringify([]));

// O PC já tem uma tarefa criada pelo Jarvis e ajustes mais novos.
srv.docs.tasks = { payload: [{ id: 'jarvis-1', text: 'Do Jarvis', syncRev: 2 }], version: 1 };
srv.docs.settings = { payload: { tema: 'pc', accounts: { mp: 10 } }, version: 3 };

let src = fs.readFileSync(path.join(__dirname, '..', 'supabase-shared-storage.js'), 'utf8');
// Qualquer import do Supabase no modo PC é erro.
src = src.replace('https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm', 'data:text/javascript,throw new Error("SUPABASE_IMPORTADO")');
const espera = () => new Promise(r => setImmediate(r));
const flush = async (n = 30) => { for (let i = 0; i < n; i++) await espera(); };
const tick = async () => { intervalos.forEach(f => f()); await flush(); };
const S = () => window.SupabaseAgenda;
const tarefasLocais = () => JSON.parse(localStorage.getItem('agenda_lagares_v3'));

(async () => {
  new Function(src)();
  await flush();

  // 1) sem pareamento: continua no modo Supabase (o módulo seria importado)
  assert.strictEqual(S().modoPc(), false);

  // 2) parear com código errado e certo
  await assert.rejects(S().conectarPc('ERRA-DO00'), /Código inválido/);
  const par = await S().conectarPc('K7M4-Q9TZ');
  assert.strictEqual(par.dono.user_id, 'dono');
  assert.strictEqual(S().modoPc(), true);
  const pc = JSON.parse(localStorage.getItem('agenda_pc_servidor_v1'));
  assert.strictEqual(pc.url, 'https://um.trycloudflare.com', 'URL vem do servidor-pc.json');
  assert.strictEqual(pc.pronto, false);

  // 3) antes da carga inicial: editar não envia nada ao PC e o ciclo não baixa
  chamadas.length = 0;
  localStorage.setItem('agenda_lagares_v3', JSON.stringify([...tarefasLocais(), { id: 'c', text: 'Tarefa C', syncRev: 3 }]));
  await new Promise(r => realSetTimeout(r, 1500)); await flush();
  await tick();
  assert.deepStrictEqual(chamadas.filter(c => c.startsWith('PUT') || c.startsWith('GET /api/docs')), [], 'sem carga inicial não sincroniza');
  assert.strictEqual(srv.docs.tasks.version, 1);

  // 4) "Enviar tudo deste aparelho ao PC": ajustes do PC são mais novos -> pergunta; Cancelar mantém os do PC
  respostaConfirm = false;
  const r = await S().enviarTudoAoPc();
  assert.strictEqual(perguntas.length, 1);
  assert.match(perguntas[0], /ajustes e financeiro \(versão 3\)/);
  assert.ok(!/tarefas/.test(perguntas[0].split('.')[0]), 'tarefas não entram na pergunta (são mescladas)');
  assert.ok(!r.enviados.includes('settings'));
  assert.strictEqual(srv.docs.settings.payload.tema, 'pc', 'ajustes do PC não podem ser sobrescritos sem confirmar');
  const ids = srv.docs.tasks.payload.map(t => t.id).sort();
  assert.deepStrictEqual(ids, ['a', 'b', 'c', 'jarvis-1'], 'tarefas mescladas com a do Jarvis');
  assert.deepStrictEqual(srv.docs.rules.payload, [{ id: 'r1' }]);
  assert.strictEqual(srv.docs.trash, undefined, 'lixeira vazia não sobe');
  assert.strictEqual(srv.docs.tasks.device, 'iphone');
  // ...e baixou os ajustes do PC para o aparelho
  assert.strictEqual(JSON.parse(localStorage.getItem('agenda_lagares_config_v1')).tema, 'pc');
  assert.deepStrictEqual(tarefasLocais().map(t => t.id).sort(), ['a', 'b', 'c', 'jarvis-1']);
  assert.strictEqual(chamadas.filter(c => c.includes('supabase')).length, 0);

  // 5) ciclo normal: só pergunta versões, nada muda, nada baixa
  chamadas.length = 0;
  await tick();
  assert.ok(chamadas.includes('GET /api/versoes'));
  assert.strictEqual(chamadas.filter(c => c.startsWith('GET /api/docs')).length, 0, 'sem mudança não baixa');

  // 6) aviso do PC (long-poll): o Jarvis mudou as notas -> baixa só as notas
  srv.docs.notes = { payload: { a: { detail: 'nota' }, x: { valor: '9.90' } }, version: srv.docs.notes.version + 1 };
  srv.mudancas.push({ document_key: 'notes', version: srv.docs.notes.version });
  chamadas.length = 0;
  await new Promise(r => realSetTimeout(r, 1200)); await flush();
  assert.ok(chamadas.some(c => c === 'GET /api/docs?chaves=notes'), 'deveria baixar só notes: ' + chamadas.join(' | '));
  assert.strictEqual(JSON.parse(localStorage.getItem('agenda_notas_v1')).x.valor, '9.90');

  // 7) PC fora do ar: edição fica salva no aparelho, aviso uma vez, sobe quando voltar
  srv.fora = true;
  localStorage.setItem('agenda_lagares_v3', JSON.stringify([...tarefasLocais(), { id: 'd', text: 'Feita offline', syncRev: 9 }]));
  await new Promise(r => realSetTimeout(r, 1500)); await flush();
  assert.ok(JSON.parse(localStorage.getItem('agenda_shared_dirty_v1')).tasks, 'continua pendente');
  assert.match(S().statusPc(), /PC fora do ar, salvando no aparelho/);
  srv.fora = false;
  // o Jarvis grava enquanto isso; o PC "volta"
  srv.docs.tasks = { payload: [...srv.docs.tasks.payload, { id: 'jarvis-3', text: 'Jarvis enquanto fora', syncRev: 10 }], version: srv.docs.tasks.version + 1 };
  await S().pullAll();            // = checkVersions forçado (o que o app faz ao voltar ao primeiro plano)
  await flush();
  assert.deepStrictEqual(srv.docs.tasks.payload.map(t => t.id).sort(), ['a', 'b', 'c', 'd', 'jarvis-1', 'jarvis-3']);
  assert.deepStrictEqual(tarefasLocais().map(t => t.id).sort(), ['a', 'b', 'c', 'd', 'jarvis-1', 'jarvis-3']);
  assert.strictEqual(S().statusPc(), 'Sincronizado com o PC.');

  // 8) 409: o Jarvis grava entre a leitura e o envio -> mescla de novo, nada se perde
  srv.conflitoUmaVez = 'tasks';
  localStorage.setItem('agenda_lagares_v3', JSON.stringify([...tarefasLocais(), { id: 'e', text: 'Nova', syncRev: 11 }]));
  await S().syncNow(); await flush();
  const final = srv.docs.tasks.payload.map(t => t.id);
  assert.ok(final.includes('e') && final.includes('jarvis-2'), '409 deveria mesclar: ' + final);

  // 9) payload vazio por cima do PC é recusado (422) e o aparelho baixa de volta
  localStorage.setItem('agenda_lagares_rules_v1', '[]');
  await S().syncNow(); await flush(60);
  assert.deepStrictEqual(srv.docs.rules.payload, [{ id: 'r1' }]);
  assert.deepStrictEqual(JSON.parse(localStorage.getItem('agenda_lagares_rules_v1')), [{ id: 'r1' }], 'regras restauradas do PC');

  // 10) túnel mudou de endereço: o primeiro fetch falha, relê servidor-pc.json e segue
  urlsVivas.clear(); urlPublicada = 'https://dois.trycloudflare.com'; urlsVivas.add(urlPublicada);
  chamadas.length = 0;
  const agoraReal = Date.now; Date.now = () => agoraReal() + 60000; // a última leitura do JSON foi há mais de 30 s
  await S().pullAll(); await flush();
  assert.strictEqual(JSON.parse(localStorage.getItem('agenda_pc_servidor_v1')).url, 'https://dois.trycloudflare.com');
  assert.ok(chamadas.includes('json'));

  // 11) agenda do parceiro (parceiro.js / mesada-sync.js no modo PC)
  const linhas = await S().lerDocsParceiro(['tasks', 'notes']);
  assert.deepStrictEqual(linhas.map(l => [l.user_id, l.document_key]), [['ana-id', 'tasks']]);

  // 12) token revogado: mensagem clara
  srv.token = 'outro';
  await S().pullAll(); await flush();
  assert.match(S().statusPc(), /desconectado do PC|Atenção/);

  // nada disso tocou o Supabase
  assert.strictEqual(chamadas.filter(c => /supabase/.test(c)).length, 0);
  console.log('ok: sincronização com o servidor do PC');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
