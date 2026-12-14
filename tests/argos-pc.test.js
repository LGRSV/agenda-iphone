/* Tela "Casa" (ARGOS) pelo servidor do PC (argos-pc.js, 06/12/2026): acha o endereço pelo
   servidor-pc.json, reenvio sem duplicar, túnel trocado, anexo em partes com parte repetida
   depois de queda, 401 não insiste, aviso pelo long-poll da agenda. E as ligações no argos.html
   e no menu. Roda: node tests/argos-pc.test.js (sem dependências) */
'use strict';
const fs = require('fs'), path = require('path'), assert = require('assert');

class Storage { constructor() { this.m = new Map(); } getItem(k) { return this.m.has(k) ? this.m.get(k) : null; } setItem(k, v) { this.m.set(k, String(v)); } removeItem(k) { this.m.delete(k); } }
globalThis.localStorage = new Storage();

// ---- servidor do PC falso (mesma API do ~/agenda-servidor/argos.py) ----
const srv = { msgs: [], versao: 0, token: 'pc_tok', perderResposta: 0, envios: {}, quedasParte: 0, seq: 0, mudancas: [] };
let urlPublicada = 'https://um.trycloudflare.com';
const vivas = new Set(['https://um.trycloudflare.com']);
const log = [];
const resp = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
globalThis.fetch = async (url, opts = {}) => {
  url = String(url);
  if (url.startsWith('./servidor-pc.json')) { log.push('json'); return resp(200, { url: urlPublicada }); }
  const u = new URL(url), m = opts.method || 'GET';
  log.push(`${m} ${u.pathname}`);
  if (!vivas.has(u.origin)) throw new TypeError('Failed to fetch');
  if ((opts.headers || {}).Authorization !== `Bearer ${srv.token}`) return resp(401, { erro: 'nao_autorizado' });
  if (u.pathname === '/api/argos/chat' && m === 'GET') {
    const dv = u.searchParams.get('desde_versao');
    return resp(200, { versao: srv.versao, mensagens: dv == null ? srv.msgs : srv.msgs.filter(x => x.versao > Number(dv)) });
  }
  if (u.pathname === '/api/argos/chat' && m === 'POST') {
    const b = JSON.parse(opts.body);
    let msg = srv.msgs.find(x => x.cliente_id === b.cliente_id);
    if (!msg) { msg = { id: srv.msgs.length + 1, de: 'joao', texto: b.texto, anexo: b.anexo || null, status: 'novo', criado: new Date().toISOString(), versao: ++srv.versao, cliente_id: b.cliente_id }; srv.msgs.push(msg); }
    if (srv.perderResposta) { srv.perderResposta--; throw new TypeError('Failed to fetch'); }   // gravou, mas a resposta se perdeu
    return resp(200, msg);
  }
  if (u.pathname === '/api/aguardar') {
    if (Number(u.searchParams.get('desde')) < 0) return resp(200, { seq: srv.seq, boot: 'b', mudancas: [] });
    await new Promise(r => setTimeout(r, 5));
    return resp(200, { seq: srv.seq, boot: 'b', mudancas: srv.mudancas.splice(0) });
  }
  return resp(404, {});
};

// subir() do navegador (XHR) trocado por uma versão que fala com o servidor falso
async function subir(metodo, destino, corpo, cab, aoProgredir) {
  const u = new URL(destino);
  if (!vivas.has(u.origin)) throw Object.assign(new Error('sem conexão'), { rede: true });
  if (cab.Authorization !== `Bearer ${srv.token}`) throw Object.assign(new Error('não autorizado'), { status: 401 });
  if (u.pathname.endsWith('/iniciar')) {
    const b = JSON.parse(corpo), id = 'e' + (Object.keys(srv.envios).length + 1);
    srv.envios[id] = { tamanho: b.tamanho, buf: Buffer.alloc(b.tamanho), partes: {} };
    return { envio: id };
  }
  if (u.pathname.endsWith('/parte')) {
    const e = srv.envios[u.searchParams.get('envio')], ini = Number(u.searchParams.get('ini'));
    if (srv.quedasParte) { srv.quedasParte--; corpo.copy(e.buf, ini, 0, 3); throw Object.assign(new Error('sem conexão'), { rede: true }); }
    corpo.copy(e.buf, ini); e.partes[ini] = corpo.length;
    aoProgredir && aoProgredir(corpo.length);
    return { ok: true, recebido: Object.values(e.partes).reduce((a, b) => a + b, 0) };
  }
  if (u.pathname.endsWith('/concluir')) {
    const e = srv.envios[JSON.parse(corpo).envio], rec = Object.values(e.partes).reduce((a, b) => a + b, 0);
    if (rec < e.tamanho) throw Object.assign(new Error('faltam bytes'), { status: 409 });
    return { caminho: 'H:\\Meu Drive\\Casa - recebidos\\x.bin', tamanho: e.tamanho };
  }
  throw Object.assign(new Error('rota'), { status: 404 });
}
const arquivo = (nome, buf) => ({ name: nome, size: buf.length, slice: (a, b) => buf.subarray(a, b) });

const A = require(path.join(__dirname, '..', 'argos-pc.js'));
A.opcoes.espera = 1; A.opcoes.intervaloBusca = 0;
let ok = 0;
const caso = async (nome, fn) => { await fn(); ok++; console.log('ok -', nome); };

(async () => {
  await caso('sem pareamento não usa o PC', async () => {
    assert.strictEqual(A.ativo(), false);
    localStorage.setItem('agenda_pc_servidor_v1', JSON.stringify({ token: srv.token, dono: { nome: 'joao' }, pronto: true }));
    assert.strictEqual(A.ativo(), true);
  });

  await caso('acha o endereço pelo servidor-pc.json e guarda sem apagar o resto', async () => {
    const r = await A.chat();
    assert.deepStrictEqual(r.mensagens, []);
    const c = JSON.parse(localStorage.getItem('agenda_pc_servidor_v1'));
    assert.strictEqual(c.url, 'https://um.trycloudflare.com');
    assert.strictEqual(c.pronto, true);
    assert.strictEqual(c.token, srv.token);
  });

  await caso('resposta perdida: reenvia com o mesmo cliente_id e não duplica', async () => {
    srv.perderResposta = 1;
    const m = await A.enviar('oi PC');
    assert.strictEqual(m.texto, 'oi PC');
    assert.strictEqual(srv.msgs.length, 1);
  });

  await caso('túnel novo depois de reiniciar: busca o endereço de novo', async () => {
    vivas.delete('https://um.trycloudflare.com'); vivas.add('https://dois.trycloudflare.com'); urlPublicada = 'https://dois.trycloudflare.com';
    const r = await A.chat(0);
    assert.strictEqual(r.mensagens.length, 1);
    assert.strictEqual(A.cfg().url, 'https://dois.trycloudflare.com');
  });

  await caso('PC fora: erro de rede (a tela cai no Supabase se houver login)', async () => {
    vivas.clear();
    await assert.rejects(A.chat(), e => e.rede === true);
    vivas.add('https://dois.trycloudflare.com');
  });

  await caso('anexo em partes de 8 MB, com queda no meio de uma parte', async () => {
    const dados = Buffer.alloc(A.PARTE * 2 + 12345);
    for (let i = 0; i < dados.length; i += 4096) dados[i] = (i / 4096) & 255;
    srv.quedasParte = 1;
    const prog = [];
    const r = await A.enviarArquivo(arquivo('x.bin', dados), { estado() {}, progresso: b => prog.push(b) }, subir);
    assert.ok(r.caminho.endsWith('x.bin'));
    const e = srv.envios.e1;
    assert.strictEqual(Object.keys(e.partes).length, 3);
    assert.ok(e.buf.equals(dados), 'arquivo montado diferente');
    assert.strictEqual(prog[prog.length - 1], dados.length);
  });

  await caso('token revogado (401): não insiste', async () => {
    const antes = srv.token; srv.token = 'outro';
    const t0 = log.length;
    await assert.rejects(A.enviarArquivo(arquivo('y.bin', Buffer.alloc(10)), null, subir), e => e.status === 401);
    await assert.rejects(A.chat(), e => e.status === 401 && /desconectado/.test(e.message));
    assert.ok(log.length - t0 <= 2);
    srv.token = antes;
  });

  await caso('aviso pelo long-poll da agenda só para argos_chat', async () => {
    let chamadas = 0;
    const parar = A.vigiar(async () => { chamadas++; });
    await new Promise(r => setTimeout(r, 30));
    srv.mudancas.push({ document_key: 'tasks', version: 3 });
    await new Promise(r => setTimeout(r, 30));
    assert.strictEqual(chamadas, 0);
    srv.mudancas.push({ document_key: 'argos_chat', version: 9 });
    for (let i = 0; i < 50 && !chamadas; i++) await new Promise(r => setTimeout(r, 10));
    parar();
    assert.strictEqual(chamadas, 1);
    assert.ok(log.some(l => l === 'GET /api/aguardar'));
  });

  await caso('argos.html usa o PC primeiro e mantém o Supabase como reserva; menu aparece pareado', async () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'argos.html'), 'utf8');
    assert.ok(html.includes('<script src="./argos-pc.js'));
    assert.ok(html.includes('PC.enviarArquivo(file, ui, subir)'));
    assert.ok(html.includes("from('argos_tunel')") && html.includes("from('argos_envios')"), 'caminho do Supabase sumiu');
    assert.ok(/if \(PC\) \{\s*try \{ await carregarPc\(\)/.test(html));
    const idx = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
    assert.ok(idx.includes('function pcDono()') && idx.includes('i==="argosMenuLink"&&pcDono()'));
    const sw = fs.readFileSync(path.join(__dirname, '..', 'sw.js'), 'utf8');
    assert.ok(Number((sw.split('\n')[0].match(/agenda-lagares-v(\d+)/) || [])[1]) >= 362);
  });

  console.log(`\n${ok} casos ok`);
})().catch(e => { console.error(e); process.exit(1); });
