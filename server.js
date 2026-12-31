const http = require('http');

const SOURCE = (process.env.SOURCE_MANIFEST || '')
  .replace(/^stremio:\/\//, 'https://')
  .replace(/\/manifest\.json.*$/, '');
const SECRET = process.env.SECRET || '';
const TYPES = (process.env.LIVE_TYPES || 'tv,channel').split(',');
const FILTER = /(^|[^A-Z])IT\s*\|/i;
const TTL = 30 * 60 * 1000;
const enc = encodeURIComponent;

async function getJson(path) {
  const r = await fetch(SOURCE + path, { signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`Sorgente HTTP ${r.status}`);
  return r.json();
}

async function loadChannels() {
  const manifest = await getJson('/manifest.json');
  const found = new Map();
  for (const cat of (manifest.catalogs || []).filter(c => TYPES.includes(c.type))) {
    const extras = cat.extra || [];
    // Cataloghi con filtro obbligatorio (es. genere): li scorro tutti
    const req = extras.find(e => e.isRequired);
    if (req && !req.options) continue;
    for (const opt of req ? req.options : [null]) {
      const seen = new Set();
      let skip = 0;
      for (let page = 0; page < 100; page++) {
        const args = [];
        if (opt !== null) args.push(`${req.name}=${enc(opt)}`);
        if (skip) args.push(`skip=${skip}`);
        const suffix = args.length ? '/' + args.join('&') : '';
        let metas;
        try {
          metas = (await getJson(`/catalog/${cat.type}/${enc(cat.id)}${suffix}.json`)).metas || [];
        } catch (e) { console.error(cat.id, e.message); break; }
        const fresh = metas.filter(m => !seen.has(m.id));
        if (!fresh.length) break;
        for (const m of fresh) {
          seen.add(m.id);
          if (FILTER.test(m.name || '')) {
            const key = Buffer.from(JSON.stringify([cat.type, m.id])).toString('base64url');
            found.set(key, { ...m, key });
          }
        }
        skip += metas.length;
        const paged = extras.some(e => e.name === 'skip') || (cat.extraSupported || []).includes('skip');
        if (!paged) break;
      }
    }
  }
  return found;
}

let cache, cachedAt = 0, loading;
async function channels() {
  if (cache && Date.now() - cachedAt < TTL) return cache;
  loading ||= loadChannels()
    .then(c => { cache = c; cachedAt = Date.now(); return c; })
    .finally(() => { loading = null; });
  return cache || loading;
}

async function streams(key) {
  const [type, id] = JSON.parse(Buffer.from(key, 'base64url').toString());
  return (await getJson(`/stream/${enc(type)}/${enc(id)}.json`)).streams || [];
}

const MANIFEST = {
  id: 'community.filtro.it', version: '1.0.0', name: 'Canali IT',
  description: 'Canali live con IT| nel nome', types: ['tv'], idPrefixes: ['itf:'],
  resources: ['catalog', 'meta', 'stream'],
  catalogs: [{ type: 'tv', id: 'it', name: 'Canali IT', extra: [{ name: 'skip' }] }]
};

const toMeta = c => ({ id: 'itf:' + c.key, type: 'tv', name: c.name, poster: c.poster || c.logo, posterShape: c.posterShape || 'square', logo: c.logo, background: c.background });

http.createServer(async (req, res) => {
  const send = (code, body, type = 'application/json', headers = {}) => {
    res.writeHead(code, { 'Content-Type': type + '; charset=utf-8', 'Access-Control-Allow-Origin': '*', ...headers });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  };
  try {
    let path = decodeURIComponent(req.url.split('?')[0]);
    if (path === '/health') return send(200, 'ok', 'text/plain');
    if (SECRET) {
      if (!path.startsWith(`/${SECRET}/`)) return send(404, { error: 'not found' });
      path = path.slice(SECRET.length + 1);
    }
    if (path === '/manifest.json') return send(200, MANIFEST);

    let m;
    if (path === '/playlist.m3u8' || path === '/playlist.m3u') {
      const host = process.env.RENDER_EXTERNAL_URL || `http://${req.headers.host}`;
      const base = host + (SECRET ? `/${enc(SECRET)}` : '');
      const lines = ['#EXTM3U'];
      for (const c of (await channels()).values()) {
        const name = c.name.replace(/[\r\n]+/g, ' ');
        lines.push(`#EXTINF:-1 tvg-logo="${c.logo || c.poster || ''}" group-title="IT",${name}`);
        lines.push(`${base}/play/${c.key}.m3u8`);
      }
      return send(200, lines.join('\n'), 'application/vnd.apple.mpegurl');
    }
    // Il link reale viene chiesto solo al momento della riproduzione
    if ((m = path.match(/^\/play\/([\w-]+)\.m3u8$/))) {
      const s = (await streams(m[1])).find(x => x.url);
      if (!s) return send(404, { error: 'nessuno stream' });
      res.writeHead(302, { Location: s.url });
      return res.end();
    }
    if ((m = path.match(/^\/catalog\/tv\/it(?:\/skip=(\d+))?\.json$/))) {
      const skip = Number(m[1] || 0);
      return send(200, { metas: [...(await channels()).values()].slice(skip, skip + 100).map(toMeta) });
    }
    if ((m = path.match(/^\/meta\/tv\/itf:([\w-]+)\.json$/))) {
      const c = (await channels()).get(m[1]);
      return c ? send(200, { meta: toMeta(c) }) : send(404, { error: 'not found' });
    }
    if ((m = path.match(/^\/stream\/tv\/itf:([\w-]+)\.json$/))) {
      return send(200, { streams: await streams(m[1]) });
    }
    send(404, { error: 'not found' });
  } catch (e) {
    console.error(e);
    send(502, { error: 'errore sorgente' });
  }
}).listen(process.env.PORT || 7000, () => console.log('Addon avviato'));
