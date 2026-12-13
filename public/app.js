const $ = id => document.getElementById(id);
const socket = io();
const film = $('film');
const peers = new Map();
let joined, room, me, ice, state, offset = 0, hls, dash, P = film, loaded = null, localFile, media, screen;
const say = t => $('msg').textContent = t || '';
const now = () => Date.now() + offset;
const ask = (ev, data) => new Promise(res => socket.emit(ev, data, res));

async function getMedia() {
  if (media) return;
  const audio = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
  for (const c of [{ audio, video: { width: 640, height: 360 } }, { audio }])
    try { media = await navigator.mediaDevices.getUserMedia(c); break; } catch {}
  if (!media) { media = new MediaStream(); say('Fără cameră și microfon (permisiune refuzată sau lipsă HTTPS).'); }
  $('self').srcObject = media;
}

async function syncClock() {
  const a = Date.now(), server = await ask('time');
  offset = server - (a + Date.now()) / 2;
}

async function join(create) {
  await getMedia();
  const code = $('code').value.trim().toUpperCase();
  const res = await ask('join', { create, code, name: $('name').value, password: $('pw').value,
    token: create ? null : sessionStorage.getItem('t:' + code) });
  if (res.error) return say(res.error);
  me = res.me; ice = res.ice; offset = res.now - Date.now(); state = null;
  joined = { code: res.room.code, name: $('name').value };
  sessionStorage.setItem('t:' + joined.code, res.token);
  sessionStorage.setItem('last', JSON.stringify(joined));
  location.hash = joined.code;
  $('lobby').hidden = true; $('room').hidden = false; say('');
  onRoom(res.room);
  listDevices();
  syncClock();
}

function drop(sid) {
  const p = peers.get(sid);
  if (!p) return;
  p.pc.close(); p.tiles.forEach(t => t.remove()); peers.delete(sid);
}

function peer(sid) {
  if (peers.has(sid)) return peers.get(sid);
  const pc = new RTCPeerConnection({ iceServers: ice });
  const p = { pc, tiles: new Map(), polite: socket.id > sid, making: false, ignore: false };
  peers.set(sid, p);
  if (!p.polite) pc.createDataChannel('k'); // negociază și fără cameră
  media.getTracks().forEach(t => pc.addTrack(t, media));
  screen?.getTracks().forEach(t => pc.addTrack(t, screen));
  pc.onnegotiationneeded = async () => {
    try { p.making = true; await pc.setLocalDescription(); socket.emit('signal', { to: sid, description: pc.localDescription }); }
    finally { p.making = false; }
  };
  pc.onicecandidate = e => e.candidate && socket.emit('signal', { to: sid, candidate: e.candidate });
  pc.oniceconnectionstatechange = async () => {
    say(pc.iceConnectionState === 'failed' ? 'Conexiune video întreruptă, reîncerc…' : '');
    if (pc.iceConnectionState === 'failed') {
      pc.setConfiguration({ iceServers: ice = await ask('ice') });
      pc.restartIce();
    }
  };
  pc.ontrack = ({ streams: [stream] }) => {
    if (!stream || p.tiles.has(stream.id)) return;
    const fig = document.createElement('figure'), v = document.createElement('video'), c = document.createElement('figcaption'), vol = document.createElement('input');
    v.autoplay = v.playsInline = v.controls = true; v.srcObject = stream;
    c.textContent = room.peers.find(x => x.sid === sid)?.name || 'Participant';
    vol.type = 'range'; vol.max = 1; vol.step = 0.05; vol.value = 1; vol.ariaLabel = 'Volum participant';
    vol.oninput = () => v.volume = vol.value;
    fig.append(v, c, vol); $('cams').append(fig); p.tiles.set(stream.id, fig);
    v.play().catch(() => say('Apasă redare pe camera participantului pentru sunet.'));
    stream.onremovetrack = () => { if (!stream.getTracks().length) { fig.remove(); p.tiles.delete(stream.id); } };
  };
  return p;
}

socket.on('signal', async ({ from, description, candidate }) => {
  if (!joined) return;
  const p = peer(from), { pc } = p;
  try {
    if (description) {
      const collision = description.type === 'offer' && (p.making || pc.signalingState !== 'stable');
      p.ignore = !p.polite && collision;
      if (p.ignore) return;
      await pc.setRemoteDescription(description);
      if (description.type === 'offer') { await pc.setLocalDescription(); socket.emit('signal', { to: from, description: pc.localDescription }); }
    } else if (candidate) await pc.addIceCandidate(candidate).catch(e => { if (!p.ignore) throw e; });
  } catch (e) { console.error(e); }
});

const note = text => { const d = document.createElement('div'); d.textContent = text; $('log').append(d); $('log').scrollTop = 1e6; };
function onRoom(r) {
  if (room) {
    for (const x of r.peers) if (!room.peers.some(y => y.id === x.id)) note(`${x.name} a intrat în sală.`);
    for (const x of room.peers) if (!r.peers.some(y => y.id === x.id)) note(`${x.name} a ieșit din sală.`);
  }
  room = r;
  const others = r.peers.filter(x => x.sid !== socket.id);
  [...peers.keys()].filter(sid => !others.some(x => x.sid === sid)).forEach(drop);
  others.forEach(x => peer(x.sid));
  const admin = r.admin === me;
  $('roomCode').textContent = `Sala ${r.code} (${r.peers.length})`;
  const btn = (text, action, sid) => { const b = document.createElement('button'); b.textContent = text; b.onclick = () => socket.emit('admin', { action, sid }); return b; };
  $('people').replaceChildren(...r.peers.map(x => {
    const row = document.createElement('div'); row.className = 'row';
    row.append(x.name + (x.id === r.admin ? ' (administrator)' : ''));
    if (admin && x.id !== me) row.append(btn('Fă-l administrator', 'transfer', x.sid), btn('Elimină și blochează', 'kick', x.sid));
    return row;
  }));
  if (admin) $('people').append(btn(r.locked ? 'Deblochează sala' : 'Blochează sala', 'lock'), btn(r.everyone ? 'Doar eu controlez filmul' : 'Toți controlează filmul', 'control'));
  if (!state || r.state.v > state.v) setState(r.state);
}

const position = () => state.playing ? state.t + Math.max(0, now() - state.at) / 1000 * state.rate : state.t;

function setState(s) {
  state = s;
  if (loaded !== s.url) { loaded = s.url; load(s.url).catch(() => say('Sursa sau playerul nu a putut fi încărcat.')); }
  $('rate').value = s.rate;
  apply(true);
  if (s.at > now()) setTimeout(apply, s.at - now());
}

function apply(force) {
  if (!state || !P.readyState) return;
  const target = Math.min(position(), P.duration || Infinity), diff = target - P.currentTime;
  if (force === true || Math.abs(diff) > 0.8) P.currentTime = target;
  P.playbackRate = state.rate * (force !== true && P === film && Math.abs(diff) > 0.15 && Math.abs(diff) <= 0.8 ? 1 + Math.sign(diff) * 0.05 : 1);
  if (state.playing && now() >= state.at && target < (P.duration || Infinity)) P.play().catch(() => $('unlock').hidden = false);
  else P.pause();
  $('play').textContent = state.playing ? 'Pauză' : 'Redă';
  $('sync').textContent = Math.abs(diff) > 0.8 ? 'Se sincronizează…' : 'Sincronizat';
}

async function cmd(change) {
  if (!state) return;
  const next = { url: state.url, t: position(), playing: state.playing, rate: state.rate, ...change };
  const res = await new Promise(r => socket.timeout(1500).emit('cmd', next, (e, v) => r(v)));
  if (res?.error) say(res.error);
}

socket.on('room', r => joined && onRoom(r));
socket.on('state', s => joined && (!state || s.v > state.v) && setState(s));
socket.on('kicked', () => { sessionStorage.removeItem('last'); alert('Ai fost eliminat din sală.'); location.href = '/'; });
socket.on('disconnect', reason => {
  if (!joined) return;
  [...peers.keys()].forEach(drop);
  say(reason === 'io server disconnect' ? 'Sesiunea s-a mutat sau a fost închisă. Reîncarcă pagina.' : 'Conexiune pierdută, mă reconectez…');
});
socket.on('connect', () => { if (joined) { $('code').value = joined.code; $('name').value = joined.name; join(false); } });

$('create').onclick = () => join(true);
$('join').onclick = () => join(false);
$('invite').onclick = () => navigator.clipboard.writeText(location.href).then(() => say('Invitație copiată.'), () => say(location.href));
$('leave').onclick = async () => { await ask('leave'); sessionStorage.removeItem('last'); location.href = '/'; };
$('play').onclick = () => cmd({ playing: !state.playing });
$('back').onclick = () => cmd({ t: Math.max(0, position() - 10) });
$('fwd').onclick = () => cmd({ t: position() + 10 });
$('seek').onchange = e => cmd({ t: Number(e.target.value) });
$('rate').onchange = e => cmd({ rate: Number(e.target.value) });
$('vol').oninput = e => P.volume = Number(e.target.value);
$('resync').onclick = () => { syncClock().then(() => apply(true)); };
$('unlock').onclick = () => { $('unlock').hidden = true; apply(true); };
$('cinema').onclick = () => document.body.classList.toggle('cinema');
$('load').onclick = () => cmd({ url: $('url').value.trim(), t: 0, playing: false });
$('file').onchange = e => {
  const f = e.target.files[0];
  if (!f) return;
  const key = `file:${encodeURIComponent(f.name)}:${f.size}`;
  localFile = { key, src: URL.createObjectURL(f) };
  if (state.url === key) { loaded = null; setState(state); say(''); }
  else if (!state.url.startsWith('file:')) cmd({ url: key, t: 0, playing: false });
  else say('Fișierul diferă (nume sau mărime) de cel din sală.');
};
$('subs').onchange = async e => {
  const f = e.target.files[0];
  if (!f) return;
  let text = await f.text();
  if (!text.startsWith('WEBVTT')) text = 'WEBVTT\n\n' + text.replace(/(\d\d:\d\d:\d\d),(\d{3})/g, '$1.$2');
  film.querySelectorAll('track').forEach(t => t.remove());
  const track = document.createElement('track');
  track.src = URL.createObjectURL(new Blob([text], { type: 'text/vtt' })); track.default = true;
  film.append(track); track.track.mode = 'showing';
};
for (const [id, kind, label] of [['mic', 'Audio', 'microfonul'], ['cam', 'Video', 'camera']])
  $(id).onclick = () => media[`get${kind}Tracks`]().forEach(t => { t.enabled = !t.enabled; $(id).textContent = `${t.enabled ? 'Oprește' : 'Pornește'} ${label}`; });
function stopScreen() {
  if (!screen) return;
  const tracks = screen.getTracks();
  peers.forEach(({ pc }) => pc.getSenders().filter(s => tracks.includes(s.track)).forEach(s => pc.removeTrack(s)));
  tracks.forEach(t => t.stop()); screen = null;
  $('screen').textContent = 'Partajează ecranul';
}
$('screen').onclick = async () => {
  if (screen) return stopScreen();
  if (!navigator.mediaDevices?.getDisplayMedia) return say('Acest dispozitiv sau browser nu permite partajarea ecranului.');
  try { screen = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true }); } catch { return; }
  screen.getVideoTracks()[0].onended = stopScreen;
  peers.forEach(({ pc }) => screen.getTracks().forEach(t => pc.addTrack(t, screen)));
  $('screen').textContent = 'Oprește partajarea';
};
const fmt = t => new Date((t || 0) * 1000).toISOString().slice(11, 19);
const meta = () => { P.volume = Number($('vol').value); apply(true); };
film.onloadedmetadata = () => P === film && meta();
film.onerror = () => film.getAttribute('src') && say('Sursa nu poate fi redată (format, CORS sau DRM).');
setInterval(() => {
  if (!P.readyState) return;
  $('seek').max = P.duration || 0;
  if (document.activeElement !== $('seek')) $('seek').value = P.currentTime;
  $('clock').textContent = `${fmt(P.currentTime)} / ${fmt(P.duration)}`;
}, 500);
setInterval(() => joined && apply(), 3000);

$('code').value = location.hash.slice(1);
const last = JSON.parse(sessionStorage.getItem('last') || 'null');
if (last && last.code === $('code').value) { $('name').value = last.name; join(false); }

const scripts = {};
const script = src => scripts[src] ||= new Promise((res, rej) => {
  const el = document.createElement('script'); el.src = src; el.onload = res;
  el.onerror = () => { delete scripts[src]; el.remove(); rej(); }; document.head.append(el);
});

async function load(url) {
  hls?.destroy(); dash?.reset(); hls = dash = null; P.destroy?.(); P = film;
  film.removeAttribute('src'); film.load(); film.hidden = false; $('embed').replaceChildren(); $('unlock').hidden = true;
  const yt = url.match(/(?:youtu\.be\/|youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|live\/|embed\/))([\w-]{11})/);
  const vimeo = /^https:\/\/(www\.|player\.)?vimeo\.com\//i.test(url);
  if (yt || vimeo) {
    film.hidden = true;
    P = { readyState: 0, pause() {} };
    await script(yt ? 'https://www.youtube.com/iframe_api' : 'https://player.vimeo.com/api/player.js');
    if (yt) await new Promise(r => window.YT.ready(r));
    if (loaded !== url) return;
    const box = document.createElement('div'); $('embed').append(box);
    if (yt) {
      const y = new YT.Player(box, { videoId: yt[1], playerVars: { controls: 0, playsinline: 1, rel: 0 }, events: {
        onReady: () => { if (P === a) { a.readyState = 1; meta(); } },
        onAutoplayBlocked: () => $('unlock').hidden = false,
        onError: () => say('YouTube nu permite redarea încorporată a acestui videoclip.') } });
      const a = P = { readyState: 0, destroy: () => y.destroy(), play: async () => y.playVideo(), pause: () => y.pauseVideo(),
        get currentTime() { return y.getCurrentTime() || 0; }, set currentTime(v) { y.seekTo(v, true); },
        get duration() { return y.getDuration() || 0; }, set playbackRate(v) { y.setPlaybackRate(v); }, set volume(v) { y.setVolume(v * 100); } };
    } else {
      const v = new Vimeo.Player(box, { url, controls: false, playsinline: true });
      let t = 0, d = 0;
      const a = P = { readyState: 0, destroy: () => v.destroy().catch(() => {}), play: () => v.play(), pause: () => v.pause().catch(() => {}),
        get currentTime() { return t; }, set currentTime(x) { t = x; v.setCurrentTime(x).catch(() => {}); },
        get duration() { return d; }, set playbackRate(x) { v.setPlaybackRate(x).catch(() => {}); }, set volume(x) { v.setVolume(x).catch(() => {}); } };
      v.on('timeupdate', e => t = e.seconds); v.on('seeked', e => t = e.seconds);
      await v.ready(); d = await v.getDuration();
      if (P === a) { a.readyState = 1; meta(); }
    }
  } else if (url.startsWith('file:')) {
    if (localFile?.key === url) film.src = localFile.src;
    else say('Alege același fișier local: ' + decodeURIComponent(url.split(':')[1]));
  } else if (/\.mpd(\?|$)/i.test(url)) {
    await script('https://cdn.jsdelivr.net/npm/dashjs@4.7.4/dist/dash.all.min.js');
    if (loaded !== url) return;
    dash = window.dashjs.MediaPlayer().create(); dash.initialize(film, url, false);
  } else if (/\.m3u8(\?|$)/i.test(url) && !film.canPlayType('application/vnd.apple.mpegurl')) {
    await script('https://cdn.jsdelivr.net/npm/hls.js@1.5.20/dist/hls.min.js');
    if (loaded !== url) return;
    hls = new Hls(); hls.loadSource(url); hls.attachMedia(film);
  } else if (url) film.src = url;
}

const send = text => { if (text.trim()) socket.emit('chat', { text }); };
$('send').onclick = () => { send($('text').value); $('text').value = ''; };
$('text').onkeydown = e => e.key === 'Enter' && $('send').click();
$('reactions').append(...['👍','❤️','😂','😮','👏'].map(x => { const b = document.createElement('button'); b.textContent = x; b.onclick = () => send(x); return b; }));
socket.on('chat', m => {
  note(`${m.name}: ${m.text}`);
  if (!m.reaction) return;
  const el = document.createElement('span'); el.className = 'fly'; el.textContent = m.text; el.style.left = 10 + Math.random() * 80 + '%';
  document.body.append(el); setTimeout(() => el.remove(), 2000);
});
$('qrBtn').onclick = async () => {
  if (!$('qr').hidden) return $('qr').hidden = true;
  try { await script('https://cdn.jsdelivr.net/npm/qrcode-generator@1.4.4/qrcode.js'); } catch { return say('Codul QR nu a putut fi încărcat.'); }
  const q = qrcode(0, 'M'); q.addData(location.href); q.make(); $('qr').src = q.createDataURL(5); $('qr').hidden = false;
};

async function listDevices() {
  const all = await navigator.mediaDevices?.enumerateDevices() || [];
  for (const [id, kind, label] of [['camSel', 'videoinput', 'Camera'], ['micSel', 'audioinput', 'Microfon']]) {
    const current = media.getTracks().find(t => kind.startsWith(t.kind))?.getSettings().deviceId;
    $(id).replaceChildren(...all.filter(d => d.kind === kind).map((d, i) => new Option(d.label || `${label} ${i + 1}`, d.deviceId, false, d.deviceId === current)));
  }
}
async function swap(kind, deviceId) {
  const old = media.getTracks().find(t => t.kind === kind);
  if (!old) return;
  try {
    const extra = kind === 'audio' ? { echoCancellation: true, noiseSuppression: true, autoGainControl: true } : { height: { ideal: Number($('quality').value) } };
    const track = (await navigator.mediaDevices.getUserMedia({ [kind]: { deviceId: { exact: deviceId }, ...extra } })).getTracks()[0];
    track.enabled = old.enabled;
    for (const { pc } of peers.values()) await pc.getSenders().find(s => s.track === old)?.replaceTrack(track);
    media.removeTrack(old); media.addTrack(track); old.stop(); $('self').srcObject = media;
  } catch { say('Dispozitivul nu a putut fi pornit.'); }
}
$('camSel').onchange = e => swap('video', e.target.value);
$('micSel').onchange = e => swap('audio', e.target.value);
$('quality').onchange = e => media.getVideoTracks()[0]?.applyConstraints({ height: { ideal: Number(e.target.value) } }).catch(() => say('Calitate indisponibilă.'));

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js');
addEventListener('offline', () => say('Fără internet: vizionarea sincronizată și comunicarea necesită conexiune.'));
