/* 30/11/2026: visita de computador ou "aberta" há dias não conclui tarefa. Roda: node tests/auto-concluir-pc.test.js */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');

global.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
global.window = { addEventListener: () => {}, dispatchEvent: () => true };
global.document = { readyState: 'complete', hidden: false, addEventListener: () => {}, getElementById: () => null };
global.setInterval = () => 0; global.setTimeout = () => 0; global.clearTimeout = () => {}; global.clearInterval = () => {};
eval(fs.readFileSync(path.join(__dirname, '..', 'auto-concluir.js'), 'utf8'));
const A = window.AgendaAutoConcluir;

const agora = new Date('2026-11-30T09:23:00').getTime();
const lugar = { id: 'L1', nome: 'Energisa', lat: -10.17, lng: -48.32, raio: 120 };
const tarefa = { id: 't1', text: 'Trabalho — manhã', date: '2026-11-30', time: '07:30' };
const notas = { t1: { local: { lat: -10.17, lng: -48.32, lugarId: 'L1', autoConcluir: true } } };
const vis = extra => [Object.assign({ id: 'v', lugarId: 'L1', dev: 'pc', uid: 'u', saida: null }, extra)];
const rodar = v => A.candidatas([tarefa], notas, [lugar], v, 'cel', agora, 'u').length;

// o caso real: aberta desde 06/11, sem a marca movel
assert.strictEqual(rodar(vis({ chegada: new Date('2026-11-06T08:18:00').getTime(), ultimoDentro: new Date('2026-11-30T08:08:00').getTime() })), 0, 'visita aberta há 24 dias não conta');
// visita de computador, mesmo de hoje
assert.strictEqual(rodar(vis({ chegada: new Date('2026-11-30T07:20:00').getTime(), movel: false })), 0, 'computador não conta');
// celular que chegou hoje conta
assert.strictEqual(rodar(vis({ chegada: new Date('2026-11-30T07:20:00').getTime(), movel: true })), 1, 'celular de hoje conta');
// visita antiga sem marca que chegou hoje cedo (dentro das 20 h) continua valendo
assert.strictEqual(rodar(vis({ chegada: new Date('2026-11-30T07:25:00').getTime() })), 1, 'visita de hoje sem marca conta');
// celular que dormiu lá (aberta desde ontem à tarde, movel true) continua valendo
assert.strictEqual(rodar(vis({ chegada: new Date('2026-11-29T15:00:00').getTime(), movel: true })), 1, 'celular parado lá desde ontem conta');
console.log('5 ok: PC e visita velha aberta não concluem; celular conclui\n\nTODOS OS TESTES PASSARAM');
