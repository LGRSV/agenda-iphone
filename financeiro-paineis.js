// Painéis do Financeiro: Reembolsos e Refaturamentos (+ atalhos no financeiro.html).
// Dados vêm de settings.reembolsosPainel e settings.refatPainel, que o PC grava no
// documento "settings" (localStorage agenda_lagares_config_v1). Nada de valor no código.
(() => {
  const CK = 'agenda_lagares_config_v1';
  const cfg = () => { try { return JSON.parse(localStorage.getItem(CK) || '{}') || {}; } catch (_) { return {}; } };
  const $ = s => document.querySelector(s);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const cents = v => Math.round(Number(v || 0) * 100);
  const money = c => new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(c / 100);
  const brl = v => (v == null || v === '' ? '—' : money(cents(v)));
  const pct = v => (v == null ? '—' : String(v).replace('.', ',') + '%');
  const dataBR = (s, curta) => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s || ''); return m ? m[3] + '/' + m[2] + (curta ? '' : '/' + m[1]) : (s || '—'); };
  const dias = s => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s || ''); if (!m) return null; const h = new Date(); return Math.round((new Date(+m[1], m[2] - 1, +m[3]) - new Date(h.getFullYear(), h.getMonth(), h.getDate())) / 864e5); };
  const soma = arr => arr.reduce((s, v) => s + cents(v), 0);
  const tb = rows => '<div class="pn-tb">' + rows.filter(Boolean).map(([k, v, cls]) => '<div><span class="k">' + k + '</span><span class="v' + (cls ? ' ' + cls : '') + '">' + v + '</span></div>').join('') + '</div>';
  const sec = (t, rows) => (rows.filter(Boolean).length ? '<h4>' + t + '</h4>' + tb(rows) : '');

  // ---------- atalhos no financeiro.html ----------
  const atalhos = () => {
    const c = cfg(), r = c.reembolsosPainel?.itens || [], f = c.refatPainel?.dados?.resumo;
    const a = $('#pnAtR'), b = $('#pnAtF');
    if (a) a.textContent = r.length ? money(soma(r.filter(x => x.status === 'aberto' || x.status === 'aguardando').map(x => x.valor))) : '—';
    if (b) b.textContent = f ? brl(f.taxa_recuperavel) : '—';
    const p = c.perdidoPainel?.itens || [], d = $('#pnAtP');
    if (d) d.textContent = p.length ? money(soma(p.map(x => x.valor))) : '—';
  };
  if (!document.body.classList.contains('pn')) {
    atalhos();
    window.addEventListener('agenda:remote-sync', e => { if (['all', 'settings'].includes(e.detail?.documentKey)) atalhos(); });
    return;
  }

  // ---------- páginas ----------
  const PAG = document.body.dataset.painel;
  const ST_F = { recuperavel: 'Recuperável', urgente: 'Recuperável', perdida: 'Perdida', recuperada: 'Recuperada', devolvida: 'Devolvida' };
  const CHANCE = { alta: 'Chance alta', media: 'Chance média', baixa: 'Chance baixa' };
  let itens = [], abertoId = null;

  // Selo do reembolso: verde (caiu), amarelo (em andamento, com prazo) ou vermelho (negado, sem prazo ou prazo vencido).
  const selo = x => x.status === 'concluido' ? 'ok' : x.status === 'parcial' ? 'and' : x.status === 'negado' || !x.prazo_legal || /venc(eu|ido)/i.test(x.prazo_legal) ? 'nao' : 'and';
  const SELO_TXT = { ok: 'Concluído', and: 'Em andamento', nao: 'Sem prazo' };
  const seloTxt = x => x.status === 'negado' ? 'Negado' : x.status === 'parcial' ? 'Parcialmente atendido' : SELO_TXT[selo(x)];
  const SELO_SVG = {
    ok: '<path d="M4.9 12.7c1.5.5 2.9 1.7 4 3.3C11.300 11.600 14.700 8.200 19.400 6.200 15.600 9.700 12.400 13.900 10 19.100c-.4.8-1.500.8-1.900 0C7.200 16.900 6.200 14.700 4.900 12.700z"/>',
    and: '<circle cx="7" cy="12" r="1.9"/><circle cx="12" cy="12" r="1.9"/><circle cx="17" cy="12" r="1.9"/>',
    nao: '<path d="M8 8l8 8M16 8l-8 8" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round"/>'
  };
  const seloHtml = s => '<i class="pn-s s-' + s + '" aria-hidden="true"><svg viewBox="0 0 24 24" fill="currentColor">' + SELO_SVG[s] + '</svg></i>';

  const linha = (id, dot, t, sub, v, vsub, s) => '<button type="button" class="pn-it' + (s ? ' com-selo' : '') + '" data-id="' + esc(id) + '">' + (s ? seloHtml(s) : '<i class="pn-d d-' + dot + '"></i>') + '<span><b>' + esc(t) + '</b>' + (sub ? '<small>' + esc(sub) + '</small>' : '') + '</span><span class="v">' + v + (vsub ? '<small>' + esc(vsub) + '</small>' : '') + '</span></button>';
  const grupo = (t, total, rows) => rows.length ? '<h2 class="pn-gh"><span>' + t + ' · ' + rows.length + '</span><em>' + total + '</em></h2><section class="list">' + rows.join('') + '</section>' : '';
  const kpi = (dot, v, l) => '<div class="card"><b>' + v + '</b><span><i class="pn-d d-' + dot + '"></i>' + l + '</span></div>';
  const curto = s => String(s || '').replace(/\s*\([^)]*\)\s*/g, ' ').trim();
  const urg = v => v.status === 'recuperavel' && (dias(v.prazo_estorno) ?? 99) <= 15 ? 'urgente' : v.status;
  const cliente = v => { const c = String(v.cliente || ''); return !c || /^não identificado$/i.test(c) ? 'Cliente não identificado' : c.charAt(0).toUpperCase() + c.slice(1); };

  function renderReemb() {
    itens = cfg().reembolsosPainel?.itens || [];
    if (!itens.length) { $('#hero').textContent = '—'; $('#kpis').innerHTML = ''; $('#lista').innerHTML = '<div class="empty">Sem dados ainda.</div>'; return; }
    const by = s => itens.filter(x => selo(x) === s).sort((a, b) => cents(b.valor) - cents(a.valor));
    const and = by('and'), ok = by('ok'), nao = by('nao'), total = l => money(soma(l.map(x => x.valor)));
    $('#hero').textContent = total(itens.filter(x => x.status === 'aberto' || x.status === 'aguardando'));
    const k = (s, v, l) => '<div class="card"><b>' + v + '</b><span>' + seloHtml(s) + l + '</span></div>';
    $('#kpis').innerHTML = k('ok', ok.length, 'Concluído') + k('and', and.length, 'Em andamento') + k('nao', nao.length, 'Sem prazo ou negado');
    const row = x => linha(x.id, x.status, x.empresa, curto(x.nome), cents(x.valor) ? money(cents(x.valor)) : '—', selo(x) === 'and' && x.status !== 'parcial' ? '' : seloTxt(x), selo(x));
    $('#lista').innerHTML = grupo('EM ANDAMENTO', total(and), and.map(row)) + grupo('SEM PRAZO OU NEGADO', total(nao), nao.map(row)) + grupo('CONCLUÍDOS', total(ok), ok.map(row));
  }

  function renderRefat() {
    const d = cfg().refatPainel?.dados, r = d?.resumo || {};
    itens = d?.vendas || [];
    if (!itens.length) { $('#hero').textContent = '—'; $('#kpis').innerHTML = ''; $('#lista').innerHTML = '<div class="empty">Sem dados ainda.</div>'; return; }
    const rec = itens.filter(v => v.status === 'recuperavel').sort((a, b) => String(a.prazo_estorno).localeCompare(String(b.prazo_estorno)));
    const per = itens.filter(v => v.status === 'perdida').sort((a, b) => String(b.data_venda).localeCompare(String(a.data_venda)));
    const ok = itens.filter(v => v.status === 'recuperada' || v.status === 'devolvida').sort((a, b) => String(b.data_venda).localeCompare(String(a.data_venda)));
    $('#hero').textContent = brl(r.taxa_recuperavel);
    $('#kpis').innerHTML = kpi('perdida', brl(r.taxa_perdida), 'Perdida') + kpi('recuperada', brl(r.taxa_ja_recuperada), 'Recuperada') + kpi('urgente', rec[0] ? dataBR(rec[0].prazo_estorno, true) : '—', 'Próximo prazo');
    const sub = v => dataBR(v.data_venda, false).replace(/\/(\d{2})(\d{2})$/, '/$2') + ' · ' + (v.parcelas || 1) + 'x · ' + (v.quem || '');
    const row = (v, vs) => linha(v.id, urg(v), cliente(v), sub(v), brl(v.taxa_valor), vs);
    $('#lista').innerHTML =
      grupo('AINDA DÁ PARA RECUPERAR', money(soma(rec.map(v => v.taxa_valor))), rec.map(v => row(v, 'até ' + dataBR(v.prazo_estorno, true)))) +
      grupo('PERDIDA', money(soma(per.map(v => v.taxa_valor))), per.map(v => row(v))) +
      grupo('JÁ RECUPERADA', money(soma(ok.map(v => v.taxa_valor))), ok.map(v => row(v)));
  }

  function renderPerdido() {
    itens = [...(cfg().perdidoPainel?.itens || [])].sort((a, b) => cents(b.valor) - cents(a.valor));
    $('#hero').textContent = itens.length ? money(soma(itens.map(x => x.valor))) : '—';
    $('#lista').innerHTML = itens.length ? '<section class="list">' + itens.map(x => linha(x.id, 'perdida', x.nome, x.resumo, brl(x.valor))).join('') + '</section>' : '<div class="empty">Sem dados ainda.</div>';
  }

  // ---------- detalhe (bottom sheet) ----------
  const notaKey = id => ({ refat: 'f:', perdido: 'p:' }[PAG] || 'r:') + id;
  const notaDe = id => (cfg().painelNotas || {})[notaKey(id)] || '';
  let notaT = null, notaPend = null;
  const salvarNota = () => {
    if (!notaPend) return;
    const { k, txt } = notaPend; notaPend = null;
    const c = cfg(), n = { ...(c.painelNotas || {}) };
    if (txt.trim()) n[k] = txt; else delete n[k];
    c.painelNotas = n;
    localStorage.setItem(CK, JSON.stringify(c));
    const s = $('#pnSalvo'); if (s) s.textContent = 'Salvo';
  };
  const notaHtml = id => '<h4>ANOTAÇÃO</h4><textarea class="pn-nota" id="pnNota" placeholder="Escreva aqui…">' + esc(notaDe(id)) + '</textarea><span class="pn-salvo" id="pnSalvo"></span>';

  const quebra = (s, re) => { const m = re.exec(String(s || '')); return m ? [esc(m[1]), esc(m[2])] : ['•', esc(s)]; };
  function detReemb(x) {
    const pp = x.proximo_passo || {}, ua = x.ultima_acao || {};
    return '<div class="pn-top"><p>' + esc(x.empresa) + '</p><h3>' + esc(x.nome) + '</h3><div class="pn-pills"><span class="pn-pill">' + seloHtml(selo(x)) + seloTxt(x) + '</span>' + (CHANCE[x.chance] ? '<span class="pn-pill">' + CHANCE[x.chance] + '</span>' : '') + '</div></div>' +
      '<div class="pn-big' + (x.status === 'concluido' ? ' ok' : x.status === 'negado' ? ' off' : '') + '">' + (cents(x.valor) ? money(cents(x.valor)) : '—') + '</div>' +
      sec('RESUMO', [x.aberto_em && ['Aberto em', dataBR(x.aberto_em)], ua.data && ['Última ação', dataBR(ua.data, true) + ' · ' + esc(ua.texto)], x.prazo_legal && ['Prazo', esc(x.prazo_legal)]]) +
      sec('PRÓXIMO', [pp.quando && ['Quando', dataBR(pp.quando)], pp.canal && ['Canal', esc(pp.canal)], pp.texto && ['Fazer', esc(pp.texto)]]) +
      sec('JÁ FEITO', (x.feito || []).map(f => quebra(f, /^(\d{1,2}(?:[-–]\d{1,2})?\/\d{1,2}(?:\/\d{2,4})?(?:\s*[-–a]\s*\d{1,2}\/\d{1,2}(?:\/\d{2,4})?)?)\s+(.+)$/))) +
      sec('PLANO', (x.plano || []).map((p, i) => [String(i + 1), esc(p)])) +
      sec('PROTOCOLOS', (x.protocolos || []).map(p => { const q = quebra(p, /^(.*?)[\s:]+((?:[A-Z]{1,4}-?)?\d[\d.\/\-]{4,}\S*)$/); return [q[0], q[1], 'm']; })) +
      notaHtml(x.id);
  }
  function detRefat(v) {
    const dd = dias(v.prazo_estorno), s = urg(v);
    const prazoTxt = dataBR(v.prazo_estorno) + (v.status === 'recuperavel' && dd != null ? (dd >= 0 ? ' · faltam ' + dd + (dd === 1 ? ' dia' : ' dias') : ' · venceu') : '');
    return '<div class="pn-top"><p>Maquininha' + (v.quem ? ' · ' + esc(v.quem) : '') + '</p><h3>' + esc(cliente(v)) + '</h3><div class="pn-pills"><span class="pn-pill"><i class="pn-d d-' + s + '"></i>' + (ST_F[s] || esc(v.status)) + '</span></div></div>' +
      '<div class="pn-big' + (v.status === 'recuperavel' ? ' ok' : v.status === 'perdida' ? ' off' : '') + '">' + brl(v.taxa_valor) + '</div>' +
      sec('VENDA', [['Data', dataBR(v.data_venda), 'n'], ['Valor', brl(v.valor_venda), 'n'], ['Parcelas', (v.parcelas || 1) + 'x', 'n'], ['Taxa', pct(v.taxa_pct), 'n'], ['Taxa R$', brl(v.taxa_valor), 'n']]) +
      sec('ESTORNO', [['Prazo', prazoTxt], ['Status', ST_F[s] || esc(v.status)], v.conta && ['Conta', esc(v.conta)]]) +
      notaHtml(v.id);
  }

  function detPerdido(x) {
    return '<div class="pn-top"><p>' + esc(x.resumo) + '</p><h3>' + esc(x.nome) + '</h3></div><div class="pn-big off">' + brl(x.valor) + '</div>' +
      sec('DÍVIDA', [x.desde && ['Desde', dataBR(x.desde)], x.motivo && ['O que foi', esc(x.motivo)], x.disse && ['O que disse', esc(x.disse)], x.cobrado && ['Cobrado em', dataBR(x.cobrado)]]) + notaHtml(x.id);
  }

  const sheet = $('#pnSheet'), scrim = $('#pnScrim'), body = $('#pnBody');
  function abrir(id) {
    const x = itens.find(i => String(i.id) === String(id)); if (!x) return;
    abertoId = x.id;
    body.innerHTML = ({ refat: detRefat, perdido: detPerdido }[PAG] || detReemb)(x);
    body.scrollTop = 0;
    sheet.setAttribute('aria-hidden', 'false');
    sheet.classList.add('vai');
    requestAnimationFrame(() => { sheet.classList.add('on'); scrim.classList.add('on'); });
    document.documentElement.style.overflow = 'hidden';
    const t = $('#pnNota');
    t.addEventListener('input', () => { notaPend = { k: notaKey(x.id), txt: t.value }; $('#pnSalvo').textContent = ''; clearTimeout(notaT); notaT = setTimeout(salvarNota, 600); });
    t.addEventListener('blur', () => { clearTimeout(notaT); salvarNota(); });
  }
  function fechar() {
    if (!abertoId) return;
    clearTimeout(notaT); salvarNota();
    abertoId = null;
    sheet.classList.remove('on'); scrim.classList.remove('on');
    sheet.setAttribute('aria-hidden', 'true');
    document.documentElement.style.overflow = '';
    setTimeout(() => { if (!abertoId) sheet.classList.remove('vai'); }, 360);
    if (location.hash) history.replaceState(null, '', location.pathname + location.search);
  }
  $('#lista').addEventListener('click', e => { const b = e.target.closest('.pn-it'); if (b) abrir(b.dataset.id); });
  scrim.addEventListener('click', fechar);
  $('#pnX').addEventListener('click', fechar);
  document.addEventListener('keydown', e => { if (e.key === 'Escape') fechar(); });

  // arrastar para baixo (alça ou topo do detalhe)
  let y0 = null, dy = 0;
  const ini = e => { if (e.target.closest('.pn-x')) return; y0 = e.clientY; dy = 0; sheet.style.transition = 'none'; e.currentTarget.setPointerCapture?.(e.pointerId); };
  const mov = e => { if (y0 == null) return; dy = Math.max(0, e.clientY - y0); sheet.style.transform = 'translateY(' + dy + 'px)'; };
  const fim = () => { if (y0 == null) return; y0 = null; sheet.style.transition = ''; sheet.style.transform = ''; if (dy > 90) fechar(); };
  const arrasto = el => { el.addEventListener('pointerdown', ini); el.addEventListener('pointermove', mov); el.addEventListener('pointerup', fim); el.addEventListener('pointercancel', fim); };
  arrasto($('#pnGrab'));
  body.addEventListener('pointerdown', e => { if (e.target.closest('.pn-top')) ini(e); });
  body.addEventListener('pointermove', mov); body.addEventListener('pointerup', fim); body.addEventListener('pointercancel', fim);

  const render = () => ({ refat: renderRefat, perdido: renderPerdido }[PAG] || renderReemb)();
  window.addEventListener('agenda:remote-sync', e => { if (['all', 'settings'].includes(e.detail?.documentKey)) render(); });
  render();
  const h = /^#abrir=(.+)$/.exec(location.hash); if (h) abrir(decodeURIComponent(h[1]));
})();
