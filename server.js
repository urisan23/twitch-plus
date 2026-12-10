// Twitch Plus — servidor local sin dependencias (Node 18+)
// Uso:  node server.js            -> datos reales de Twitch
//       node server.js --demo     -> datos de ejemplo (sin conexión)
// Opcional (API oficial Helix como respaldo):
//       TWITCH_CLIENT_ID=xxx TWITCH_CLIENT_SECRET=yyy node server.js

const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT) || 5173;
// Solo desde este PC. Para abrirlo a la red local: HOST=0.0.0.0 (multiplica las peticiones a Twitch si lo usan otros)
const HOST = process.env.HOST || '127.0.0.1';
const DEMO = process.argv.includes('--demo');
const DAYS = 14;
const CACHE_MS = 10 * 60 * 1000;
const GQL_CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko'; // client-id público de la web de Twitch
const HELIX_ID = process.env.TWITCH_CLIENT_ID;
const HELIX_SECRET = process.env.TWITCH_CLIENT_SECRET;

let cache = { t: 0, data: null };

// ---------- canales ----------
const CH_FILE = path.join(__dirname, 'channels.json'); // lista personal, ignorada por git
const LOGIN_RE = /^[a-z0-9_]{1,25}$/;
const COLOR_RE = /^#[0-9a-f]{6}$/i;

// Acepta un enlace (twitch.tv/login), «@login» o el nombre a secas
function loginOf(s) {
  const m = String(s || '').match(/twitch\.tv\/([A-Za-z0-9_]+)/i);
  return (m ? m[1] : String(s || '')).trim().replace(/^@/, '').toLowerCase();
}

function readChannels() {
  // channels.json es la lista personal (no va al repo); si no existe, se crea a partir del ejemplo
  if (!fs.existsSync(CH_FILE)) fs.copyFileSync(path.join(__dirname, 'channels.example.json'), CH_FILE);
  const raw = JSON.parse(fs.readFileSync(CH_FILE, 'utf8'));
  return raw.map((e) => {
    const login = loginOf(typeof e === 'string' ? e : e.url);
    return { login, url: `https://www.twitch.tv/${login}`, color: (e && e.color) || null };
  });
}

// Valida la lista que llega de la web y la guarda con el mismo formato que el archivo original
function writeChannels(list) {
  if (!Array.isArray(list)) throw new Error('Se esperaba una lista de canales');
  const seen = new Set(), out = [];
  for (const e of list) {
    const login = loginOf(e && (e.login || e.url));
    if (!LOGIN_RE.test(login)) throw new Error(`Nombre de canal no válido: «${String(e && (e.login || e.url)).slice(0, 60)}»`);
    if (seen.has(login)) continue;
    seen.add(login);
    const url = `https://www.twitch.tv/${login}`;
    const color = e.color && COLOR_RE.test(e.color) ? e.color.toLowerCase() : null;
    out.push(color ? { url, color } : url);
  }
  const tmp = CH_FILE + '.tmp';
  fs.writeFileSync(tmp, '[\n' + out.map((x) => JSON.stringify(x)).join(',\n') + '\n]\n', 'utf8');
  fs.renameSync(tmp, CH_FILE);
  cache = { t: 0, data: null };
}

// Solo se puede escribir desde este PC y desde la propia página (no desde otras webs ni desde la red local)
function canWrite(req) {
  const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
  const host = String(req.headers.host || '').replace(/:\d+$/, '');
  const okHost = ['localhost', '127.0.0.1', '[::1]'].includes(host);
  const origin = req.headers.origin;
  let okOrigin = true;
  if (origin) { try { okOrigin = new URL(origin).host === req.headers.host; } catch (e) { okOrigin = false; } }
  return local && okHost && okOrigin;
}

function readBody(req, max = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let s = '';
    req.setEncoding('utf8');
    req.on('data', (d) => { s += d; if (s.length > max) { reject(new Error('Petición demasiado grande')); req.destroy(); } });
    req.on('end', () => resolve(s));
    req.on('error', reject);
  });
}

// ---------- GQL (no necesita credenciales; da categorías por capítulo) ----------
// loose: devuelve lo que haya llegado aunque alguna parte de la consulta dé error
async function gql(query, variables, loose = false) {
  const r = await fetch('https://gql.twitch.tv/gql', {
    method: 'POST',
    headers: { 'Client-ID': GQL_CLIENT_ID, 'Content-Type': 'text/plain;charset=UTF-8' },
    body: JSON.stringify({ query, variables }),
  });
  const txt = await r.text();
  if (!r.ok) throw new Error(`GQL HTTP ${r.status}: ${txt.slice(0, 200)}`);
  const j = JSON.parse(txt);
  if (j.errors && j.errors.length && !(loose && j.data)) throw new Error('GQL: ' + j.errors.map((e) => e.message).join('; '));
  return j.data;
}

const GAME = 'game { id displayName boxArtURL(width: 52, height: 72) }';
const MOMENTS = `moments(momentRequestType: VIDEO_CHAPTER_MARKERS, first: 50) {
  edges { node { positionMilliseconds durationMilliseconds description
    details { ... on GameChangeMomentDetails { ${GAME} } } } } }`;

const userQuery = (withMoments) => `query($login: String!) {
  user(login: $login) {
    id login displayName profileImageURL(width: 70) primaryColorHex
    stream { id createdAt archiveVideo { id } }
    videos(first: 60, type: ARCHIVE, sort: TIME) {
      edges { node { id title publishedAt lengthSeconds ${GAME} ${withMoments ? MOMENTS : ''} } }
    }
  }
}`;

async function chaptersFor(ids) {
  // Pide capítulos de varios vídeos en una sola consulta usando alias
  const out = {};
  for (let i = 0; i < ids.length; i += 10) {
    const part = ids.slice(i, i + 10);
    const q = `query { ${part.map((id, k) => `v${k}: video(id: "${id.replace(/\D/g, '')}") { id ${MOMENTS} }`).join('\n')} }`;
    try {
      const d = await gql(q, {});
      part.forEach((id, k) => { if (d[`v${k}`]) out[id] = d[`v${k}`].moments; });
    } catch (e) { /* sin capítulos: se usará la categoría del vídeo */ }
  }
  return out;
}

// ---------- clips ----------
// Twitch no deja paginar clips sin token de integridad, así que se juntan dos fuentes sin repetir:
//  - los 100 clips más vistos del canal del último día, semana y mes (ordenados por visualizaciones)
//  - hasta 100 clips de cada VOD (Video.clips, sin orden)
const CLIP = 'id title viewCount durationSeconds createdAt url thumbnailURL(width: 260, height: 147) videoOffsetSeconds curator { displayName }';
const PERIODS = ['LAST_DAY', 'LAST_WEEK', 'LAST_MONTH'];

async function clipsFor(login, videoIds) {
  const want = new Set(videoIds), all = new Map();
  const add = (edges, vid) => {
    for (const e of edges || []) {
      const n = e && e.node, v = vid || (n && n.video && n.video.id);
      if (!n || !want.has(v) || all.has(n.id)) continue;
      all.set(n.id, {
        video: v, title: n.title, url: n.url, views: n.viewCount || 0, duration: n.durationSeconds || 0,
        created: n.createdAt, offset: n.videoOffsetSeconds ?? null, thumb: n.thumbnailURL || null,
        by: (n.curator && n.curator.displayName) || null,
      });
    }
  };
  if (!want.size) return {};
  try {
    const q = `query($login: String!) { user(login: $login) { ${PERIODS.map((p) =>
      `${p.toLowerCase()}: clips(first: 100, criteria: { period: ${p}, sort: VIEWS_DESC }) { edges { node { ${CLIP} video { id } } } }`).join('\n')} } }`;
    const d = await gql(q, { login }, true);
    for (const p of PERIODS) add(d && d.user && d.user[p.toLowerCase()] && d.user[p.toLowerCase()].edges);
  } catch (e) { console.error(`[${login}] clips del canal:`, e.message); }
  for (let i = 0; i < videoIds.length; i += 8) {
    const part = videoIds.slice(i, i + 8);
    try {
      const q = `query { ${part.map((id, k) => `v${k}: video(id: "${String(id).replace(/\D/g, '')}") { clips(first: 100) { edges { node { ${CLIP} } } } }`).join('\n')} }`;
      const d = await gql(q, {}, true);
      part.forEach((id, k) => add(d && d[`v${k}`] && d[`v${k}`].clips && d[`v${k}`].clips.edges, id));
    } catch (e) { console.error(`[${login}] clips de VODs:`, e.message); }
  }
  const out = {};
  for (const c of all.values()) { const { video, ...rest } = c; (out[video] = out[video] || []).push(rest); }
  for (const k in out) out[k].sort((a, b) => b.views - a.views);
  return out;
}

function buildSegments(lengthSec, game, moments) {
  const g = (x) => (x ? { name: x.displayName, box: x.boxArtURL || null } : null);
  const nodes = ((moments && moments.edges) || []).map((e) => e.node)
    .filter((n) => n && n.details && n.details.game)
    .sort((a, b) => a.positionMilliseconds - b.positionMilliseconds);
  if (!nodes.length) return [{ offset: 0, duration: lengthSec, game: g(game) }];
  const segs = nodes.map((n, i) => {
    const start = n.positionMilliseconds / 1000;
    const end = i < nodes.length - 1 ? nodes[i + 1].positionMilliseconds / 1000
      : n.durationMilliseconds ? start + n.durationMilliseconds / 1000 : lengthSec;
    return { offset: start, duration: Math.max(0, Math.min(end, lengthSec) - start), game: g(n.details.game) };
  });
  if (segs[0].offset > 1) segs.unshift({ offset: 0, duration: segs[0].offset, game: segs[0].game });
  return segs.filter((s) => s.duration > 0);
}

async function fetchChannelGQL(ch, since) {
  let d, withMoments = true;
  try { d = await gql(userQuery(true), { login: ch.login }); }
  catch (e) { withMoments = false; d = await gql(userQuery(false), { login: ch.login }); }
  const u = d.user;
  if (!u) throw new Error('Canal no encontrado');
  const nodes = u.videos.edges.map((e) => e.node).filter((v) => new Date(v.publishedAt).getTime() >= since);
  const [extra, clips] = await Promise.all([
    withMoments ? {} : chaptersFor(nodes.map((v) => v.id)),
    clipsFor(ch.login, nodes.map((v) => v.id)),
  ]);
  return {
    ...ch,
    displayName: u.displayName, avatar: u.profileImageURL,
    color: ch.color || (u.primaryColorHex ? '#' + u.primaryColorHex : null),
    live: !!u.stream,
    liveVideo: (u.stream && u.stream.archiveVideo && u.stream.archiveVideo.id) || null, // VOD del directo en curso
    videos: nodes.map((v) => ({
      id: v.id, title: v.title, start: v.publishedAt, length: v.lengthSeconds,
      url: `https://www.twitch.tv/videos/${v.id}`,
      segments: buildSegments(v.lengthSeconds, v.game, withMoments ? v.moments : extra[v.id]),
      clips: clips[v.id] || [],
    })),
  };
}

// ---------- Helix (API oficial, respaldo; no da categorías) ----------
let helixToken = null;
async function helix(pathq) {
  if (!helixToken || helixToken.exp < Date.now()) {
    const r = await fetch('https://id.twitch.tv/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: HELIX_ID, client_secret: HELIX_SECRET, grant_type: 'client_credentials' }),
    });
    if (!r.ok) throw new Error('Helix token HTTP ' + r.status);
    const j = await r.json();
    helixToken = { v: j.access_token, exp: Date.now() + (j.expires_in - 60) * 1000 };
  }
  const r = await fetch('https://api.twitch.tv/helix/' + pathq, {
    headers: { 'Client-ID': HELIX_ID, Authorization: 'Bearer ' + helixToken.v },
  });
  if (!r.ok) throw new Error('Helix HTTP ' + r.status);
  return r.json();
}
const durSec = (s) => { const m = String(s).match(/(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?/); return (+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0); };

async function fetchChannelHelix(ch, since) {
  const u = (await helix('users?login=' + encodeURIComponent(ch.login))).data[0];
  if (!u) throw new Error('Canal no encontrado');
  const vids = (await helix(`videos?user_id=${u.id}&type=archive&first=100`)).data
    .filter((v) => new Date(v.created_at).getTime() >= since);
  const live = (await helix('streams?user_id=' + u.id)).data.length > 0;
  const [chap, clips] = await Promise.all([ // intenta categorías y clips vía GQL
    chaptersFor(vids.map((v) => v.id)),
    clipsFor(ch.login, vids.map((v) => v.id)),
  ]);
  return {
    ...ch, displayName: u.display_name, avatar: u.profile_image_url, live,
    liveVideo: live && vids[0] ? vids[0].id : null, // Helix devuelve primero el más reciente
    videos: vids.map((v) => {
      const len = durSec(v.duration);
      return { id: v.id, title: v.title, start: v.created_at, length: len, url: v.url, segments: buildSegments(len, null, chap[v.id]), clips: clips[v.id] || [] };
    }),
  };
}

// ---------- chat: mensajes de cuentas verificadas («Check VIPs») ----------
// Las cuentas verificadas llevan la insignia «partner». Se guardan sus mensajes de dos formas:
//  1. En tiempo real: el servidor está unido al chat de todos los canales por IRC anónimo (justinfan).
//  2. Hacia atrás: lo que se dijo antes de empezar a escuchar se busca en el VOD del directo en curso,
//     avanzando por posición (Twitch no deja paginar por cursor), con un límite de páginas.
// Se guarda en vips.json (ignorado por git) para no perderlo al reiniciar.
const VIP_FILE = path.join(__dirname, 'vips.json');
// Se guardan tanto como los VODs que se muestran (14 días), para que la consulta de un VOD terminado no se repita
const VIP_KEEP_MS = (DAYS + 1) * 86400000, VIP_MAX = 20000, BACKFILL_MAX_PAGES = 4000;
const VOD_COMMENTS_HASH = 'b70a3591ff0f4e0313d126c6a1502d79a1c02baebb288227c582044aa76adf6a';
let vips = { msgs: {}, backfills: {} }; // msgs[login] = [{ id, at, login, name, color, text }]
let vipSaveTimer = null;

function loadVips() {
  try { const j = JSON.parse(fs.readFileSync(VIP_FILE, 'utf8')); vips = { msgs: j.msgs || {}, backfills: j.backfills || {} }; }
  catch (e) { /* primera vez o archivo dañado: se empieza de cero */ }
}
function saveVipsSoon() {
  if (vipSaveTimer) return;
  vipSaveTimer = setTimeout(() => {
    vipSaveTimer = null;
    const cut = Date.now() - VIP_KEEP_MS;
    for (const k in vips.msgs) { vips.msgs[k] = vips.msgs[k].filter((m) => m.at >= cut).slice(-VIP_MAX); if (!vips.msgs[k].length) delete vips.msgs[k]; }
    for (const k in vips.backfills) if (vips.backfills[k].t < cut) delete vips.backfills[k];
    try { fs.writeFileSync(VIP_FILE + '.tmp', JSON.stringify(vips)); fs.renameSync(VIP_FILE + '.tmp', VIP_FILE); }
    catch (e) { console.error('vips.json:', e.message); }
  }, 5000);
}
// Bots de chat que también llevan la insignia de verificado
const VIP_BOTS = new Set(['moobot', 'nightbot', 'streamelements', 'streamlabs', 'fossabot', 'wizebot', 'sery_bot', 'soundalerts',
  'botisimo', 'kofistreambot', 'pokemoncommunitygame', 'frostytoolsdotcom', 'commanderroot', 'own3d', 'tangiabot', 'blerp']);
const isVipBot = (login) => VIP_BOTS.has(String(login).toLowerCase());

function addVip(channel, m) {
  if (!m.login || m.login === channel || isVipBot(m.login)) return; // ni el propio streamer ni bots
  const list = vips.msgs[channel] = vips.msgs[channel] || [];
  if (m.id && list.some((x) => x.id === m.id)) return;
  if (!m.id && list.some((x) => x.login === m.login && x.text === m.text && Math.abs(x.at - m.at) < 5000)) return;
  list.push(m);
  if (list.length > 1 && list[list.length - 2].at > m.at) list.sort((a, b) => a.at - b.at);
  saveVipsSoon();
}

// Cliente IRC mínimo, solo lectura
const chat = {
  sock: null, joined: new Set(), since: {}, retry: 0,
  sync() { // une el chat a los canales de channels.json (y sale de los que ya no están)
    if (DEMO) return;
    if (!this.sock) return this.connect();
    let want; try { want = new Set(readChannels().map((c) => c.login)); } catch (e) { return; }
    for (const l of want) if (!this.joined.has(l)) { this.sock.write(`JOIN #${l}\r\n`); this.joined.add(l); }
    for (const l of this.joined) if (!want.has(l)) { this.sock.write(`PART #${l}\r\n`); this.joined.delete(l); delete this.since[l]; }
  },
  connect() {
    const s = this.sock = net.connect(6667, 'irc.chat.twitch.tv');
    let buf = '';
    s.setEncoding('utf8');
    s.on('connect', () => {
      this.retry = 0;
      s.write(`CAP REQ :twitch.tv/tags twitch.tv/commands\r\nNICK justinfan${10000 + Math.floor(Math.random() * 80000)}\r\n`);
      this.joined.clear(); this.sync();
    });
    s.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\r\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 2); this.line(line); }
    });
    s.on('error', (e) => console.error('chat IRC:', e.message));
    s.on('close', () => {
      if (this.sock !== s) return;
      this.sock = null; this.joined.clear(); this.since = {};
      const wait = Math.min(60000, 2000 * 2 ** this.retry++);
      setTimeout(() => this.sync(), wait);
    });
  },
  line(line) {
    if (line.startsWith('PING')) return this.sock.write('PONG :tmi.twitch.tv\r\n');
    if (/ RECONNECT\b/.test(line)) return this.sock.destroy();
    let m = line.match(/^(?:@\S+ )?:justinfan\d+!\S+ JOIN #(\w+)/);
    if (m) { this.since[m[1]] = Date.now(); return; }
    m = line.match(/^@(\S+) :(\w+)!\S+ PRIVMSG #(\w+) :(.*)$/);
    if (!m) return;
    const tags = {};
    for (const t of m[1].split(';')) { const k = t.indexOf('='); tags[t.slice(0, k)] = t.slice(k + 1); }
    if (!/(^|,)partner\//.test(tags.badges || '') || /(^|,)bot-badge\//.test(tags.badges || '')) return;
    let text = m[4];
    if (text.startsWith('\u0001ACTION ')) text = text.slice(8).replace(/\u0001$/, ''); // mensajes /me
    addVip(m[3], { id: tags.id || null, at: +tags['tmi-sent-ts'] || Date.now(), login: m[2],
      name: (tags['display-name'] || m[2]).replace(/\\s/g, ' '), color: tags.color || null, text });
  },
};

// Chat del VOD a partir de una posición (en segundos)
async function vodComments(videoID, offset) {
  const r = await fetch('https://gql.twitch.tv/gql', {
    method: 'POST',
    headers: { 'Client-ID': GQL_CLIENT_ID, 'Content-Type': 'text/plain;charset=UTF-8' },
    body: JSON.stringify([{ operationName: 'VideoCommentsByOffsetOrCursor', variables: { videoID, contentOffsetSeconds: offset },
      extensions: { persistedQuery: { version: 1, sha256Hash: VOD_COMMENTS_HASH } } }]),
  });
  if (r.status === 429) return null; // Twitch está frenando
  if (!r.ok) throw new Error('chat del VOD: HTTP ' + r.status);
  const j = (await r.json())[0] || {};
  const c = j.data && j.data.video && j.data.video.comments;
  if (!c) throw new Error('chat del VOD: ' + ((j.errors && j.errors[0] && j.errors[0].message) || 'sin datos'));
  return c.edges.map((e) => e.node).filter(Boolean);
}

const running = new Set();
const BACKFILL_WORKERS = 6; // tramos del VOD que se revisan a la vez
// Twitch corta las ráfagas (devuelve páginas vacías, sin error), así que todas las revisiones comparten un ritmo
const VOD_RPS = 5; // punto medio: rápido, pero sin las ráfagas que Twitch corta
const THROTTLE_WAIT_MS = 30000; // espera si Twitch frena: 30 s, 60 s, 90 s… para todas las revisiones
let vodNext = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function pace() {
  const now = Date.now(), t = Math.max(now, vodNext);
  vodNext = t + 1000 / VOD_RPS;
  if (t > now) await sleep(t - now);
}

// Recorre el chat del VOD entre el inicio y untilMs. El rango se divide en tramos que avanzan en paralelo;
// el progreso (st.parts) se guarda, así que una consulta interrumpida o un directo que sigue creciendo continúan
async function backfill(channel, videoId, startMs, untilMs) {
  if (running.has(videoId)) return;
  const st = vips.backfills[videoId] = vips.backfills[videoId] || { parts: [], end: 0, pages: 0, status: 'pending' };
  if (!st.parts) { st.parts = [{ from: 0, o: st.offset || 0, to: st.offset || 0 }]; st.end = st.offset || 0; delete st.offset; } // formato antiguo
  const endOff = Math.floor((untilMs - startMs) / 1000);
  if (endOff > st.end) { // rango nuevo por revisar
    const len = endOff - st.end, k = len > 1200 ? BACKFILL_WORKERS : 1;
    for (let i = 0; i < k; i++) {
      const from = st.end + Math.floor(len * i / k), to = st.end + Math.floor(len * (i + 1) / k);
      st.parts.push({ from, o: from, to });
    }
    st.end = endOff;
  }
  const todo = st.parts.filter((p) => p.o < p.to);
  if (!todo.length) { st.status = 'done'; return; }
  if (st.pages >= BACKFILL_MAX_PAGES) { st.status = 'partial'; return; }
  running.add(videoId); st.status = 'running'; st.t = Date.now(); st.error = null;
  const worker = async (part) => {
    let empty = 0;
    while (part.o < part.to && st.pages < BACKFILL_MAX_PAGES) {
      await pace();
      const nodes = await vodComments(videoId, part.o);
      st.pages++;
      if (!nodes || !nodes.length) {
        // Vacío de verdad solo al final del VOD; a mitad (o un 429) es Twitch frenando:
        // se para todo un rato, cada vez más, y se reintenta
        if (nodes && part.o >= st.end - 120) { part.o = part.to; break; }
        if (++empty > 3) throw new Error('Twitch está limitando las consultas; vuelve a intentarlo más tarde');
        const until = Date.now() + THROTTLE_WAIT_MS * empty;
        vodNext = Math.max(vodNext, until); st.waitUntil = Math.max(st.waitUntil || 0, until);
        await pace();
        continue;
      }
      empty = 0;
      for (const n of nodes) {
        const badges = (n.message && n.message.userBadges) || [];
        if (!n.commenter || !badges.some((x) => x && x.setID === 'partner') || badges.some((x) => x && x.setID === 'bot-badge')) continue;
        addVip(channel, { id: n.id || null, at: Date.parse(n.createdAt) || startMs + n.contentOffsetSeconds * 1000,
          login: n.commenter.login, name: n.commenter.displayName || n.commenter.login,
          color: (n.message && n.message.userColor) || null,
          text: ((n.message && n.message.fragments) || []).map((f) => f.text).join('') });
      }
      const last = nodes[nodes.length - 1].contentOffsetSeconds;
      part.o = Math.min(part.to, last > part.o ? last : part.o + 1);
    }
  };
  try {
    const res = await Promise.allSettled(todo.map(worker));
    const bad = res.find((r) => r.status === 'rejected');
    if (bad) throw bad.reason;
    st.status = st.parts.every((p) => p.o >= p.to) ? 'done' : 'partial';
  } catch (e) { st.status = 'error'; st.error = e.message; console.error(`[${channel}] chat del VOD:`, e.message); }
  finally { running.delete(videoId); st.t = Date.now(); saveVipsSoon(); }
}

const bfInfo = (videoId, start) => {
  const bf = vips.backfills[videoId];
  if (!bf || !bf.parts) return null;
  const covered = bf.parts.reduce((n, p) => n + Math.max(0, Math.min(p.o, p.to) - p.from), 0);
  return { status: running.has(videoId) ? 'running' : bf.status, covered, total: bf.end, coveredUntil: start + covered * 1000, pages: bf.pages, error: bf.error || null,
    waitUntil: bf.waitUntil > Date.now() ? bf.waitUntil : null };
};

// VOD ya terminado: no se escuchó entero, así que su chat se recorre solo cuando se pide (puede tardar)
async function vipsForVideo(login, videoId) {
  const id = String(videoId).replace(/\D/g, '');
  const d = await gql(`query($login: String!) { video(id: "${id}") { id publishedAt lengthSeconds owner { login } }
    user(login: $login) { stream { archiveVideo { id } } } }`, { login });
  const v = d.video;
  if (!v || !v.owner || v.owner.login !== login) throw new Error('VOD no encontrado en este canal');
  const s = d.user && d.user.stream;
  if (s && s.archiveVideo && s.archiveVideo.id === id) return vipsFor(login); // es el directo en curso
  const start = Date.parse(v.publishedAt), end = start + v.lengthSeconds * 1000;
  backfill(login, id, start, end); // en segundo plano; la página vuelve a preguntar
  return {
    login, live: false, start, end, videoId: id, backfill: bfInfo(id, start),
    messages: (vips.msgs[login] || []).filter((m) => !isVipBot(m.login) && m.at >= start - 60000 && m.at <= end + 300000),
  };
}

async function vipsFor(login) {
  const d = await gql(`query($login: String!) { user(login: $login) { stream { createdAt archiveVideo { id } } } }`, { login });
  const s = d.user && d.user.stream;
  if (!s) return { login, live: false, messages: [] };
  const start = Date.parse(s.createdAt), videoId = s.archiveVideo && s.archiveVideo.id;
  const listening = chat.since[login] || null;
  // Si se empezó a escuchar después del inicio del directo, se recupera el hueco desde el VOD (en segundo plano)
  if (videoId && (!listening || listening > start + 60000)) backfill(login, videoId, start, listening || Date.now());
  return {
    login, live: true, start, videoId, listeningSince: listening,
    backfill: videoId ? bfInfo(videoId, start) : null,
    messages: (vips.msgs[login] || []).filter((m) => !isVipBot(m.login) && m.at >= start - 60000),
  };
}

// ---------- demo ----------
function demoVips(login, video) {
  const now = Date.now(), start = now - 3 * 3600000;
  const who = [['streamer_uno', 'StreamerUno', '#ff6b6b'], ['la_otra_cuenta', 'LaOtraCuenta', '#4dabf7'], ['invitado_top', 'InvitadoTop', '#63e6be']];
  const lines = ['¡Buenas! Qué directo más bueno', 'JAJAJAJA no puede ser', 'Me paso un rato por aquí', 'Esa jugada ha sido increíble', '¿Mañana jugamos juntos?', 'Saludos al chat 👋'];
  const messages = Array.from({ length: 7 }, (_, i) => {
    const [l, n, c] = who[i % who.length];
    return { id: 'demo' + i, at: start + (i + 1) * 22 * 60000, login: l, name: n, color: c, text: lines[i % lines.length] };
  });
  if (video) return { login, live: false, start, end: now, videoId: video, backfill: { status: 'done', coveredUntil: now, pages: 1 }, messages };
  return { login, live: true, start, videoId: null, listeningSince: start - 60000, backfill: null, messages };
}

// Clips de ejemplo con su propio generador, para no cambiar el resto de los datos de ejemplo
function demoClips(id, start, len) {
  let seed = Number(id) % 2147483646 + 1; const rnd = () => ((seed = (seed * 48271) % 2147483647) / 2147483647);
  rnd(); rnd(); rnd(); // separa las secuencias de ids consecutivos
  const words = ['Qué jugada', 'No puede ser', 'El grito', 'Momento épico', 'Se le va la olla', 'La remontada', 'Fail legendario', 'Risas', 'El susto', 'Clip del año'];
  const n = Math.floor(rnd() * rnd() * 14);
  return Array.from({ length: n }, (_, k) => {
    const offset = Math.floor(rnd() * Math.max(1, len - 60));
    const slug = `Demo${id}${k}`;
    return { title: `${words[Math.floor(rnd() * words.length)]} ${k + 1}`, url: `https://www.twitch.tv/clip/${slug}`, views: Math.floor(rnd() ** 3 * 20000),
      duration: 5 + Math.floor(rnd() * 55), created: new Date(start + offset * 1000).toISOString(), offset, thumb: null, by: 'espectador' + Math.floor(rnd() * 100) };
  }).sort((a, b) => b.views - a.views);
}

function demoData(channels) {
  const games = ['Just Chatting', 'League of Legends', 'Minecraft', 'Valorant', 'GTA V', 'EA Sports FC 26', 'Fortnite', 'Counter-Strike', 'Elden Ring', 'Teamfight Tactics', 'Pokémon', 'Charlando con la comunidad'];
  let seed = 7; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const now = Date.now(); const day0 = new Date(); day0.setHours(0, 0, 0, 0);
  return channels.map((ch, ci) => {
    const videos = []; let liveId = null;
    for (let d = DAYS - 1; d >= 0; d--) {
      if (rnd() < 0.35) continue;
      const start = new Date(day0.getTime() - d * 86400000 + (14 + rnd() * 8) * 3600000);
      let len = Math.round((1.5 + rnd() * 6) * 3600);
      if (start.getTime() > now) continue;
      if (start.getTime() + len * 1000 > now) liveId = String(2000000000 + ci * 1000 + d); // sigue en directo
      len = Math.min(len, Math.floor((now - start.getTime()) / 1000));
      const segs = []; let off = 0; const n = 1 + Math.floor(rnd() * 3);
      for (let k = 0; k < n; k++) {
        const dur = k === n - 1 ? len - off : Math.round(len / n * (0.6 + rnd() * 0.6));
        const gname = k === 0 && rnd() < 0.6 ? 'Just Chatting' : games[Math.floor(rnd() * games.length)];
        segs.push({ offset: off, duration: dur, game: { name: gname, box: null } }); off += dur;
      }
      const id = String(2000000000 + ci * 1000 + d);
      videos.push({ id, title: `Directo de ${ch.login} — ${segs.map((s) => s.game.name).join(' + ')}`, start: start.toISOString(), length: len, url: `https://www.twitch.tv/videos/${id}`, segments: segs, clips: demoClips(id, start.getTime(), len) });
    }
    return { ...ch, displayName: ch.login, avatar: null, live: !!liveId, liveVideo: liveId, videos };
  });
}

// ---------- recogida ----------
async function collect() {
  const channels = readChannels();
  const since = Date.now() - (DAYS + 1) * 86400000;
  if (DEMO) return { generatedAt: new Date().toISOString(), source: 'demo', days: DAYS, channels: demoData(channels) };
  const res = await Promise.all(channels.map(async (ch) => {
    try { return { ...(await fetchChannelGQL(ch, since)), source: 'gql' }; }
    catch (e1) {
      if (HELIX_ID && HELIX_SECRET) {
        try { return { ...(await fetchChannelHelix(ch, since)), source: 'helix' }; }
        catch (e2) { return { ...ch, displayName: ch.login, videos: [], error: e2.message }; }
      }
      console.error(`[${ch.login}]`, e1.message);
      return { ...ch, displayName: ch.login, videos: [], error: e1.message };
    }
  }));
  return { generatedAt: new Date().toISOString(), source: 'twitch', days: DAYS, channels: res };
}

// ---------- servidor ----------
http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); };
  if (url.pathname === '/api/channels') {
    try {
      if (req.method === 'GET') return json(200, readChannels());
      if (req.method === 'PUT') {
        if (!canWrite(req)) return json(403, { error: 'Solo se pueden editar los canales desde este PC (http://localhost).' });
        if (!/^application\/json/i.test(req.headers['content-type'] || '')) return json(415, { error: 'Se esperaba JSON' });
        writeChannels(JSON.parse(await readBody(req)));
        chat.sync();
        return json(200, readChannels());
      }
      res.writeHead(405, { Allow: 'GET, PUT' }); return res.end();
    } catch (e) { return json(400, { error: e.message }); }
  }
  if (url.pathname === '/api/vips') {
    try {
      const login = loginOf(url.searchParams.get('login'));
      if (!LOGIN_RE.test(login)) return json(400, { error: 'Canal no válido' });
      const video = url.searchParams.get('video');
      if (DEMO) return json(200, demoVips(login, video));
      return json(200, video ? await vipsForVideo(login, video) : await vipsFor(login));
    } catch (e) { return json(500, { error: e.message }); }
  }
  if (url.pathname === '/api/schedule') {
    try {
      if (url.searchParams.has('refresh') || !cache.data || Date.now() - cache.t > CACHE_MS) {
        cache = { t: Date.now(), data: await collect() };
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(cache.data));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }
  if (url.pathname === '/' || url.pathname === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    fs.createReadStream(path.join(__dirname, 'index.html')).pipe(res);
    return;
  }
  res.writeHead(404); res.end('No encontrado');
}).on('error', (e) => {
  if (e.code === 'EADDRINUSE') { console.log(`Ya hay un servidor activo en el puerto ${PORT}.`); process.exit(0); }
  throw e;
}).listen(PORT, HOST, () => {
  console.log(`Twitch Plus ${DEMO ? '(DEMO) ' : ''}en http://localhost:${PORT}${HOST === '127.0.0.1' ? '' : ` (escuchando en ${HOST})`}`);
  if (!DEMO) { loadVips(); chat.sync(); }
});
