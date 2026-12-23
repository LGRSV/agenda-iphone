// PC remoto do João (o "AnyDesk" do app). Modo principal: vídeo ao vivo por WebRTC, ~30 quadros/s,
// direto entre o celular e o PC (pc_remoto_rtc.py), com mouse e teclado pelo canal de dados "controle".
// Sinalização em pc_remoto_sinal (só o dono, RLS). A página abre NA HORA em modo foto (pc_remoto.py manda uma imagem
// por segundo para o bucket privado pc-remoto; comandos por pc_remoto_comandos) e tenta o vídeo em paralelo: se ficar
// "connected" em até 8 s troca para o vídeo; senão fica na foto e tenta de novo a cada 90 s (ou ao tocar no status).
const MODULE_URL = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';
const cfg = (window.AgendaSupabaseConfig || window.SUPABASE_AGENDA_CONFIG || {});
const el = id => document.getElementById(id);
const esperar = ms => new Promise(r => setTimeout(r, ms));
const lim = v => Math.min(1, Math.max(0, v));
// 04/12/2026: cada tela é um link e uma conexão própria (pc.html = Tela 1, pc.html?tela=2 = Tela 2), abertas juntas.
const TELA_N = Math.max(1, parseInt(new URLSearchParams(location.search).get('tela'), 10) || 1);

let sb, uid, url, key, modo = 'clique', ultimoXY = { x: 0.5, y: 0.5 };
// 07/12/2026: login único. Aparelho pareado com o servidor do PC (LoginUnico, login-unico.js) usa o "correio" do
// servidor (/api/pc/*, pelo túnel ou pela ponte da Vercel) no lugar das tabelas pc_remoto_* e do bucket do Supabase.
// Sem pareamento, tudo segue pelo Supabase como antes.
const LU = window.LoginUnico;
let porPc = false, seqQuadro = 0, filaCmd = Promise.resolve();
async function novoSinal(oferta) {
  if (porPc) return (await LU.pedir('/api/pc/sinal', { method: 'POST', body: { oferta } })).id;
  const { data: s, error } = await sb.from('pc_remoto_sinal').insert({ oferta }).select('id').single();
  if (error) throw error;
  return s.id;
}
async function lerResposta(id, ms) {
  if (porPc) return (await LU.pedir(`/api/pc/sinal/${encodeURIComponent(id)}?espera=${Math.max(0, Math.min(8, ms / 1000)).toFixed(1)}`, { timeout: 15000 })).resposta || '';
  await esperar(300);
  const { data } = await sb.from('pc_remoto_sinal').select('resposta').eq('id', id).maybeSingle();
  return data?.resposta || '';
}
function marcarAtivo(seg) {   // seg = 0: ninguém olhando a foto (o PC para de mandar)
  if (porPc) return LU.pedir('/api/pc/ativo', { method: 'POST', body: { segundos: seg } }).catch(() => { });
  return seg ? sb.from('pc_remoto_estado').upsert({ owner_id: uid, ativo_ate: new Date(Date.now() + seg * 1000).toISOString() }, { onConflict: 'owner_id' })
    : sb.from('pc_remoto_estado').update({ ativo_ate: new Date().toISOString() }).eq('owner_id', uid);
}
function comando(c) {   // em fila: texto e Enter chegam na ordem
  if (porPc) { filaCmd = filaCmd.then(() => LU.pedir('/api/pc/comando', { method: 'POST', body: c })).catch(() => { }); return; }
  sb.from('pc_remoto_comandos').insert(c).then(() => { });
}
let pc = null, dc = null, video = false, fps = 0;          // modo vídeo
let foto = false, urlAtual = '', quadroOk = 0, timerAtivo = null; // modo foto (abre na hora)
let tentando = false, retry = null;
const LIMITE_VIDEO_MS = 25000, NOVA_TENTATIVA_MS = 4000;   // vídeo é o modo principal: espera até 25 s e reconecta em 4 s; a foto só cobre o intervalo
// STUN público; em 4G/CGNAT o vídeo direto só fecha com TURN. As credenciais (1 h) vêm da Edge Function pc-turn,
// que guarda a chave da Cloudflare; sem a chave configurada ela devolve só STUN e tudo segue como antes.
const ICE_STUN = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }];
let iceProm = null, iceTurn = false;
function carregarIce() {
  if (iceProm) return iceProm;
  iceProm = (async () => {
    try {
      const r = porPc ? {} : await Promise.race([sb.functions.invoke('pc-turn', { body: {} }), esperar(2500).then(() => ({ error: new Error('lento') }))]);
      let lista = r?.data?.iceServers, turn = !!r?.data?.turn;
      if (!turn) {   // 30/11/2026: a chave TURN fica só no PC; pede a ele credenciais de 1 h pela tabela de sinal
        const doPc = await icePeloPc().catch(() => null);
        if (doPc?.turn && doPc.iceServers?.length) { lista = doPc.iceServers; turn = true; }
      }
      if (Array.isArray(lista) && lista.length) {
        iceTurn = turn;
        setTimeout(() => { iceProm = null; }, 30 * 60 * 1000);   // credenciais valem 1 h: renova a cada 30 min
        return lista;
      }
    } catch (_) { }
    setTimeout(() => { iceProm = null; }, 60 * 1000);
    return ICE_STUN;
  })();
  return iceProm;
}

async function icePeloPc() {
  const id = await novoSinal('ice?');
  const fim = Date.now() + 5000;
  while (Date.now() < fim) {
    const resposta = await lerResposta(id, fim - Date.now());
    if (resposta) return JSON.parse(resposta);
  }
  return null;
}

async function iniciar() {
  porPc = !!(LU && LU.pareado());
  if (porPc) uid = LU.usuario()?.id || 'pc';
  else {
    const conf = cfg.url ? cfg : (window.getSupabaseAgendaConfig ? window.getSupabaseAgendaConfig() : {});
    url = conf.url || 'https://uabpevnjfcwidbjscowq.supabase.co';
    key = conf.publishableKey || 'sb_publishable_SHH7EV0MT5grOTdCFM-V-w_FqPrtzPh';
    const { createClient } = await import(MODULE_URL);
    sb = createClient(url, key, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false } });
    const { data } = await sb.auth.getSession();
    uid = data?.session?.user?.id;
    if (!uid) { location.replace('./?locked=1'); return; }
  }
  setInterval(status, 4000);
  if (TELA_N > 1) { document.title = `PC remoto · Tela ${TELA_N}`; document.querySelector('.head h1').textContent = `PC remoto · Tela ${TELA_N}`; }
  el('vazio').textContent = 'Abrindo a tela do PC…';
  modoFoto();       // imagem já na primeira volta
  if (porPc && 'VideoDecoder' in window) fluxoHttps();   // vídeo pelo mesmo https da agenda: não depende do WebRTC
  carregarIce();    // credenciais TURN já a caminho
  tentarVideo();    // e o vídeo em paralelo
}

async function tentarVideo() {
  if (video || tentando || document.hidden) return;
  tentando = true; clearTimeout(retry); status();
  try { await conectarVideo(LIMITE_VIDEO_MS); }
  catch (e) { console.warn('vídeo:', e.message); fechar(); novaTentativa(); }
  finally { tentando = false; status(); }
}

function novaTentativa() {
  clearTimeout(retry);
  retry = setTimeout(() => { if (!video && !document.hidden) tentarVideo(); }, fluxo ? 180000 : NOVA_TENTATIVA_MS);   // com o vídeo por https no ar, insiste menos no direto
}

// ---------------------------------------------------------------- vídeo ao vivo (WebRTC)
async function conectarVideo(limite) {
  const ice = await carregarIce();
  if (iceTurn) limite = Math.max(limite, 12000);   // via relay o ICE precisa de um pouco mais
  const fim = Date.now() + limite, restante = () => fim - Date.now();
  fechar();
  pc = new RTCPeerConnection({ iceServers: ice });
  const tr = pc.addTransceiver('video', { direction: 'recvonly' });
  try {   // H.264 primeiro: o PC codifica bem mais rápido
    const cs = RTCRtpReceiver.getCapabilities('video').codecs;
    const h = cs.filter(c => /h264/i.test(c.mimeType));
    if (h.length) tr.setCodecPreferences([...h, ...cs.filter(c => !/h264/i.test(c.mimeType))]);
  } catch (_) { }
  dc = pc.createDataChannel('controle', { ordered: true });
  dc.onopen = () => { enviar({ t: 'telas' }); setTimeout(() => { if (el('telas').hidden) enviar({ t: 'telas' }); }, 2000); };   // 04/12/2026: o PC diz quantas telas tem (a 2ª é o monitor virtual)
  dc.onmessage = e => { try { const m = JSON.parse(e.data); if (m.t === 'telas') mostrarTelas(m); else if (m.t === 'aviso') aviso(m.texto); } catch (_) { } };
  pc.ontrack = e => {
    const v = el('video');
    v.srcObject = e.streams[0] || new MediaStream([e.track]);
    v.play().catch(() => { });
  };
  pc.onconnectionstatechange = () => {
    status();
    if (video && pc && ['failed', 'disconnected', 'closed'].includes(pc.connectionState)) {   // o vídeo caiu: volta para a foto
      fechar(); modoFoto(); novaTentativa(); if (porPc && 'VideoDecoder' in window) fluxoHttps();
    }
  };
  // 23/12/2026: em rede fechada o caminho de retransmissão (relay) demora mais de 2 s e o pedido saía sem ele: o vídeo nunca abria.
  let relay = false; const erros = new Set();
  pc.addEventListener('icecandidateerror', e => { if (erros.size < 6) erros.add(`${e.errorCode}@${String(e.url || '').replace(/[^\w:.?=-]/g, '')}`); });
  await new Promise(ok => {
    const t = setTimeout(ok, iceTurn ? 9000 : 1200);
    const pronto = () => { clearTimeout(t); ok(); };
    pc.addEventListener('icecandidate', e => { if (/ typ relay/.test(e.candidate?.candidate || '')) { relay = true; setTimeout(pronto, 150); } });
    pc.addEventListener('icegatheringstatechange', () => { if (pc.iceGatheringState === 'complete') pronto(); });
    pc.createOffer().then(o => pc.setLocalDescription(o)).catch(pronto);
  });
  const diag = `a=x-diag:turn=${iceTurn ? 1 : 0};relay=${relay ? 1 : 0};${[...erros].join(',')}\r\n`;   // vai para o log do PC; o SDP ignora
  const sid = await novoSinal((TELA_N > 1 ? `tela:${TELA_N}\n` : '') + pc.localDescription.sdp + diag);
  let resposta = '';
  while (!resposta && restante() > 0) resposta = await lerResposta(sid, restante());   // o PC responde em ~1,5 s
  if (!resposta) throw new Error('o PC não respondeu a tempo');
  const meu = pc;
  await pc.setRemoteDescription({ type: 'answer', sdp: resposta });
  while (pc === meu && pc.connectionState !== 'connected' && restante() > 0) await esperar(200);
  if (pc !== meu || pc.connectionState !== 'connected') throw new Error('sem conexão direta em ' + Math.round(limite / 1000) + ' s');
  video = true; foto = false; pararFluxo(); clearInterval(timerAtivo); timerAtivo = null;
  el('img').hidden = true; el('video').hidden = false; el('vazio').hidden = true;
  Promise.resolve(marcarAtivo(0)).then(() => { });   // o PC para de mandar fotos
  medirFps();
}

function fechar() {
  try { dc?.close(); pc?.close(); } catch (_) { }
  pc = null; dc = null; video = false;
  const tb = document.getElementById('telas'); if (tb) tb.hidden = true;   // em modo foto só existe a tela principal
}

function medirFps() {
  const v = el('video');
  if (!v.requestVideoFrameCallback) return;
  let n = 0, t0 = performance.now();
  const conta = () => {
    n++;
    const dt = performance.now() - t0;
    if (dt > 2000) { fps = Math.round(n * 1000 / dt); n = 0; t0 = performance.now(); status(); }
    if (video) v.requestVideoFrameCallback(conta);
  };
  v.requestVideoFrameCallback(conta);
}

// ---------------------------------------------------------------- vídeo por https (23/12/2026)
// Rede do trabalho não deixa passar o WebRTC. O PC manda H.264 num fetch sem fim (/api/pc/video) e o WebCodecs desenha
// no <canvas>; mouse e teclado vão em lotes por /api/pc/controle, com o nº do último quadro mostrado (sem ele o PC espera).
let fluxo = false, fx = null;
const cv = el('cv'), aoVivo = () => video || fluxo;
function pararFluxo() {
  const f = fx; fx = null; fluxo = false; cv.hidden = true;
  if (f) { f.ctrl.abort(); clearInterval(f.timer); try { f.dec?.close(); } catch (_) { } }
}
async function fluxoHttps() {
  if (fx) return;
  let falhas = 0;
  while (!video && !fx) {
    if (document.hidden) { await esperar(1000); continue; }
    const f = fx = { id: [...crypto.getRandomValues(new Uint8Array(12))].map(b => b.toString(16).padStart(2, '0')).join(''), ctrl: new AbortController(), ack: 0, dito: 0, seq: 0, voo: 0, fila: [], n: 0, em: performance.now() };
    let ok = false;
    try { ok = await lerFluxo(f); } catch (e) { ok = f.n > 0; if (e.name !== 'AbortError') console.warn('fluxo:', e.message); }
    clearInterval(f.timer); try { f.dec?.close(); } catch (_) { }
    if (fx !== f) return;          // o vídeo direto assumiu
    fx = null;
    falhas = ok ? 0 : falhas + 1;
    if (!ok) { fluxo = false; cv.hidden = true; if (!video) modoFoto(); await esperar(Math.min(30000, 1500 * falhas)); }
  }
}
async function lerFluxo(f) {
  await LU.pedir('/api/pc/estado');                // descobre se vai pelo túnel ou pela ponte
  const base = await LU.endereco();
  // POST de propósito: o túnel rápido da Cloudflare segura resposta contínua de GET até o fim (cloudflared #1449)
  const r = await fetch(`${base}/api/pc/video?tela=${TELA_N}&id=${f.id}`, { method: 'POST', headers: { Authorization: `Bearer ${LU.cfg().token}` }, cache: 'no-store', signal: f.ctrl.signal });
  if (!r.ok || !r.body) throw new Error('vídeo por https: ' + r.status);
  const cx = cv.getContext('2d', { alpha: false, desynchronized: true });
  f.dec = new VideoDecoder({
    output: q => {
      if (cv.width !== q.displayWidth || cv.height !== q.displayHeight) { cv.width = q.displayWidth; cv.height = q.displayHeight; }
      cx.drawImage(q, 0, 0); f.ack = q.timestamp; q.close(); f.n++;
      if (!fluxo && fx === f) {
        fluxo = true; foto = false; clearInterval(timerAtivo); timerAtivo = null; marcarAtivo(0);
        cv.hidden = false; el('img').hidden = true; el('vazio').hidden = true; enviar({ t: 'telas' }); status();
      }
    },
    error: e => { console.warn('decodificador:', e.message); f.ctrl.abort(); }
  });
  f.timer = setInterval(() => {
    const t = performance.now();
    if (f.ack !== f.dito || t - f.em > 3000) mandarFluxo(f, true);
    if (t - f.visto > 9000) f.ctrl.abort();        // o PC manda sinal a cada 2 s; sem nada, recomeça
    if (t - (f.t0 || 0) > 2000) { fps = Math.round((f.n - (f.n0 || 0)) * 1000 / (t - (f.t0 || t - 2000))); f.n0 = f.n; f.t0 = t; status(); }
  }, 150);
  f.visto = performance.now();
  const lei = r.body.getReader();
  let buf = new Uint8Array(0);
  for (;;) {
    const { done, value } = await lei.read();
    if (done) return f.n > 0;
    f.visto = performance.now();
    if (buf.length) { const j = new Uint8Array(buf.length + value.length); j.set(buf); j.set(value, buf.length); buf = j; } else buf = value;
    let p = 0;
    while (buf.length - p >= 9) {
      const d = new DataView(buf.buffer, buf.byteOffset + p, 9), tam = d.getUint32(0), chave = d.getUint8(4), num = d.getUint32(5);
      if (buf.length - p < 9 + tam) break;
      if (tam) {
        const q = buf.slice(p + 9, p + 9 + tam);
        if (chave && f.dec.state === 'unconfigured') f.dec.configure({ codec: codecDo(q), optimizeForLatency: true });
        if (f.dec.state === 'configured') f.dec.decode(new EncodedVideoChunk({ type: chave ? 'key' : 'delta', timestamp: num, data: q }));
      }
      p += 9 + tam;
    }
    buf = buf.slice(p);
  }
}
function codecDo(q) {   // perfil e nível saem do próprio vídeo (SPS)
  for (let i = 0; i + 7 < q.length; i++) if (!q[i] && !q[i + 1] && q[i + 2] === 1 && (q[i + 3] & 31) === 7) return 'avc1.' + [q[i + 4], q[i + 5], q[i + 6]].map(b => b.toString(16).padStart(2, '0')).join('');
  return 'avc1.42E028';
}
async function mandarFluxo(f, soAck) {   // até 3 pedidos no ar; o PC põe em ordem pelo seq
  if (fx !== f || f.voo >= 3 || (soAck && f.voo && f.fila.length === 0)) return;
  const msgs = f.fila.splice(0), corpo = { id: f.id, ack: f.ack, msgs };
  if (msgs.length) corpo.seq = ++f.seq;
  f.dito = f.ack; f.em = performance.now(); f.voo++;
  try {
    const r = await LU.pedir('/api/pc/controle', { method: 'POST', body: corpo, timeout: 8000 });
    for (const m of r.r || []) if (m.t === 'telas') mostrarTelas(m); else if (m.t === 'aviso') aviso(m.texto);
  } catch (_) { }
  f.voo--;
  if (f.fila.length) mandarFluxo(f);
}

// ---------------------------------------------------------------- modo foto (reserva)
function modoFoto() {
  if (fluxo || foto || TELA_N > 1) return;   // a foto de reserva só existe da Tela 1
  foto = true;
  manterAtivo(); clearInterval(timerAtivo); timerAtivo = setInterval(manterAtivo, 20000);
  quadros();
}

async function manterAtivo() {   // avisa o pc_remoto.py que tem alguém olhando (vale 60 s)
  if (document.hidden || !foto) return;
  await marcarAtivo(60);
}

async function quadros() {
  while (foto) {
    if (document.hidden) { await esperar(1000); continue; }
    if (porPc) {   // long-poll curto (até 8 s): volta assim que o PC manda um quadro novo
      let pausa = 1000;
      try {
        const r = await LU.pedir(`/api/pc/quadro?desde=${seqQuadro}&espera=8`, { resposta: 'blob', timeout: 15000 });
        const n = Number(r.headers.get('X-Quadro-Seq'));
        pausa = Number.isFinite(n) && n > 0 ? 0 : 450;   // sem o número (cabeçalho cortado), pergunta com calma
        if (pausa === 0) seqQuadro = n;
        if (r.blob && r.blob.size) {
          const novo = URL.createObjectURL(r.blob), img = el('img');
          img.onload = () => { if (urlAtual) URL.revokeObjectURL(urlAtual); urlAtual = novo; };
          img.src = novo; img.hidden = false; el('vazio').hidden = true; quadroOk = Date.now();
        }
      } catch (_) { }
      await esperar(pausa);
      continue;
    }
    try {
      const { data: s } = await sb.auth.getSession();
      const r = await fetch(`${url}/storage/v1/object/authenticated/pc-remoto/${uid}/tela.jpg?t=${Date.now()}`, {
        headers: { Authorization: `Bearer ${s?.session?.access_token}`, apikey: key }, cache: 'no-store' });
      if (r.ok) {
        const novo = URL.createObjectURL(await r.blob()), img = el('img');
        img.onload = () => { if (urlAtual) URL.revokeObjectURL(urlAtual); urlAtual = novo; };
        img.src = novo; img.hidden = false; el('vazio').hidden = true; quadroOk = Date.now();
      }
    } catch (_) { }
    await esperar(450);
  }
}

async function status() {
  if (video && pc?.connectionState === 'connected') {
    el('status').innerHTML = `<span class="dot on"></span>Vídeo ao vivo${fps ? ` · ${fps} q/s` : ''}`;
    return;
  }
  if (fluxo) { el('status').innerHTML = `<span class="dot on"></span>Vídeo ao vivo · rede do trabalho${fps ? ` · ${fps} q/s` : ''}`; return; }
  let seg = Infinity;
  if (porPc) {
    const e = await LU.pedir('/api/pc/estado').catch(() => null);
    const vs = [e?.visto_ha, e?.rtc_visto_ha].filter(v => typeof v === 'number');
    if (vs.length) seg = Math.min(...vs);
  } else {
    const { data } = await sb.from('pc_remoto_estado').select('pc_visto').maybeSingle();
    seg = data?.pc_visto ? (Date.now() - new Date(data.pc_visto)) / 1000 : Infinity;
  }
  el('status').innerHTML = seg < 15
    ? `<span class="dot on"></span>PC online · ${foto ? (Date.now() - quadroOk < 6000 ? (tentando ? 'foto · conectando vídeo…' : 'modo foto · toque aqui p/ vídeo') : 'aguardando tela…') : 'conectando…'}`
    : `<span class="dot"></span>PC offline${isFinite(seg) ? ` há ${Math.round(seg / 60)} min` : ''}`;
}
el('status').addEventListener('click', () => { if (!video && !tentando) { clearTimeout(retry); tentarVideo(); } });

// ---------------------------------------------------------------- controle
function enviar(m) {
  if (dc && dc.readyState === 'open') { dc.send(JSON.stringify(m)); return; }
  if (fluxo && fx) {
    const u = fx.fila[fx.fila.length - 1];
    if (m.t === 'move' && u?.t === 'move') fx.fila[fx.fila.length - 1] = m; else fx.fila.push(m);   // só a última posição importa
    mandarFluxo(fx); return;
  }
  // modo foto: só os comandos que a fila do pc_remoto.py entende
  const xy = 'x' in m ? { x: m.x, y: m.y } : {};
  if (m.t === 'click') comando({ tipo: m.b === 'right' ? 'direito' : m.n === 2 ? 'duplo' : 'clique', ...xy });
  else if (m.t === 'wheel') comando({ tipo: 'scroll', ...xy, valor: String(m.d) });
  else if (m.t === 'key') comando({ tipo: 'tecla', valor: m.k });
  else if (m.t === 'text') comando({ tipo: 'texto', valor: m.s });
}

function posicao(e, alvo, livre) {   // ponto tocado → coordenada 0–1 da tela do PC (desconta as faixas pretas do vídeo)
  const r = alvo.getBoundingClientRect();
  const vw = alvo.videoWidth || alvo.naturalWidth || (alvo === cv && cv.width) || 16, vh = alvo.videoHeight || alvo.naturalHeight || (alvo === cv && cv.height) || 9;
  const s = Math.min(r.width / vw, r.height / vh), w = vw * s, h = vh * s;
  const x = (e.clientX - r.left - (r.width - w) / 2) / w, y = (e.clientY - r.top - (r.height - h) / 2) / h;
  // 04/12/2026: arrastando com o mouse, passa da borda (até -1 ou 2) e o PC leva o cursor para a tela vizinha
  if (livre) return { x: Math.min(2, Math.max(-1, x)), y: Math.min(2, Math.max(-1, y)) };
  return { x: lim(x), y: lim(y) };
}
let mouseApertado = false;

function marcar(cx, cy) {
  const m = el('marca'); m.style.left = cx + 'px'; m.style.top = cy + 'px';
  m.style.transition = 'none'; m.style.opacity = 1;
  requestAnimationFrame(() => { m.style.transition = 'opacity .6s'; m.style.opacity = 0; });
}

function cliqueDoModo(p) {
  enviar({ t: 'click', b: modo === 'direito' ? 'right' : 'left', n: modo === 'duplo' ? 2 : 1, ...p });
  if (modo !== 'clique') escolherModo('clique');   // 2× e direito valem para um toque só
}

// ---- zoom: dois dedos ampliam e movem (transform nas mídias); o botão Zoom alterna 1× → 2× → 3×
let zoom = 1, tx = 0, ty = 0;
const midias = () => [el('img'), el('video'), cv];
function aplicarZoom() {
  const r = el('tela').getBoundingClientRect();
  zoom = Math.min(6, Math.max(1, zoom));
  tx = Math.min(0, Math.max(r.width * (1 - zoom), tx)); ty = Math.min(0, Math.max(r.height * (1 - zoom), ty));
  if (zoom === 1) { tx = 0; ty = 0; }
  midias().forEach(m => { m.style.transform = zoom === 1 ? '' : `translate(${tx}px,${ty}px) scale(${zoom})`; });
}
function zoomEm(z, cx, cy) {   // mantém o ponto (cx,cy), em coordenadas da área da tela, parado
  const c = { x: (cx - tx) / zoom, y: (cy - ty) / zoom };
  zoom = z; tx = cx - zoom * c.x; ty = cy - zoom * c.y; aplicarZoom();
}
window.addEventListener('resize', aplicarZoom);
const dedos = new Map();
let pinca = null;
function dedosPonto() {
  const r = el('tela').getBoundingClientRect(), [a, b] = [...dedos.values()];
  return { mx: (a.x + b.x) / 2 - r.left, my: (a.y + b.y) / 2 - r.top, d: Math.hypot(a.x - b.x, a.y - b.y) || 1 };
}

// Toque (celular): toque = clique · segurar = direito · arrastar = arrastar com o botão esquerdo · dois dedos = zoom

// Mouse (computador): movimento, botões e rodinha vão direto, igual a estar no PC.
let toque = null, pendente = null;
function ligar(alvo) {
  alvo.addEventListener('contextmenu', e => e.preventDefault());
  alvo.addEventListener('pointerdown', e => {
    if (e.pointerType === 'touch') {
      dedos.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (dedos.size === 2) {   // começou o zoom: cancela o toque/arrasto de um dedo
        if (toque?.arrasto) enviar({ t: 'up', b: 'left', ...ultimoXY });
        clearTimeout(toque?.timer); toque = null;
        pinca = { ...dedosPonto(), z: zoom, tx, ty }; return;
      }
      if (dedos.size > 2) return;
    }
    const p = posicao(e, alvo); ultimoXY = p;
    if (e.pointerType === 'mouse' && aoVivo()) {
      enviar({ t: 'down', b: ['left', 'middle', 'right'][e.button] || 'left', ...p });
      mouseApertado = true; alvo.setPointerCapture(e.pointerId); e.preventDefault(); return;
    }
    toque = { x: e.clientX, y: e.clientY, p, arrasto: false, feito: false };
    toque.timer = setTimeout(() => { if (toque && !toque.arrasto) { toque.feito = true; marcar(e.clientX, e.clientY); enviar({ t: 'click', b: 'right', ...p }); } }, 600);
  });
  alvo.addEventListener('pointermove', e => {
    if (e.pointerType === 'touch' && dedos.has(e.pointerId)) {
      dedos.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pinca && dedos.size === 2) {
        const n = dedosPonto(), z = Math.min(6, Math.max(1, pinca.z * n.d / pinca.d));
        const c = { x: (pinca.mx - pinca.tx) / pinca.z, y: (pinca.my - pinca.ty) / pinca.z };
        zoom = z; tx = n.mx - z * c.x; ty = n.my - z * c.y; aplicarZoom(); return;
      }
    }
    const p = posicao(e, alvo, e.pointerType === 'mouse' && mouseApertado);   // arrastando: pode sair pela borda
    if (e.pointerType === 'mouse' && aoVivo()) {   // um movimento por quadro de tela, no máximo
      if (!pendente) requestAnimationFrame(() => { enviar({ t: 'move', ...pendente }); pendente = null; });
      pendente = p; return;
    }
    if (!toque || toque.feito || !aoVivo()) return;
    if (!toque.arrasto && Math.hypot(e.clientX - toque.x, e.clientY - toque.y) > 12) {
      toque.arrasto = true; clearTimeout(toque.timer);
      enviar({ t: 'down', b: 'left', ...toque.p });
    }
    if (toque.arrasto) enviar({ t: 'move', ...p });
  });
  alvo.addEventListener('pointerup', e => {
    if (e.pointerType === 'touch') {
      const eraPinca = !!pinca;
      dedos.delete(e.pointerId);
      if (eraPinca) { if (dedos.size < 2) pinca = null; if (dedos.size === 0) toque = null; return; }
    }
    const p = posicao(e, alvo, e.pointerType === 'mouse' && mouseApertado);
    if (e.pointerType === 'mouse') mouseApertado = false;
    if (e.pointerType === 'mouse' && aoVivo()) { enviar({ t: 'up', b: ['left', 'middle', 'right'][e.button] || 'left', ...p }); return; }
    if (!toque) return;
    clearTimeout(toque.timer);
    if (toque.arrasto) enviar({ t: 'up', b: 'left', ...p });
    else if (!toque.feito && Math.hypot(e.clientX - toque.x, e.clientY - toque.y) <= 12) { marcar(e.clientX, e.clientY); ultimoXY = p; cliqueDoModo(p); }
    toque = null;
  });
  alvo.addEventListener('pointercancel', e => {
    dedos.delete(e.pointerId); if (dedos.size < 2) pinca = null; if (toque?.arrasto) enviar({ t: 'up', b: 'left', ...ultimoXY }); clearTimeout(toque?.timer); toque = null; });
  alvo.addEventListener('wheel', e => {
    e.preventDefault();
    enviar({ t: 'wheel', d: -Math.sign(e.deltaY) * Math.max(1, Math.round(Math.abs(e.deltaY) / 100)), ...posicao(e, alvo) });
  }, { passive: false });
}
ligar(el('video')); ligar(el('img')); ligar(cv);

function escolherModo(m) {
  modo = m;
  el('modos').querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.modo === m));
}
el('modos').addEventListener('click', e => { const b = e.target.closest('[data-modo]'); if (b) escolherModo(b.dataset.modo); });

// Segunda tela (04/12/2026): o PC tem um monitor virtual à direita da tela principal. Escolher "Tela 2" mostra e
// controla só ela, e com "Tela cheia" o celular/notebook vira um segundo monitor do PC.
function aviso(texto) {   // recado curto do PC (ex.: "janela levada para a tela 2"), some em 2,5 s
  let t = document.getElementById('aviso');
  if (!t) { t = document.createElement('div'); t.id = 'aviso'; t.style.cssText = 'position:fixed;left:50%;top:70px;transform:translateX(-50%);z-index:9;background:rgba(28,30,35,.92);border:1px solid #343943;border-radius:12px;padding:8px 14px;font-size:14px;pointer-events:none;transition:opacity .4s'; document.body.appendChild(t); }
  t.textContent = texto; t.style.opacity = '1';
  clearTimeout(aviso.timer); aviso.timer = setTimeout(() => { t.style.opacity = '0'; }, 2500);
}

function mostrarTelas(m) {
  const box = el('telas');
  const lista = m.lista || [];
  box.hidden = lista.length < 2;
  // cada tela abre em outra janela/aba com conexão própria (as duas ficam ao vivo juntas)
  box.innerHTML = lista.map(t => t.n === m.atual
    ? `<button type="button" class="on" title="${t.w}×${t.h}${t.principal ? ' (principal)' : ''}">Tela ${t.n + 1}</button>`
    : `<a class="tela-link" href="./pc.html${t.n ? `?tela=${t.n + 1}` : ''}" target="pc-tela-${t.n + 1}" title="Abrir a Tela ${t.n + 1} em outra janela (${t.w}×${t.h})">Tela ${t.n + 1} ↗</a>`).join('');
}
function telaCheia(ligar) {   // esconde cabeçalho e barras; no iPhone (sem API de tela cheia) vale só o modo da página
  document.body.classList.toggle('cheia', ligar);
  if (ligar && !document.fullscreenElement) {
    (document.documentElement.requestFullscreen?.({ navigationUI: 'hide' }) || Promise.resolve()).catch(() => { });
    try { screen.orientation?.lock?.('landscape').catch(() => { }); } catch (_) { }
  } else if (!ligar && document.fullscreenElement) document.exitFullscreen?.();
}
el('cheia').addEventListener('click', () => telaCheia(true));
el('sairCheia').addEventListener('click', () => telaCheia(false));
document.addEventListener('fullscreenchange', () => { if (!document.fullscreenElement) document.body.classList.remove('cheia'); });

document.querySelector('.barra').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.id === 'zoom') { const r = el('tela').getBoundingClientRect(); zoomEm(zoom >= 3 ? 1 : zoom < 2 ? 2 : 3, r.width / 2, r.height / 2); return; }
  if (b.dataset.janela) { enviar({ t: 'janela', para: Number(b.dataset.janela) }); return; }   // leva a janela ativa para a outra tela
  if (b.dataset.tecla) enviar({ t: 'key', k: b.dataset.tecla });
  if (b.dataset.scroll) enviar({ t: 'wheel', d: Number(b.dataset.scroll), ...ultimoXY });
});

el('form').addEventListener('submit', e => {
  e.preventDefault();
  const t = el('txt').value;
  if (!t) return;
  enviar({ t: 'text', s: t.slice(0, 2000) });
  el('txt').value = '';
});

// Teclado físico (computador): fora do campo de texto, as teclas vão direto para o PC
const ESPECIAIS = { Enter: 'enter', Backspace: 'backspace', Tab: 'tab', Escape: 'esc', Delete: 'delete', Home: 'home', End: 'end',
  PageUp: 'pageup', PageDown: 'pagedown', ArrowLeft: 'left', ArrowUp: 'up', ArrowRight: 'right', ArrowDown: 'down', F5: 'f5', F11: 'f11', ' ': 'space' };
document.addEventListener('keydown', e => {
  if (e.target === el('txt') || !(aoVivo() || foto)) return;
  const mods = [e.ctrlKey && 'ctrl', e.altKey && 'alt', e.metaKey && 'win'].filter(Boolean);
  if (!mods.length && e.key.length === 1) { enviar({ t: 'text', s: e.key }); e.preventDefault(); return; }
  const k = ESPECIAIS[e.key] || (e.key.length === 1 ? e.key.toLowerCase() : '');
  if (!k) return;
  enviar({ t: 'key', k: [...mods, ...(e.shiftKey && mods.length ? ['shift'] : []), k].join('+') });
  e.preventDefault();
});

document.addEventListener('visibilitychange', async () => {
  if (document.hidden) {   // saiu da página: libera o PC
    clearTimeout(retry);
    if (video) { fechar(); foto = false; }
    pararFluxo();
    await marcarAtivo(0);
  } else {
    if (!video && !foto) modoFoto(); else if (foto) manterAtivo();
    if (!video && porPc && 'VideoDecoder' in window) fluxoHttps();
    if (!video) tentarVideo();
  }
});

iniciar().catch(err => { el('vazio').textContent = 'Erro: ' + err.message; });
