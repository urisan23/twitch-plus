// Twitch Plus — servidor local sin dependencias (Node 18+)
// Uso:  node server.js            -> datos reales de Twitch
//       node server.js --demo     -> datos de ejemplo (sin conexión)
// Opcional (API oficial Helix como respaldo):
//       TWITCH_CLIENT_ID=xxx TWITCH_CLIENT_SECRET=yyy node server.js

const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT) || 5173;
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
    stream { id }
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
    videos: vids.map((v) => {
      const len = durSec(v.duration);
      return { id: v.id, title: v.title, start: v.created_at, length: len, url: v.url, segments: buildSegments(len, null, chap[v.id]), clips: clips[v.id] || [] };
    }),
  };
}

// ---------- demo ----------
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
    const videos = [];
    for (let d = DAYS - 1; d >= 0; d--) {
      if (rnd() < 0.35) continue;
      const start = new Date(day0.getTime() - d * 86400000 + (14 + rnd() * 8) * 3600000);
      let len = Math.round((1.5 + rnd() * 6) * 3600);
      if (start.getTime() > now) continue;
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
    return { ...ch, displayName: ch.login, avatar: null, live: false, videos };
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
        return json(200, readChannels());
      }
      res.writeHead(405, { Allow: 'GET, PUT' }); return res.end();
    } catch (e) { return json(400, { error: e.message }); }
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
}).listen(PORT, () => {
  console.log(`Twitch Plus ${DEMO ? '(DEMO) ' : ''}en http://localhost:${PORT}`);
});
