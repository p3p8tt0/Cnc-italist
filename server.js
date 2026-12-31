const http = require('http');

const clean = u => u.trim().replace(/^stremio:\/\//, 'https://').replace(/\/manifest\.json.*$/, '');
const SOURCE = clean(process.env.SOURCE_MANIFEST || '');
const SECRET = process.env.SECRET || '';
const TYPES = (process.env.LIVE_TYPES || '').split(',').filter(Boolean);
const FILTER = /(^|[^A-Z])IT\s*[|┃│｜]/i;
const TTL = 60 * 60 * 1000;
const enc = encodeURIComponent;

async function getJson(path, src = SOURCE) {
  const r = await fetch(src + path, { signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`Sorgente HTTP ${r.status}`);
  return r.json();
}

async function loadChannels(src = SOURCE) {
  const manifest = await getJson('/manifest.json', src);
  const found = new Map();
  for (const cat of (manifest.catalogs || []).filter(c => TYPES.length ? TYPES.includes(c.type) : !['movie', 'series'].includes(c.type))) {
    const extras = cat.extra || [];
    // Cataloghi con filtro obbligatorio (es. genere): li scorro tutti
    const genre = extras.find(e => e.name === 'genre');
    const options = genre?.options || cat.genres || [];
    if (extras.some(e => e.isRequired && e.name !== 'genre')) continue;
    // Se ci sono categorie IT| bastano quelle, altrimenti le scorro tutte
    const itOptions = options.filter(o => FILTER.test(o));
    const visits = itOptions.length ? itOptions : [...options];
    if (!genre?.isRequired) visits.unshift(null);
    for (const opt of visits) {
      const seen = new Set();
      let skip = 0;
      for (let page = 0; page < 100; page++) {
        const args = [];
        if (opt !== null) args.push(`genre=${enc(opt)}`);
        if (skip) args.push(`skip=${skip}`);
        const suffix = args.length ? '/' + args.join('&') : '';
        let metas;
        try {
          metas = (await getJson(`/catalog/${cat.type}/${enc(cat.id)}${suffix}.json`, src)).metas || [];
        } catch (e) { console.error(cat.id, e.message); break; }
        const fresh = metas.filter(m => !seen.has(m.id));
        if (!fresh.length) break;
        for (const m of fresh) {
          seen.add(m.id);
          if (FILTER.test(m.name || '') || (opt !== null && FILTER.test(opt))) {
            const key = Buffer.from(JSON.stringify([cat.type, m.id])).toString('base64url');
            found.set(key, { ...m, key });
          }
        }
        skip += metas.length;
      }
      console.log(`${cat.type}/${cat.id} [${opt ?? 'tutti'}]: letti ${seen.size}, trovati finora ${found.size}`);
    }
  }
  return found;
}

let cache, cachedAt = 0, loading;
async function channels() {
  if (cache && Date.now() - cachedAt < TTL) return cache;
  const p = refresh();
  return cache || p;
}

// Se l'aggiornamento fallisce resta valida la lista precedente
function refresh() {
  if (!loading) {
    loading = loadChannels()
      .then(c => { cache = c; cachedAt = Date.now(); return c; })
      .finally(() => { loading = null; });
    loading.catch(e => console.error('Aggiornamento fallito:', e.message));
  }
  return loading;
}

if (SOURCE) {
  refresh();
  setInterval(refresh, TTL);
}

async function streams(key, src = SOURCE) {
  const [type, id] = JSON.parse(Buffer.from(key, 'base64url').toString());
  return (await getJson(`/stream/${enc(type)}/${enc(id)}.json`, src)).streams || [];
}

const PAGE = `<!doctype html><html lang="it"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Canali IT</title>
<body style="font-family:sans-serif;max-width:30em;margin:2em auto;padding:0 1em">
<h2>Canali IT| in M3U8</h2>
<form method="post" action="scarica">
<input name="url" required placeholder="Incolla il link manifest.json" style="width:100%;box-sizing:border-box;padding:12px">
<button style="margin-top:12px;padding:12px;width:100%">Scarica</button>
</form><p>Dopo il tocco attendi: con molti canali servono alcuni minuti.</p>`;

async function exportList(src) {
  const list = [...(await loadChannels(src)).values()];
  const out = [];
  // 5 canali alla volta, per non sovraccaricare la sorgente
  for (let i = 0; i < list.length; i += 5) {
    out.push(...await Promise.all(list.slice(i, i + 5).map(async c => {
      try {
        const s = (await streams(c.key, src)).find(x => x.url);
        if (!s) return null;
        const name = c.name.replace(/[\r\n]+/g, ' ');
        return `#EXTINF:-1 tvg-logo="${c.logo || c.poster || ''}" group-title="IT",${name}\n${s.url}`;
      } catch { return null; }
    })));
  }
  return ['#EXTM3U', ...out.filter(Boolean)].join('\n');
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
      if (path === `/${SECRET}`) return send(302, '', 'text/plain', { Location: `/${enc(SECRET)}/` });
      if (!path.startsWith(`/${SECRET}/`)) return send(404, { error: 'not found' });
      path = path.slice(SECRET.length + 1);
    }
    if (path === '/') return send(200, PAGE, 'text/html');
    if (path === '/scarica' && req.method === 'POST') {
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 10000) return send(413, 'Link troppo lungo', 'text/plain');
      }
      const src = clean(new URLSearchParams(body).get('url') || '');
      if (!/^https?:\/\//.test(src)) return send(400, 'Link non valido', 'text/plain');
      return send(200, await exportList(src), 'application/vnd.apple.mpegurl',
        { 'Content-Disposition': 'attachment; filename="canali_it.m3u8"' });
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
