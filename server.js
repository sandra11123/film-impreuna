import express from 'express';
import helmet from 'helmet';
import http from 'node:http';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { Server } from 'socket.io';

const env = process.env;
const MAX = Number(env.MAX_PARTICIPANTS || 4);
const TTL = Number(env.ROOM_TTL_HOURS || 24) * 36e5;
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const hashPw = (p, salt) => crypto.scryptSync(p, salt, 32).toString('hex');
const clean = (s, n) => String(s ?? '').trim().slice(0, n);

function iceServers() {
  const list = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
  if (!env.TURN_URLS) return list;
  let username = env.TURN_USERNAME, credential = env.TURN_CREDENTIAL;
  if (env.TURN_SECRET) { // credențiale temporare; secretul rămâne pe server
    username = `${Math.floor(Date.now() / 1000) + Number(env.TURN_TTL || 21600)}:film`;
    credential = crypto.createHmac('sha1', env.TURN_SECRET).update(username).digest('base64');
  }
  list.push({ urls: env.TURN_URLS.split(','), username, credential });
  return list;
}

export function createServer({ dbPath = env.DB_PATH || 'rooms.db' } = {}) {
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE IF NOT EXISTS rooms(code TEXT PRIMARY KEY, data TEXT, updated INTEGER)');
  const save = r => db.prepare('INSERT OR REPLACE INTO rooms VALUES(?,?,?)').run(r.code, JSON.stringify(r), Date.now());
  const load = code => { const row = db.prepare('SELECT data FROM rooms WHERE code=?').get(code); return row && JSON.parse(row.data); };

  const app = express();
  app.use(helmet({ contentSecurityPolicy: { directives: {
    scriptSrc: ["'self'", 'https://cdn.jsdelivr.net', 'https://www.youtube.com', 'https://player.vimeo.com'],
    frameSrc: ['https://www.youtube.com', 'https://player.vimeo.com'],
    mediaSrc: ['*', 'blob:'], connectSrc: ['*'], workerSrc: ["'self'", 'blob:'],
    upgradeInsecureRequests: null } }, referrerPolicy: { policy: 'strict-origin-when-cross-origin' } }));
  app.get('/health', (_, res) => res.send('ok'));
  app.use(express.static(fileURLToPath(new URL('./public', import.meta.url))));
  const server = http.createServer(app);
  const io = new Server(server, { maxHttpBufferSize: 1e5 });

  const hits = new Map();
  const limited = (key, max, ms) => {
    const now = Date.now(), h = hits.get(key);
    if (!h || now > h.until) { hits.set(key, { n: 1, until: now + ms }); return false; }
    return ++h.n > max;
  };
  const socketsIn = code => [...(io.sockets.adapter.rooms.get(code) || [])].map(id => io.sockets.sockets.get(id));
  const view = r => ({ code: r.code, admin: r.admin, locked: r.locked, everyone: r.everyone, state: r.state,
    peers: socketsIn(r.code).map(s => ({ sid: s.id, id: s.data.id, name: s.data.name })) });
  const push = r => io.to(r.code).emit('room', view(r));

  io.on('connection', socket => {
    const h = socket.handshake;
    const ip = (env.TRUST_PROXY === '1' && h.headers['x-forwarded-for']?.split(',').pop().trim()) || h.address;
    const on = (name, fn) => socket.on(name, (data, ack) => {
      const reply = typeof ack === 'function' ? ack : () => {};
      if (limited(socket.id, 300, 10000)) return reply({ error: 'Prea multe cereri.' });
      try { fn(data || {}, reply); } catch (e) { console.error(e); reply({ error: 'Eroare de server.' }); }
    });
    const current = () => socket.data.code && load(socket.data.code);

    on('time', (_, reply) => reply(Date.now()));
    on('join', (d, reply) => {
      if (socket.data.code) return reply({ error: 'Ești deja într-o sală.' });
      if (limited('join:' + ip, 20, 60000)) return reply({ error: 'Prea multe încercări. Așteaptă un minut.' });
      const name = clean(d.name, 30), password = clean(d.password, 100);
      if (!name) return reply({ error: 'Scrie un nume.' });
      const token = /^[a-f0-9]{48}$/.test(d.token) ? d.token : crypto.randomBytes(24).toString('hex');
      let r;
      if (d.create) {
        const salt = crypto.randomBytes(16).toString('hex');
        r = { code: crypto.randomBytes(5).toString('hex').toUpperCase(), members: {}, locked: false, everyone: true,
          salt, pw: password ? hashPw(password, salt) : null,
          state: { url: '', t: 0, playing: false, rate: 1, at: Date.now(), v: 0 } };
      } else if (!(r = load(clean(d.code, 10).toUpperCase()))) return reply({ error: 'Sala nu există.' });
      const key = sha(token);
      let id = r.members[key];
      if (!id) {
        if (r.locked) return reply({ error: 'Sala este blocată.' });
        if (r.pw && hashPw(password, r.salt) !== r.pw) return reply({ error: 'Parolă greșită.' });
      }
      const others = socketsIn(r.code);
      const old = others.find(s => id && s.data.id === id);
      if (!old && others.length >= MAX) return reply({ error: 'Sala este plină.' });
      if (old) { old.leave(r.code); old.data.code = null; old.disconnect(true); }
      id ||= crypto.randomUUID();
      r.members[key] = id;
      r.admin ||= id;
      Object.assign(socket.data, { code: r.code, id, name, key });
      socket.join(r.code);
      save(r);
      reply({ token, me: id, ice: iceServers(), room: view(r), now: Date.now() });
      push(r);
    });

    on('cmd', (d, reply) => {
      const r = current();
      if (!r) return;
      if (!r.everyone && r.admin !== socket.data.id) return reply({ error: 'Doar administratorul controlează filmul.' });
      const { url, t, playing, rate } = d;
      if (typeof url !== 'string' || url.length > 2000 || !/^($|https?:\/\/|file:)/i.test(url)) return reply({ error: 'Link invalid.' });
      if (!Number.isFinite(t) || t < 0 || !(rate >= 0.5 && rate <= 2)) return reply({ error: 'Comandă invalidă.' });
      r.state = { url, t, playing: !!playing, rate, at: Date.now() + (playing ? 500 : 0), v: r.state.v + 1 };
      save(r);
      io.to(r.code).emit('state', r.state);
    });

    on('admin', d => {
      const r = current();
      if (!r || r.admin !== socket.data.id) return;
      const target = socketsIn(r.code).find(s => s.id === d.sid && s !== socket);
      if (d.action === 'lock') r.locked = !r.locked;
      if (d.action === 'control') r.everyone = !r.everyone;
      if (d.action === 'transfer' && target) r.admin = target.data.id;
      if (d.action === 'kick' && target) {
        delete r.members[target.data.key];
        r.locked = true; // altfel ar putea reintra imediat
        target.emit('kicked'); target.disconnect(true);
      }
      save(r); push(r);
    });

    on('signal', d => {
      const to = io.sockets.sockets.get(d.to);
      if (to && socket.data.code && to.data.code === socket.data.code) to.emit('signal', { from: socket.id, description: d.description, candidate: d.candidate });
    });
    on('chat', d => {
      const text = clean(d.text, 500);
      if (!socket.data.code || !text || limited('chat:' + socket.id, 10, 5000)) return;
      io.to(socket.data.code).emit('chat', { name: socket.data.name, text, reaction: ['👍','❤️','😂','😮','👏'].includes(text) });
    });
    on('ice', (_, reply) => socket.data.code && reply(iceServers()));

    const leave = forever => {
      const r = current();
      if (!r) return;
      socket.leave(r.code);
      socket.data.code = null;
      const rest = socketsIn(r.code);
      if (forever) {
        delete r.members[socket.data.key];
        if (r.admin === socket.data.id) r.admin = rest[0]?.data.id || null;
      }
      if (!rest.length && r.state.playing) {
        const s = r.state;
        s.t += Math.max(0, Date.now() - s.at) / 1000 * s.rate; s.playing = false; s.v++;
      }
      save(r); push(r);
    };
    on('leave', (_, reply) => { leave(true); reply({}); });
    socket.on('disconnecting', () => leave(false));
  });

  const timer = setInterval(() => {
    for (const { code, updated } of db.prepare('SELECT code, updated FROM rooms').all())
      if (Date.now() - updated > TTL && !socketsIn(code).length) db.prepare('DELETE FROM rooms WHERE code=?').run(code);
    for (const [k, h] of hits) if (Date.now() > h.until) hits.delete(k);
  }, 6e5).unref();
  server.on('close', () => clearInterval(timer));
  return { server, io, db };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = env.PORT || 3000;
  createServer().server.listen(port, () => {
    const url = `http://localhost:${port}`;
    console.log(`Film împreună: ${url}`);
    if (env.OPEN_BROWSER !== '1') return;
    const [cmd, args] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : [process.platform === 'darwin' ? 'open' : 'xdg-open', [url]];
    spawn(cmd, args, { stdio: 'ignore' }).on('error', () => console.log('Deschide manual adresa de mai sus.'));
  });
}
