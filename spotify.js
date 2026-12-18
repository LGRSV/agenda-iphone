// Aba Spotify: login OAuth PKCE direto do navegador (sem servidor e sem segredo) + Web API + Web Playback SDK.
// Redirect URI cadastrada no painel do Spotify: https://lgrsv.github.io/agenda-iphone/spotify.html
(function () {
  'use strict';
  // === TROCAR AQUI pelo Client ID do app criado em developer.spotify.com/dashboard ===
  const CLIENT_ID = 'COLE_O_CLIENT_ID_AQUI';
  const REDIRECT = location.origin + location.pathname.replace(/[^/]*$/, '') + 'spotify.html';
  const SCOPES = ['user-read-playback-state', 'user-modify-playback-state', 'user-read-currently-playing', 'streaming', 'user-read-email', 'user-read-private', 'playlist-read-private'].join(' ');
  const K = 'agenda_spotify_v1', KV = 'agenda_spotify_verifier';
  const API = 'https://api.spotify.com/v1';
  const $ = id => document.getElementById(id);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const getTok = () => { try { return JSON.parse(localStorage.getItem(K) || 'null'); } catch (_) { return null; } };
  const setTok = t => localStorage.setItem(K, JSON.stringify(t));
  let sdkId = null, estado = null, ultimoPoll = 0;

  // ---------- PKCE ----------
  const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  function aleatorio(n) { return b64(crypto.getRandomValues(new Uint8Array(n))).slice(0, 64); }
  async function urlAutorizacao() {
    const verifier = aleatorio(64);
    sessionStorage.setItem(KV, verifier); localStorage.setItem(KV, verifier);
    const challenge = b64(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
    const p = new URLSearchParams({ client_id: CLIENT_ID, response_type: 'code', redirect_uri: REDIRECT, scope: SCOPES, code_challenge_method: 'S256', code_challenge: challenge });
    return 'https://accounts.spotify.com/authorize?' + p;
  }
  async function pedirToken(corpo) {
    const r = await fetch('https://accounts.spotify.com/api/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: CLIENT_ID, ...corpo }) });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error_description || j.error || 'Falha no login');
    const antigo = getTok() || {};
    setTok({ access: j.access_token, refresh: j.refresh_token || antigo.refresh, exp: Date.now() + (j.expires_in - 60) * 1000 });
  }
  async function token() {
    let t = getTok(); if (!t) throw new Error('Sem login');
    if (Date.now() > t.exp) { await pedirToken({ grant_type: 'refresh_token', refresh_token: t.refresh }); t = getTok(); }
    return t.access;
  }
  async function api(metodo, rota, corpo) {
    const r = await fetch(API + rota, { method: metodo, headers: { Authorization: 'Bearer ' + await token(), 'Content-Type': 'application/json' }, body: corpo ? JSON.stringify(corpo) : undefined });
    if (r.status === 204 || r.status === 202) return null;
    const txt = await r.text(); let j = null; try { j = txt ? JSON.parse(txt) : null; } catch (_) {}
    if (!r.ok) { const e = new Error((j && j.error && j.error.message) || 'Erro ' + r.status); e.status = r.status; e.reason = j && j.error && j.error.reason; throw e; }
    return j;
  }
  const falha = e => { $('erro').textContent = e.reason === 'NO_ACTIVE_DEVICE' ? 'Nenhum dispositivo ativo: escolha um em "Dispositivos".' : e.status === 403 ? 'O Spotify exige conta Premium para controlar a reprodução.' : e.message; };
  const acao = (m, r, c) => api(m, r, c).then(() => { $('erro').textContent = ''; setTimeout(atualizar, 400); }).catch(falha);

  // ---------- Tela ----------
  async function atualizar() {
    try {
      estado = await api('GET', '/me/player?additional_types=episode');
      const it = estado && estado.item;
      $('tit').textContent = it ? it.name : 'Nada tocando';
      $('art').textContent = it ? (it.artists ? it.artists.map(a => a.name).join(', ') : (it.show && it.show.name) || '') : '';
      const img = it && ((it.album && it.album.images) || it.images || [])[0];
      $('capa').src = img ? img.url : ''; $('capa').style.visibility = img ? '' : 'hidden';
      $('disp').textContent = estado && estado.device ? 'em ' + estado.device.name : '';
      $('bPlay').innerHTML = estado && estado.is_playing ? '&#9208;' : '&#9654;';
      $('barra').style.width = it && it.duration_ms ? (estado.progress_ms / it.duration_ms * 100) + '%' : '0';
      if (estado && estado.device && document.activeElement !== $('vol')) $('vol').value = estado.device.volume_percent;
      $('estado').textContent = 'Conectado';
    } catch (e) { falha(e); }
    listarDispositivos();
  }
  async function listarDispositivos() {
    try {
      const j = await api('GET', '/me/player/devices');
      const ds = j.devices || [];
      $('devs').innerHTML = ds.length ? ds.map(d => `<div class="item ${d.is_active ? 'ativo' : ''}" data-id="${esc(d.id)}"><div><b>${esc(d.name)}</b><small>${esc(d.type)}${d.is_active ? ' · tocando aqui' : ' · tocar aqui'}</small></div></div>`).join('')
        : '<p class="nota">Nenhum dispositivo. Abra o app Spotify no celular ou no PC (ou use este aparelho, se for compatível).</p>';
      $('devs').querySelectorAll('.item').forEach(el => el.onclick = () => acao('PUT', '/me/player', { device_ids: [el.dataset.id], play: true }));
    } catch (e) { falha(e); }
  }
  const tocar = (corpo) => acao('PUT', '/me/player/play' + (sdkId && !(estado && estado.device) ? '?device_id=' + sdkId : ''), corpo);
  function linha(img, a, b, dados) {
    return `<div class="item" data-p='${esc(JSON.stringify(dados))}'><img src="${esc(img || '')}" alt=""><div><b>${esc(a)}</b><small>${esc(b)}</small></div></div>`;
  }
  function ligarItens(el) { el.querySelectorAll('.item').forEach(i => i.onclick = () => tocar(JSON.parse(i.dataset.p))); }
  async function buscar() {
    const q = $('q').value.trim(); if (!q) { $('res').innerHTML = ''; return; }
    try {
      const j = await api('GET', '/search?type=track,playlist&limit=8&q=' + encodeURIComponent(q));
      const faixas = (j.tracks.items || []).map(t => linha((t.album.images[2] || t.album.images[0] || {}).url, t.name, t.artists.map(a => a.name).join(', '), { uris: [t.uri] }));
      const pls = (j.playlists.items || []).filter(Boolean).map(p => linha((p.images[0] || {}).url, p.name, 'Playlist', { context_uri: p.uri }));
      $('res').innerHTML = faixas.concat(pls).join('') || '<p class="nota">Nada encontrado.</p>';
      ligarItens($('res'));
    } catch (e) { falha(e); }
  }
  async function playlists() {
    try {
      const j = await api('GET', '/me/playlists?limit=30');
      $('pls').innerHTML = (j.items || []).map(p => linha((p.images && p.images[0] || {}).url, p.name, (p.tracks ? p.tracks.total : '') + ' músicas', { context_uri: p.uri })).join('') || '<p class="nota">Sem playlists.</p>';
      ligarItens($('pls'));
    } catch (e) { falha(e); }
  }

  // ---------- Web Playback SDK (este aparelho vira um dispositivo; não existe no iPhone) ----------
  function iniciarSdk() {
    const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    if (ios) { $('notaSdk').textContent = 'No iPhone o Spotify não deixa o navegador virar um dispositivo. Abra o app Spotify no iPhone (ele aparece na lista) ou escolha o PC de casa.'; return; }
    window.onSpotifyWebPlaybackSDKReady = () => {
      const p = new Spotify.Player({ name: 'Agenda Lagares', getOAuthToken: cb => token().then(cb), volume: 0.6 });
      p.addListener('ready', ({ device_id }) => { sdkId = device_id; $('notaSdk').textContent = 'Este aparelho aparece como "Agenda Lagares".'; listarDispositivos(); });
      p.addListener('player_state_changed', () => atualizar());
      ['initialization_error', 'authentication_error', 'account_error'].forEach(ev => p.addListener(ev, ({ message }) => { $('notaSdk').textContent = 'Este navegador não pôde virar dispositivo: ' + message; }));
      p.connect();
    };
    const s = document.createElement('script'); s.src = 'https://sdk.scdn.co/spotify-player.js'; document.head.appendChild(s);
  }

  // ---------- Início ----------
  function mostrar(logado) {
    $('telaLogin').hidden = logado; $('telaApp').hidden = !logado; $('bSair').hidden = !logado;
  }
  async function iniciar() {
    $('bSair').onclick = () => { localStorage.removeItem(K); location.replace('spotify.html'); };
    $('bEntrar').onclick = async () => {
      if (CLIENT_ID.startsWith('COLE')) { $('erroLogin').textContent = 'Falta o Client ID em spotify.js.'; return; }
      location.href = await urlAutorizacao();
    };
    const url = new URL(location.href), code = url.searchParams.get('code'), err = url.searchParams.get('error');
    if (code || err) history.replaceState(null, '', location.pathname);
    if (code) {
      try { await pedirToken({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, code_verifier: sessionStorage.getItem(KV) || localStorage.getItem(KV) }); localStorage.removeItem(KV); }
      catch (e) { $('erroLogin').textContent = e.message; }
    } else if (err) $('erroLogin').textContent = 'Login cancelado: ' + err;
    if (!getTok()) {
      mostrar(false); $('estado').textContent = 'Desconectado';
      $('notaCfg').textContent = CLIENT_ID.startsWith('COLE') ? 'Configuração pendente: criar o app no painel do Spotify e colocar o Client ID em spotify.js.' : '';
      return;
    }
    mostrar(true);
    $('bPlay').onclick = () => estado && estado.is_playing ? acao('PUT', '/me/player/pause') : tocar();
    $('bNext').onclick = () => acao('POST', '/me/player/next');
    $('bPrev').onclick = () => acao('POST', '/me/player/previous');
    $('vol').onchange = e => acao('PUT', '/me/player/volume?volume_percent=' + e.target.value);
    let t; $('q').oninput = () => { clearTimeout(t); t = setTimeout(buscar, 350); };
    iniciarSdk(); atualizar(); playlists();
    setInterval(() => { if (!document.hidden) atualizar(); }, 5000);
  }
  window.__spotify = { urlAutorizacao, REDIRECT, SCOPES };
  iniciar();
})();
