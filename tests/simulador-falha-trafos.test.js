/* Confere a lógica do simulador de taxa de falha com os valores calculados pelo Excel
   SIMULADOR_PARA_HTML.xlsx (aba 2027) e com a meta de 2026 (aba 2026).
   Roda: node tests/simulador-falha-trafos.test.js */
'use strict';
const assert = require('assert');
const fs = require('fs');
const vm = require('vm');
const html = fs.readFileSync(__dirname + '/../simulador-falha-trafos.html', 'utf8');
const codigo = html.match(/<script id="logica">([\s\S]*?)<\/script>/)[1];
const ctx = { module: { exports: {} } };
vm.runInNewContext(codigo, ctx);
const { calcular, calcular2026, ajustarParque, PADRAO, TAXA26_META, faixa26, FAIXAS26_PLEITO } = ctx.module.exports;
let passo = 0; const ok = msg => console.log(`${++passo} ok: ${msg}`);
const perto = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a} vs ${b}`);

// ---- aba 2027, com os dados ORIGINAIS do Excel (real 2026 nov/dez = 305/228)
const PARQUE27 = [93619,93785,93956,94115,94272,94478,94783,95050,95266,95436,95603,95746];
const TAXA_EXCEL = [0.023296553050128715,0.023031401610065574,0.023319426114351397,0.02373691760080752,0.023930753564154784,
  0.02386799043163488,0.023580177879999577,0.02354550236717517,0.023712552222198896,0.024037051008005364,0.023388387393701034,0.023562342029954254];
const excel = JSON.parse(JSON.stringify(PADRAO)); excel.real = [407,301,260,172,69,64,70,75,115,170,305,228];
const r = calcular(excel, 0, 0);
assert.deepStrictEqual(Array.from(r.parque27), PARQUE27); ok('2027: parque mês a mês igual ao Excel');
TAXA_EXCEL.forEach((t, i) => perto(r.taxa[i], t, 1e-12, `taxa mês ${i}`)); ok('2027: taxa móvel dos 12 meses igual ao Excel');
assert.strictEqual(r.totReal, 2236); assert.strictEqual(r.totFc, 2256); assert.strictEqual(r.totInst, 2294); ok('2027: totais 2.236 / 2.256 / 2.294');
perto(r.taxaAno, 0.023562342029954254, 1e-12, 'taxa ano'); assert.strictEqual(r.taxa[11], r.taxaAno); ok('2027: taxa do ano (dez) igual ao Excel');

// ---- aba 2027, com o real 2026 ATUALIZADO (nov/dez = 297/235)
const n = calcular(PADRAO, 0, 0);
const REF_NOVO = [2.2965, 2.2701, 2.3, 2.3418, 2.3613, 2.3572, 2.3285, 2.3251, 2.3471, 2.3807, 2.3462, 2.3562]; // calculado à parte em Python
REF_NOVO.forEach((t, i) => perto(n.taxa[i] * 100, t, 5e-5, `taxa nova mês ${i}`)); ok('2027 com real 2026 atualizado: taxas conferem com cálculo independente');
assert.strictEqual(n.totReal, 2204); perto(n.taxaAno, 2256 / 95746, 1e-12, 'dez 2027'); ok('2027: total real 2026 = 2.204; dez/2027 segue 2.256/95.746');

// ---- cenários 2027
const a = calcular(PADRAO, 10, 0); assert.ok(a.totFc > n.totFc && a.taxaAno > n.taxaAno); ok('forecast +10% aumenta a taxa');
const b = calcular(PADRAO, 0, 50); assert.ok(b.parqueFim > n.parqueFim && b.taxaAno < n.taxaAno); ok('mais instalações baixam a taxa');
assert.strictEqual(calcular(PADRAO, -50, 0).fc[0], 176); ok('ajuste -50% arredonda 352 -> 176');
const zero = calcular({ real: Array(12).fill(0), fc: Array(12).fill(0), parque: Array(12).fill(1000), inst: Array(12).fill(0) }, 0, 0);
assert.ok(zero.taxa.every(t => t === 0)); ok('sem falhas, taxa zero');

// ---- aba 2026
const c = calcular2026(PADRAO);
assert.strictEqual(PADRAO.real25[8], 124); ok('set/2025 = 124');
assert.strictEqual(c.tot25, 2222); assert.strictEqual(c.tot26, 2204); assert.strictEqual(c.parqueFim, 93452); ok('2026: totais 2.222 / 2.204 / parque 93.452');
perto(c.taxa[0] * 100, 2.5313, 5e-5, 'jan'); perto(c.taxa[8] * 100, 2.4761, 5e-5, 'set'); perto(c.taxa[11] * 100, 2.3584, 5e-5, 'dez'); ok('2026: jan 2,5313%, set 2,4761% e dez 2,3584% (calculo independente em Python)');
perto(c.taxaAno, 2204 / 93452, 1e-12, 'taxa ano 2026'); ok('2026: dez = total do ano ÷ parque de dezembro');
assert.deepStrictEqual(Array.from(TAXA26_META), [2.55,2.53,2.51,2.49,2.48,2.47,2.45,2.45,2.40,2.39,2.37,2.37]); ok('2026: meta = 2,55 2,53 2,51 2,49 2,48 2,47 2,45 2,45 2,40 2,39 2,37 2,37');
const DIF = [-0.0187,0.0686,0.0768,0.0411,0.0075,0.0152,0.0421,0.0470,0.0761,0.0769,0.0469,-0.0116]; // calculado à parte em Python
c.taxa.forEach((t, i) => perto(t * 100 - TAXA26_META[i], DIF[i], 5e-5, `dif meta mês ${i}`)); ok('2026: diferença para a meta mês a mês confere com cálculo independente');
assert.strictEqual(c.taxa.filter((t, i) => t * 100 > TAXA26_META[i]).length, 10); ok('2026: taxa acima da meta em 10 dos 12 meses (jan e dez estão abaixo)');

// ---- a fórmula descrita ao usuário: (falhas dos 11 meses anteriores + mês atual) ÷ parque × 100
const soma = (v, de, ate) => v.slice(de, ate + 1).reduce((a, b) => a + b, 0);
const serie27 = PADRAO.real.concat(PADRAO.fc);           // jan/2026 ... dez/2027 (24 meses)
const r27 = calcular(PADRAO, 0, 0);
for (let m = 0; m < 12; m++) {
  const fim = 12 + m, onze = soma(serie27, fim - 11, fim - 1), atual = serie27[fim];
  perto((onze + atual) / r27.parque27[m], r27.taxa[m], 1e-12, `2027 mês ${m}`);
}
ok('2027: taxa = (falhas dos 11 meses anteriores + mês atual) ÷ parque, nos 12 meses');
const serie26 = PADRAO.real25.concat(PADRAO.real);       // jan/2025 ... dez/2026
const r26 = calcular2026(PADRAO);
for (let m = 0; m < 12; m++) {
  const fim = 12 + m, onze = soma(serie26, fim - 11, fim - 1), atual = serie26[fim];
  perto((onze + atual) / PADRAO.parque[m], r26.taxa[m], 1e-12, `2026 mês ${m}`);
}
ok('2026: taxa = (falhas dos 11 meses anteriores + mês atual) ÷ parque, nos 12 meses');

// ---- aba 2027 V2: parque informado pelo dono; mesma previsão de falhas
const PARQUE27_V2 = [94318,94484,94655,94814,94971,95177,95482,95749,95965,96135,96302,96445]; // como veio na planilha
const v2 = calcular({ real: PADRAO.real, parque: PADRAO.parque, fc: PADRAO.fc2, inst: PADRAO.inst2 }, 0, 0);
assert.deepStrictEqual(Array.from(v2.parque27), PARQUE27_V2); ok('2027 V2: parque mês a mês igual ao informado (94.318 ... 96.445)');
assert.deepStrictEqual(Array.from(PADRAO.inst2, (x, i) => x - PADRAO.inst[i]), [699, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]); ok('2027 V2: só janeiro muda nas instalações (866 em vez de 167, +699)');
const TAXA_V2 = [2.2795, 2.2533, 2.283, 2.3246, 2.3439, 2.3399, 2.3114, 2.3081, 2.33, 2.3633, 2.3291, 2.3392]; // calculado à parte em Python
TAXA_V2.forEach((t, i) => perto(v2.taxa[i] * 100, t, 5e-5, `taxa V2 mês ${i}`)); ok('2027 V2: taxa dos 12 meses confere com cálculo independente (dez = 2,3392%)');
v2.taxa.forEach((t, i) => assert.ok(t < r27.taxa[i], `mês ${i}`)); ok('2027 V2: taxa menor que a da aba 2027 em todos os meses (parque maior)');
assert.strictEqual(v2.totFc, r27.totFc); perto(v2.taxaAno, 2256 / 96445, 1e-12, 'dez V2'); ok('2027 V2: mesmo total de falhas previstas (2.256), taxa de dezembro 2.256 ÷ 96.445');

// ---- digitar o parque de um mês (ajustarParque): só aquele mês do parque muda; os demais ficam como estão
const base27 = calcular({ real: PADRAO.real, parque: PADRAO.parque, fc: PADRAO.fc, inst: PADRAO.inst }, 0, 0).parque27;
for (let m = 0; m < 12; m++) {
  const novo = base27[m] + 777 * (m % 2 ? -1 : 1);
  const inst = ajustarParque(PADRAO.parque[11], Array.from(PADRAO.inst), m, novo);
  const P = Array.from(calcular({ real: PADRAO.real, parque: PADRAO.parque, fc: PADRAO.fc, inst }, 0, 0).parque27);
  P.forEach((v, i) => assert.strictEqual(v, i === m ? novo : base27[i], `mês ${m} posição ${i}`));
}
ok('parque digitado: em cada um dos 12 meses, só aquele mês do parque muda e todos os outros ficam como estavam');
const e1 = Array.from(ajustarParque(PADRAO.parque[11], Array.from(PADRAO.inst), 0, 95000));
assert.deepStrictEqual([e1[0], e1[1], e1[2]], [1548, -1215, 171]); ok('parque digitado: 95.000 em janeiro => instalados jan 1.548 e fev -1.215 (baixa); mar fica 171');
const e2 = Array.from(ajustarParque(PADRAO.parque[11], Array.from(PADRAO.inst), 11, 96000));
assert.strictEqual(e2[11], 397); assert.deepStrictEqual(e2.slice(0, 11), Array.from(PADRAO.inst).slice(0, 11)); ok('parque digitado: dezembro só muda a instalação de dezembro (96.000 => 397)');
const orig = Array.from(PADRAO.inst); ajustarParque(PADRAO.parque[11], orig, 3, 1); assert.deepStrictEqual(orig, Array.from(PADRAO.inst)); ok('parque digitado: a função não altera a lista original');
// ---- fechamento do ano 2026: Mínimo 2,49 · Alvo 2,37 · Ótimo 2,25 (quanto menor, melhor)
assert.deepStrictEqual([2.25, 2.37, 2.49, 2.50, 2.20, 2.39, 2.495, 2.256].map(faixa26), ['otimo', 'alvo', 'minimo', 'abaixo', 'otimo', 'minimo', 'abaixo', 'alvo']);
ok('fechamento 2026: faixas nos limites (2,25 ótimo; 2,37 alvo; 2,49 mínimo; acima disso abaixo do mínimo)');
const dez26 = calcular2026(PADRAO).taxa[11]; assert.strictEqual(faixa26(Math.round(dez26 * 10000) / 100), 'alvo'); ok('fechamento 2026: dezembro com os dados atuais (2,36%) fica na faixa Alvo');
// ---- metas da solicitação de pleito (Mínimo 2,51 · Alvo 2,39 · Ótimo 2,27), mesma leitura
assert.deepStrictEqual(JSON.parse(JSON.stringify(FAIXAS26_PLEITO)), { otimo: 2.27, alvo: 2.39, minimo: 2.51 });
assert.deepStrictEqual([2.27, 2.39, 2.51, 2.52, 2.20, 2.263, 2.387].map(x => faixa26(x, FAIXAS26_PLEITO)), ['otimo', 'alvo', 'minimo', 'abaixo', 'otimo', 'otimo', 'alvo']);
ok('pleito: faixas nos limites (2,27 ótimo; 2,39 alvo; 2,51 mínimo; acima disso abaixo)');
assert.strictEqual(faixa26(Math.round(dez26 * 10000) / 100, FAIXAS26_PLEITO), 'alvo'); ok('pleito: dezembro com os dados atuais (2,36%) também fica na faixa Alvo');
assert.strictEqual(faixa26(2.39), 'minimo'); ok('sem o 2º argumento continua valendo as metas do fechamento');
