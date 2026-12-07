// Compartilhar tela (04/12/2026): mostra a tela de QUALQUER computador na agenda, só visualização, sem instalar nada.
// Quem compartilha usa getDisplayMedia e anuncia a sala em tela_salas (heartbeat de 10 s); quem assiste lista as salas
// com heartbeat < 30 s. Sinalização WebRTC sem trickle pela tabela tela_sinais (oferta/resposta com o SDP completo).
// Tudo com RLS: só o dono (owner_id = auth.uid()) vê e grava. O TURN vem do mesmo caminho do pc.js (Edge Function
// pc-turn ou o PC de casa respondendo "ice?" em pc_remoto_sinal), caindo para só STUN em 5 s.
const MODULE_URL = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';
const cfg = (window.AgendaSupabaseConfig || window.SUPABASE_AGENDA_CONFIG || {});
const el = id => document.getElementById(id);
const esperar = ms => new Promise(r => setTimeout(r, ms));

let sb, uid;

// ---------------------------------------------------------------- ICE / TURN (mesmo caminho do pc.js)
const ICE_STUN = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }];
let iceProm = null, iceTurn = false;
function carregarIce() {
  if (iceProm) return iceProm;
  iceProm = (async () => {
    const buscar = async () => {
      const r = await Promise.race([sb.functions.invoke('pc-turn', { body: {} }), esperar(2500).then(() => ({ error: new Error('lento') }))]);
      let lista = r?.data?.iceServers, turn = !!r?.data?.turn;
      if (!turn) {
        const doPc = await icePeloPc().catch(() => null);
        if (doPc?.turn && doPc.iceServers?.length) { lista = doPc.iceServers; turn = true; }
      }
      return Array.isArray(lista) && lista.length ? { lista, turn } : null;
    };
    try {   // no máximo 5 s; depois disso, só STUN
      const r = await Promise.race([buscar(), esperar(5000).then(() => null)]);
      if (r) {
        iceTurn = r.turn;
        setTimeout(() => { iceProm = null; }, 30 * 60 * 1000);
        return r.lista;
      }
    } catch (_) { }
    setTimeout(() => { iceProm = null; }, 60 * 1000);
    return ICE_STUN;
  })();
  return iceProm;
}
async function icePeloPc() {   // único uso de pc_remoto_sinal: o pedido "ice?", exatamente como o pc.js
  const { data: s, error } = await sb.from('pc_remoto_sinal').insert({ oferta: 'ice?' }).select('id').single();
  if (error) throw error;
  const fim = Date.now() + 4500;
  while (Date.now() < fim) {
    await esperar(300);
    const { data } = await sb.from('pc_remoto_sinal').select('resposta').eq('id', s.id).maybeSingle();
    if (data?.resposta) return JSON.parse(data.resposta);
  }
  return null;
}
function juntarIce(pc) {   // espera os candidatos (sem trickle)
  return new Promise(ok => {
    if (pc.iceGatheringState === 'complete') return ok();
    const t = setTimeout(ok, iceTurn ? 2000 : 1200);
    pc.addEventListener('icegatheringstatechange', () => { if (pc.iceGatheringState === 'complete') { clearTimeout(t); ok(); } });
  });
}
function preferirH264(tr, receptor) {
  try {
    const cs = (receptor ? RTCRtpReceiver : RTCRtpSender).getCapabilities('video').codecs;
    const h = cs.filter(c => /h264/i.test(c.mimeType));
    if (h.length) tr.setCodecPreferences([...h, ...cs.filter(c => !/h264/i.test(c.mimeType))]);
  } catch (_) { }
}

// ---------------------------------------------------------------- início e abas
async function iniciar() {
  const conf = cfg.url ? cfg : (window.getSupabaseAgendaConfig ? window.getSupabaseAgendaConfig() : {});
  const url = conf.url || 'https://uabpevnjfcwidbjscowq.supabase.co';
  const key = conf.publishableKey || 'sb_publishable_SHH7EV0MT5grOTdCFM-V-w_FqPrtzPh';
  const { createClient } = await import(MODULE_URL);
  sb = createClient(url, key, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false } });
  const { data } = await sb.auth.getSession();
  uid = data?.session?.user?.id;
  if (!uid) { (window.LoginUnico ? LoginUnico.semSupabase() : location.replace('./?locked=1')); return; }
  el('nome').value = localStorage.getItem('compartilhar_nome') || 'Notebook';
  carregarIce();
  limparVelhos();
  listarSalas(); setInterval(listarSalas, 3000);
}

document.querySelector('.abas').addEventListener('click', e => {
  const b = e.target.closest('[data-aba]'); if (!b) return;
  document.querySelectorAll('.abas .btn').forEach(x => x.classList.toggle('on', x === b));
  el('assistir').hidden = b.dataset.aba !== 'assistir';
  el('compartilhar').hidden = b.dataset.aba !== 'compartilhar';
});

async function limparVelhos() {   // só os próprios (a RLS garante): sinais > 10 min e salas sem heartbeat há > 2 min (menos a atual)
  try {
    await sb.from('tela_sinais').delete().lt('criado_em', new Date(Date.now() - 10 * 60 * 1000).toISOString());
    let q = sb.from('tela_salas').delete().lt('visto_em', new Date(Date.now() - 2 * 60 * 1000).toISOString());
    if (sala) q = q.neq('id', sala.id);
    await q;
  } catch (_) { }
}

// ---------------------------------------------------------------- MODO COMPARTILHAR
let stream = null, sala = null, hbTimer = null, pollTimer = null, limpaTimer = null;
const peers = new Map();   // sinal_id -> RTCPeerConnection

async function compartilhar() {
  if (stream) return;
  const nome = (el('nome').value || '').trim() || 'Notebook';
  el('nome').value = nome; localStorage.setItem('compartilhar_nome', nome);
  if (!navigator.mediaDevices?.getDisplayMedia) { el('infoComp').textContent = 'Este navegador não permite compartilhar a tela (no celular não funciona).'; return; }
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 60 } }, audio: false });
  } catch (e) { stream = null; el('infoComp').textContent = 'Compartilhamento cancelado.'; return; }
  const track = stream.getVideoTracks()[0];
  try { track.contentHint = 'detail'; } catch (_) { }
  track.onended = () => parar();
  const { data, error } = await sb.from('tela_salas').insert({ nome }).select('id').single();
  if (error) { el('infoComp').textContent = 'Erro ao abrir a sala: ' + error.message; pararMidia(); return; }
  sala = data;
  el('previa').srcObject = stream; el('previa').hidden = false;
  el('ligar').hidden = true; el('parar').hidden = false; el('nome').disabled = true;
  el('infoComp').innerHTML = '<span class="dot on"></span>Compartilhando como <b></b>. Abra a agenda em outro aparelho, aba Assistir.';
  el('infoComp').querySelector('b').textContent = nome;
  hbTimer = setInterval(() => { sb.from('tela_salas').update({ visto_em: new Date().toISOString() }).eq('id', sala.id).then(() => { }); }, 10000);
  pollTimer = setInterval(atenderPedidos, 1000);
  limpaTimer = setInterval(limparVelhos, 60000);
  limparVelhos();
}

let ocupado = false;
async function atenderPedidos() {
  if (!sala || ocupado) return;
  ocupado = true;
  try {
    const { data } = await sb.from('tela_sinais').select('id').eq('sala_id', sala.id).is('oferta', null);
    for (const s of data || []) if (!peers.has(s.id)) { peers.set(s.id, null); atender(s.id).catch(e => { console.warn('espectador:', e.message); fecharPeer(s.id); }); }
  } finally { ocupado = false; }
}

async function atender(id) {
  const ice = await carregarIce();
  const pc = new RTCPeerConnection({ iceServers: ice });
  peers.set(id, pc);
  const track = stream.getVideoTracks()[0];
  const tr = pc.addTransceiver(track, { direction: 'sendonly', streams: [stream] });
  preferirH264(tr, false);
  try {
    const p = tr.sender.getParameters();
    if (!p.encodings || !p.encodings.length) p.encodings = [{}];
    p.encodings[0].maxBitrate = 8000000; p.encodings[0].maxFramerate = 60;
    p.degradationPreference = 'maintain-resolution';
    await tr.sender.setParameters(p);
  } catch (_) { }
  pc.onconnectionstatechange = () => { if (['failed', 'closed'].includes(pc.connectionState)) fecharPeer(id); };
  await pc.setLocalDescription(await pc.createOffer());
  await juntarIce(pc);
  const { error } = await sb.from('tela_sinais').update({ oferta: pc.localDescription.sdp }).eq('id', id);
  if (error) throw error;
  const fim = Date.now() + 20000;
  let resposta = '';
  while (!resposta && Date.now() < fim && peers.get(id) === pc) {
    await esperar(700);
    const { data } = await sb.from('tela_sinais').select('resposta').eq('id', id).maybeSingle();
    resposta = data?.resposta || '';
  }
  if (peers.get(id) !== pc) return;
  if (!resposta) throw new Error('o espectador não respondeu');
  await pc.setRemoteDescription({ type: 'answer', sdp: resposta });
}

function fecharPeer(id) {
  const pc = peers.get(id);
  try { pc?.close(); } catch (_) { }
  peers.delete(id);
  sb.from('tela_sinais').delete().eq('id', id).then(() => { });
}

function pararMidia() {
  try { stream?.getTracks().forEach(t => { t.onended = null; t.stop(); }); } catch (_) { }
  stream = null;
}

async function parar() {
  if (!stream && !sala) return;
  clearInterval(hbTimer); clearInterval(pollTimer); clearInterval(limpaTimer);
  for (const id of [...peers.keys()]) { try { peers.get(id)?.close(); } catch (_) { } peers.delete(id); }
  pararMidia();
  const s = sala; sala = null;
  if (s) await sb.from('tela_salas').delete().eq('id', s.id);   // os sinais da sala somem junto (cascade)
  el('previa').srcObject = null; el('previa').hidden = true;
  el('ligar').hidden = false; el('parar').hidden = true; el('nome').disabled = false;
  el('infoComp').textContent = 'Compartilhamento encerrado.';
}
el('ligar').addEventListener('click', () => compartilhar());
el('parar').addEventListener('click', () => parar());
window.addEventListener('pagehide', () => { if (sala) { try { sb.from('tela_salas').delete().eq('id', sala.id).then(() => { }); } catch (_) { } } });

// ---------------------------------------------------------------- MODO ASSISTIR
async function listarSalas() {
  if (document.hidden || !sb) return;
  const corte = new Date(Date.now() - 30 * 1000).toISOString();
  const { data, error } = await sb.from('tela_salas').select('id,nome,visto_em').gt('visto_em', corte).order('criado_em', { ascending: false });
  const box = el('salas');
  if (error) { box.innerHTML = ''; const p = document.createElement('p'); p.className = 'muted'; p.textContent = 'Erro: ' + error.message; box.appendChild(p); return; }
  if (!data.length) { box.innerHTML = '<p class="muted">Nenhum computador compartilhando agora.</p>'; return; }
  box.innerHTML = '';
  for (const s of data) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'sala';
    b.innerHTML = '<span class="dot on"></span><b></b>';
    b.querySelector('b').textContent = s.nome;
    b.addEventListener('click', () => assistir(s));
    box.appendChild(b);
  }
}

let pcV = null, sinalV = null, fps = 0, seq = 0;
async function assistir(s) {
  const meu = ++seq;
  fecharVisao(false);
  el('visao').hidden = false; el('vazio').hidden = false; el('vazio').textContent = 'Conectando…';
  el('video').hidden = true; el('visNome').textContent = s.nome; el('visStatus').textContent = 'conectando…';
  try {
    const ice = await carregarIce();
    const { data, error } = await sb.from('tela_sinais').insert({ sala_id: s.id }).select('id').single();
    if (error) throw error;
    sinalV = data.id;
    let oferta = '';
    const fim = Date.now() + 20000;
    while (!oferta && Date.now() < fim && meu === seq) {
      await esperar(500);
      const { data: d } = await sb.from('tela_sinais').select('oferta').eq('id', sinalV).maybeSingle();
      oferta = d?.oferta || '';
    }
    if (meu !== seq) return;
    if (!oferta) throw new Error('o computador não respondeu (a tela ainda está sendo compartilhada?)');
    const pc = new RTCPeerConnection({ iceServers: ice });
    pcV = pc;
    pc.ontrack = e => {
      const v = el('video');
      v.srcObject = e.streams[0] || new MediaStream([e.track]);
      v.play().catch(() => { });
      v.hidden = false; el('vazio').hidden = true;
      medirFps();
    };
    pc.onconnectionstatechange = () => {
      if (pcV !== pc) return;
      if (pc.connectionState === 'connected') statusV();
      else if (['failed', 'disconnected', 'closed'].includes(pc.connectionState)) { el('visStatus').textContent = 'conexão encerrada'; el('vazio').hidden = false; el('vazio').textContent = 'A transmissão terminou.'; el('video').hidden = true; }
    };
    await pc.setRemoteDescription({ type: 'offer', sdp: oferta });
    await pc.setLocalDescription(await pc.createAnswer());
    await juntarIce(pc);
    const { error: e2 } = await sb.from('tela_sinais').update({ resposta: pc.localDescription.sdp }).eq('id', sinalV);
    if (e2) throw e2;
    const limite = Date.now() + (iceTurn ? 20000 : 15000);
    while (pcV === pc && pc.connectionState !== 'connected' && Date.now() < limite) await esperar(200);
    if (pcV === pc && pc.connectionState !== 'connected') throw new Error('sem conexão direta (rede bloqueando)');
  } catch (e) {
    if (meu !== seq) return;
    console.warn('assistir:', e.message);
    el('vazio').hidden = false; el('vazio').textContent = 'Erro: ' + e.message; el('visStatus').textContent = 'falhou';
  }
}

function statusV() {
  if (pcV?.connectionState === 'connected') el('visStatus').innerHTML = `<span class="dot on"></span>Ao vivo${fps ? ` · ${fps} q/s` : ''}`;
}
function medirFps() {
  const v = el('video');
  if (!v.requestVideoFrameCallback) return;
  const meuPc = pcV;
  let n = 0, t0 = performance.now();
  const conta = () => {
    if (pcV !== meuPc) return;
    n++;
    const dt = performance.now() - t0;
    if (dt > 2000) { fps = Math.round(n * 1000 / dt); n = 0; t0 = performance.now(); statusV(); }
    v.requestVideoFrameCallback(conta);
  };
  v.requestVideoFrameCallback(conta);
}

function fecharVisao(esconder = true) {
  seq++;
  try { pcV?.close(); } catch (_) { }
  pcV = null; fps = 0;
  if (sinalV) { sb.from('tela_sinais').delete().eq('id', sinalV).then(() => { }); sinalV = null; }
  const v = el('video'); v.srcObject = null;
  if (esconder) { telaCheia(false); el('visao').hidden = true; listarSalas(); }
}
el('fechar').addEventListener('click', () => fecharVisao());

function telaCheia(ligar) {   // igual ao pc.html
  document.body.classList.toggle('cheia', ligar);
  if (ligar && !document.fullscreenElement) {
    (document.documentElement.requestFullscreen?.({ navigationUI: 'hide' }) || Promise.resolve()).catch(() => { });
  } else if (!ligar && document.fullscreenElement) document.exitFullscreen?.();
}
el('cheia').addEventListener('click', () => telaCheia(true));
el('sairCheia').addEventListener('click', () => telaCheia(false));
document.addEventListener('fullscreenchange', () => { if (!document.fullscreenElement) document.body.classList.remove('cheia'); });

iniciar().catch(err => { el('salas').textContent = 'Erro: ' + err.message; });
