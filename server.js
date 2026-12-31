const express = require("express");
const crypto = require("crypto");
const http = require("http");
const app = express();
const PORT = process.env.PORT || 3000;

const DEFAULT_ADDON = (process.env.DEFAULT_ADDON || "").trim();
const DEFAULT_NEEDLE = "IT|";
const STREAM_CONCURRENCY = 2;
const CACHE_TTL_MS = 60 * 60 * 1000; // 1 ora
const CONSECUTIVE_EMPTY_LIMIT = 3;
const CONSECUTIVE_DUP_LIMIT = 3;

const cacheStore = new Map(); // cacheKey -> { updatedAt, expiresAt, channels, lookup, debug, promise }
const fallbackLookup = new Map(); // shortHash -> channel

function baseFromManifest(manifestUrl) {
  return String(manifestUrl || "")
    .trim()
    .replace(/\/manifest\.json(\?.*)?$/i, "")
    .replace(/\/+$/, "");
}

function escapeM3u(v) {
  return String(v || "").replace(/[\r\n]+/g, " ").replace(/"/g, "'");
}

function shortHash(input) {
  return crypto.createHash("sha1").update(String(input || "")).digest("hex").slice(0, 16);
}

function buildAddonId(addonUrl, needle) {
  const base = baseFromManifest(addonUrl) || "default";
  const digest = crypto
    .createHash("sha1")
    .update(`${base}|${needle || DEFAULT_NEEDLE}`)
    .digest("hex")
    .slice(0, 10);
  return `org.render.stremio.itlive.${digest}`;
}

function getCacheKey(addonUrl, needle, onlyLive) {
  return `${baseFromManifest(addonUrl)}|${String(needle || "").toLowerCase()}|${onlyLive ? "1" : "0"}`;
}

async function fetchJson(url) {
  const res = await fetch(url, {
    headers: {
      "User-Agent": "Mozilla/5.0 (Stremio-M3U8-Bridge)",
      Accept: "application/json, text/plain, */*"
    }
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return await res.json();
}

function supportsSkipExtra(cat) {
  if (Array.isArray(cat?.extra)) {
    return cat.extra.some((e) => e && (e.name === "skip" || e === "skip"));
  }
  if (Array.isArray(cat?.extraSupported)) {
    return cat.extraSupported.includes("skip");
  }
  return false;
}

function getSkipStep(cat) {
  if (Array.isArray(cat?.extra)) {
    const skipObj = cat.extra.find((e) => e && e.name === "skip");
    if (skipObj && typeof skipObj.step === "number" && skipObj.step > 0) {
      return skipObj.step;
    }
  }
  return 50;
}

function getGenreOptions(cat) {
  if (!Array.isArray(cat?.extra)) return [];
  const genreExtra = cat.extra.find((e) => e && e.name === "genre");
  if (!genreExtra || !Array.isArray(genreExtra.options)) return [];
  return genreExtra.options.filter(Boolean).map(String);
}

function normalizePipe(v) {
  return String(v || "").toLowerCase().replace(/\s*\|\s*/g, "|");
}

function matchesFilter(meta, cat, needle) {
  if (!needle) return true;
  const q = normalizePipe(needle);
  const parts = [
    cat?.name,
    cat?.id,
    cat?.type,
    meta?.name,
    meta?.description,
    meta?.group,
    ...(Array.isArray(meta?.genres) ? meta.genres : [])
  ]
    .filter(Boolean)
    .map(normalizePipe);
  return parts.some((s) => s.includes(q));
}

function isLiveCatalog(cat, onlyLive) {
  if (!onlyLive) return true;
  const t = String(cat?.type || "").toLowerCase();
  const id = String(cat?.id || "").toLowerCase();
  const name = String(cat?.name || "").toLowerCase();
  if (["tv", "channel", "channels", "live", "iptv"].includes(t)) return true;
  if (id.includes("tv") || id.includes("live") || id.includes("channel")) return true;
  if (name.includes("tv") || name.includes("live") || name.includes("canali")) return true;
  return false;
}

function decodeChannelFromId(metaId) {
  if (typeof metaId !== "string") return null;
  const raw = metaId.startsWith("cnc:") ? metaId.slice(4) : metaId;
  try {
    const normalized = raw.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
    const decoded = Buffer.from(padded, "base64").toString("utf8");
    const jsonStart = decoded.indexOf("{");
    if (jsonStart === -1) return null;
    const obj = JSON.parse(decoded.slice(jsonStart));
    if (typeof obj?.url === "string" && /^https?:\/\//i.test(obj.url)) {
      return {
        name: obj.name || null,
        url: obj.url,
        logo: obj.logo || "",
        group: obj.section || ""
      };
    }
  } catch {
    return null;
  }
  return null;
}

function extractStreamUrl(streamData) {
  const streams = Array.isArray(streamData?.streams) ? streamData.streams : [];
  const preferred = streams.find(
    (s) => typeof s?.url === "string" && s.url.includes(".m3u8")
  );
  if (preferred) return preferred.url;

  const direct = streams.find(
    (s) => typeof s?.url === "string" && /^https?:\/\//i.test(s.url)
  );
  if (direct) return direct.url;

  const external = streams.find(
    (s) => typeof s?.externalUrl === "string" && /^https?:\/\//i.test(s.externalUrl)
  );
  return external ? external.externalUrl : null;
}

async function fetchPaginatedPath(baseUrl, pathPrefix, canSkip, step, debugInfo, label) {
  const all = [];
  const seenPageSignatures = new Set();
  let consecutiveEmpty = 0;
  let consecutiveDup = 0;
  let page = 0;

  while (true) {
    const skip = page * step;
    const url =
      skip === 0
        ? `${baseUrl}${pathPrefix}.json`
        : `${baseUrl}${pathPrefix}/skip=${skip}.json`;

    let data;
    try {
      data = await fetchJson(url);
    } catch (err) {
      if (debugInfo) {
        debugInfo.catalogErrors.push({
          catalog: label,
          skip,
          error: err.message
        });
      }
      break;
    }

    const metas = Array.isArray(data?.metas) ? data.metas : [];
    if (!metas.length) {
      consecutiveEmpty += 1;
      if (consecutiveEmpty >= CONSECUTIVE_EMPTY_LIMIT) break;
      page += 1;
      continue;
    }
    consecutiveEmpty = 0;

    const sig = `${metas.length}:${metas[0]?.id || ""}:${metas[metas.length - 1]?.id || ""}`;
    if (page > 0 && seenPageSignatures.has(sig)) {
      consecutiveDup += 1;
      if (consecutiveDup >= CONSECUTIVE_DUP_LIMIT) break;
      page += 1;
      continue;
    }
    consecutiveDup = 0;
    seenPageSignatures.add(sig);

    all.push(...metas);
    if (debugInfo) debugInfo.pagesFetched += 1;

    if (!canSkip && page === 0) break;
    page += 1;
  }

  return all;
}

async function fetchAllCatalogMetas(baseUrl, cat, needle, debugInfo) {
  const encodedType = encodeURIComponent(cat.type);
  const encodedId = encodeURIComponent(cat.id);
  const basePath = `/catalog/${encodedType}/${encodedId}`;
  const canSkip = supportsSkipExtra(cat);
  const step = getSkipStep(cat);

  const rawMetas = await fetchPaginatedPath(
    baseUrl,
    basePath,
    canSkip,
    step,
    debugInfo,
    `${cat.type}/${cat.id}`
  );

  // Deduplica prima del filtro mantenendo l'ordine di arrivo
  const byId = new Map();
  for (const m of rawMetas) {
    if (!m?.id) continue;
    if (!byId.has(m.id)) {
      byId.set(m.id, m);
    } else if (Array.isArray(m.genres) && m.genres.length) {
      const existing = byId.get(m.id);
      existing.genres = [...new Set([...(existing.genres || []), ...m.genres])];
    }
  }

  const q = normalizePipe(needle);
  const genreOptions = getGenreOptions(cat).filter((g) => {
    const gl = normalizePipe(g);
    return !q || gl.includes(q) || gl.includes("italy") || gl.startsWith("it");
  });

  for (const genre of genreOptions) {
    const genrePath = `${basePath}/genre=${encodeURIComponent(genre)}`;
    const genreMetas = await fetchPaginatedPath(
      baseUrl,
      genrePath,
      canSkip,
      step,
      debugInfo,
      `${cat.type}/${cat.id} [genre=${genre}]`
    );
    for (const m of genreMetas) {
      if (!m?.id) continue;
      if (!byId.has(m.id)) {
        m.genres = [...new Set([...(Array.isArray(m.genres) ? m.genres : []), genre])];
        byId.set(m.id, m);
      } else {
        const existing = byId.get(m.id);
        existing.genres = [...new Set([...(existing.genres || []), ...(m.genres || []), genre])];
      }
    }
  }

  return [...byId.values()];
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;

  async function runWorker() {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx], idx);
    }
  }

  const workers = Array.from(
    { length: Math.min(limit, Math.max(items.length, 1)) },
    runWorker
  );
  await Promise.all(workers);
  return results;
}

function compareChannelsDeterministic(a, b) {
  const ga = String(a.group || "").toLowerCase();
  const gb = String(b.group || "").toLowerCase();
  if (ga !== gb) return ga.localeCompare(gb, "it", { sensitivity: "base" });

  const na = String(a.name || "").toLowerCase();
  const nb = String(b.name || "").toLowerCase();
  if (na !== nb) return na.localeCompare(nb, "it", { sensitivity: "base" });

  return String(a.url || "").localeCompare(String(b.url || ""));
}

async function scanAddonFresh({ addonUrl, needle, onlyLive, cacheKey }) {
  const baseUrl = baseFromManifest(new URL(addonUrl).toString());
  const manifest = await fetchJson(`${baseUrl}/manifest.json`);
  const allCatalogs = Array.isArray(manifest?.catalogs) ? manifest.catalogs : [];
  const catalogs = allCatalogs.filter((c) => isLiveCatalog(c, onlyLive));

  const debug = {
    baseUrl,
    manifestName: manifest?.name || "",
    totalCatalogs: allCatalogs.length,
    selectedCatalogs: catalogs.map((c) => ({ id: c.id, type: c.type, name: c.name })),
    pagesFetched: 0,
    totalMetasRead: 0,
    dedupedMetasCount: 0,
    matchedCount: 0,
    decodedDirectly: 0,
    streamErrors: [],
    catalogErrors: [],
    skippedNoUrl: 0
  };

  const candidatesById = new Map();

  for (const cat of catalogs) {
    const metas = await fetchAllCatalogMetas(baseUrl, cat, needle, debug);
    debug.totalMetasRead += metas.length;

    // Deduplica per cat.type:meta.id PRIMA del filtro
    for (const meta of metas) {
      if (!meta?.id) continue;
      const key = `${cat.type}:${meta.id}`;
      if (!candidatesById.has(key)) {
        candidatesById.set(key, { cat, meta });
      }
    }
  }

  debug.dedupedMetasCount = candidatesById.size;

  const candidates = [...candidatesById.values()].filter(({ cat, meta }) =>
    matchesFilter(meta, cat, needle)
  );
  debug.matchedCount = candidates.length;

  const localLookup = new Map();

  const entries = await mapLimit(candidates, STREAM_CONCURRENCY, async ({ cat, meta }) => {
    let name = meta.name || meta.id;
    let logo = meta.poster || "";
    let group = String(cat.name || needle || "TV").trim();
    let url = null;

    const direct = decodeChannelFromId(meta.id);
    if (direct) {
      debug.decodedDirectly += 1;
      name = direct.name || name;
      logo = direct.logo || logo;
      group = String(direct.group || group).trim();
      url = direct.url;
    } else {
      const streamUrl = `${baseUrl}/stream/${encodeURIComponent(cat.type)}/${encodeURIComponent(meta.id)}.json`;
      try {
        const streamData = await fetchJson(streamUrl);
        url = extractStreamUrl(streamData);
        if (!url) {
          debug.skippedNoUrl += 1;
          return null;
        }
        const matchedGenre = Array.isArray(meta?.genres)
          ? meta.genres.find((g) => normalizePipe(g).includes(normalizePipe(needle)))
          : null;
        group = String(matchedGenre || group).trim();
      } catch (err) {
        debug.streamErrors.push({
          id: meta.id,
          name: meta.name || "",
          error: err.message
        });
        return null;
      }
    }

    const hashKey = shortHash(`${cacheKey}|${cat.type}|${meta.id}|${url}`);
    const record = {
      hashKey,
      id: `itlive:${hashKey}`,
      name,
      logo,
      group,
      url
    };

    localLookup.set(hashKey, record);
    fallbackLookup.set(hashKey, record);
    return record;
  });

  const channels = entries.filter(Boolean).sort(compareChannelsDeterministic);

  console.log(
    `[cache-refresh] key=${cacheKey} pages=${debug.pagesFetched} deduped=${debug.dedupedMetasCount} matched=${debug.matchedCount} channels=${channels.length} errors=${debug.streamErrors.length}`
  );

  return { channels, lookup: localLookup, debug };
}

async function getCachedAddon({ addonUrl, needle, onlyLive, forceRefresh = false }) {
  const key = getCacheKey(addonUrl, needle, onlyLive);
  const now = Date.now();
  const entry = cacheStore.get(key);

  if (!forceRefresh && entry && entry.channels && entry.expiresAt > now) {
    return { ...entry, cacheKey: key, fromCache: true };
  }

  if (!forceRefresh && entry && entry.channels) {
    if (!entry.promise) {
      entry.promise = scanAddonFresh({ addonUrl, needle, onlyLive, cacheKey: key })
        .then((res) => {
          cacheStore.set(key, {
            updatedAt: Date.now(),
            expiresAt: Date.now() + CACHE_TTL_MS,
            channels: res.channels,
            lookup: res.lookup,
            debug: res.debug,
            promise: null
          });
        })
        .catch((err) => {
          console.error("[cache-bg-error]", err.message);
          entry.promise = null;
        });
    }
    return { ...entry, cacheKey: key, fromCache: true, stale: true };
  }

  if (entry?.promise) {
    await entry.promise;
    const after = cacheStore.get(key);
    if (after?.channels) return { ...after, cacheKey: key, fromCache: true };
  }

  const promise = scanAddonFresh({ addonUrl, needle, onlyLive, cacheKey: key });
  cacheStore.set(key, { ...(entry || {}), promise });

  try {
    const res = await promise;
    const fresh = {
      updatedAt: Date.now(),
      expiresAt: Date.now() + CACHE_TTL_MS,
      channels: res.channels,
      lookup: res.lookup,
      debug: res.debug,
      promise: null
    };
    cacheStore.set(key, fresh);
    return { ...fresh, cacheKey: key, fromCache: false };
  } catch (err) {
    cacheStore.delete(key);
    throw err;
  }
}

setInterval(() => {
  for (const [key, entry] of cacheStore.entries()) {
    if (!entry?.debug?.baseUrl || entry.promise) continue;
    const [, needle, liveFlag] = key.split("|");
    const addonUrl = `${entry.debug.baseUrl}/manifest.json`;
    entry.promise = scanAddonFresh({
      addonUrl,
      needle: needle || DEFAULT_NEEDLE,
      onlyLive: liveFlag !== "0",
      cacheKey: key
    })
      .then((res) => {
        cacheStore.set(key, {
          updatedAt: Date.now(),
          expiresAt: Date.now() + CACHE_TTL_MS,
          channels: res.channels,
          lookup: res.lookup,
          debug: res.debug,
          promise: null
        });
      })
      .catch((err) => {
        console.error("[cron-refresh-error]", err.message);
        entry.promise = null;
      });
  }
}, CACHE_TTL_MS);

function resolveAddonParams(req) {
  const addonUrl = String(req.query.addon || DEFAULT_ADDON || "").trim();
  const needle = String(req.query.q ?? DEFAULT_NEEDLE).trim();
  const onlyLive = req.query.onlyLive !== "0";
  return { addonUrl, needle, onlyLive };
}

function buildManifest(addonUrl, needle) {
  const id = buildAddonId(addonUrl, needle);
  const label = needle || "ALL";
  return {
    id,
    version: "1.0.0",
    name: `IT Live Bridge (${label})`,
    description: "Addon Stremio con lookup isolato per cache, deduplica pre-filtro e ordinamento deterministico.",
    resources: ["catalog", "stream"],
    types: ["tv"],
    idPrefixes: ["itlive:"],
    catalogs: [
      {
        type: "tv",
        id: "cnc_it_live",
        name: `Canali ${label}`,
        extra: [
          { name: "genre", isRequired: false },
          { name: "search", isRequired: false },
          { name: "skip", isRequired: false }
        ]
      }
    ],
    behaviorHints: {
      configurable: true,
      configurationRequired: !DEFAULT_ADDON && !addonUrl
    }
  };
}

app.get("/health", (_req, res) => res.status(200).send("ok"));

app.get("/", (_req, res) => {
  res.type("html").send(`<!doctype html>
<html lang="it">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Stremio IT Live Addon + M3U8</title>
  <style>
    :root { color-scheme: dark; }
    body {
      font-family: system-ui, -apple-system, sans-serif;
      background: #0f1115; color: #e6e8ee;
      display: grid; place-items: center; min-height: 100vh; margin: 0; padding: 1rem;
    }
    .card {
      width: 100%; max-width: 640px; background: #171a21;
      border: 1px solid #262b36; border-radius: 14px; padding: 1.75rem;
      box-shadow: 0 12px 32px rgba(0,0,0,.35);
    }
    h1 { font-size: 1.35rem; margin: 0 0 .4rem; }
    p { color: #9aa3b2; font-size: .92rem; margin: 0 0 1.25rem; }
    label { display: block; font-size: .85rem; margin-bottom: .35rem; color: #c7cdd8; }
    input[type="url"], input[type="text"] {
      width: 100%; padding: .75rem .85rem; border-radius: 8px;
      border: 1px solid #2d3340; background: #0f1115; color: #fff;
      font-size: .95rem; box-sizing: border-box; margin-bottom: 1rem;
    }
    .check {
      display: flex; align-items: center; gap: .5rem;
      font-size: .9rem; color: #c7cdd8; margin-bottom: 1rem;
    }
    .row { display: flex; gap: .6rem; flex-wrap: wrap; }
    button, a.btn {
      flex: 1; text-align: center; text-decoration: none;
      padding: .8rem 1rem; border: 0; border-radius: 8px;
      background: #4f7cff; color: #fff; font-size: .95rem; font-weight: 600;
      cursor: pointer;
    }
    button.secondary, a.btn.secondary { background: #252b38; color: #dbe1ec; flex: 0 0 auto; }
    .box {
      margin-top: 1.15rem; background: #0f1115; border: 1px solid #262b36;
      border-radius: 10px; padding: .95rem; display: none;
    }
    .copy-row { display: flex; gap: .5rem; margin-top: .45rem; }
    .copy-row input { margin-bottom: 0; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .85rem; }
    .copy-row button { flex: 0 0 auto; padding: .65rem .9rem; font-size: .88rem; }
    .meta-links { margin-top: .75rem; font-size: .85rem; }
    .meta-links a { color: #7aa2ff; }
    #status { margin-top: .75rem; font-size: .86rem; color: #9aa3b2; }
  </style>
</head>
<body>
  <main class="card">
    <h1>Stremio IT Live Addon + M3U8</h1>
    <p>Incolla il <code>manifest.json</code> sorgente, genera il link manifest per Stremio (con cache oraria) oppure scarica la playlist <code>.m3u8</code>.</p>
    <form id="f" action="/playlist.m3u8" method="get">
      <label for="addon">URL manifest.json sorgente</label>
      <input id="addon" name="addon" type="url" required placeholder="https://esempio-addon.com/manifest.json" />
      <label for="q">Filtro (default: IT|)</label>
      <input id="q" name="q" type="text" value="IT|" />
      <label class="check">
        <input id="onlyLive" name="onlyLive" type="checkbox" value="1" checked />
        Solo cataloghi live
      </label>
      <div class="row">
        <button id="genBtn" type="button">Genera manifest</button>
        <button type="submit">Scarica .m3u8</button>
        <a id="dbgBtn" class="btn secondary" href="#" target="_blank" rel="noopener">Debug</a>
      </div>
    </form>

    <div class="box" id="outBox">
      <label for="manifestOut">URL manifest da copiare e incollare in Stremio</label>
      <div class="copy-row">
        <input id="manifestOut" type="text" readonly />
        <button id="copyBtn" type="button" class="secondary">Copia</button>
      </div>
      <div class="meta-links">
        <a id="openManifest" href="#" target="_blank" rel="noopener">Apri manifest.json</a> ·
        <a id="directM3u" href="#" target="_blank" rel="noopener">Link diretto .m3u8</a>
      </div>
    </div>
    <div id="status"></div>
  </main>
  <script>
    const f = document.getElementById("f");
    const addon = document.getElementById("addon");
    const q = document.getElementById("q");
    const onlyLive = document.getElementById("onlyLive");
    const genBtn = document.getElementById("genBtn");
    const dbgBtn = document.getElementById("dbgBtn");
    const outBox = document.getElementById("outBox");
    const manifestOut = document.getElementById("manifestOut");
    const copyBtn = document.getElementById("copyBtn");
    const openManifest = document.getElementById("openManifest");
    const directM3u = document.getElementById("directM3u");
    const status = document.getElementById("status");

    function buildUrls() {
      const a = addon.value.trim();
      if (!a) return null;
      const params = new URLSearchParams({
        addon: a,
        q: q.value.trim() || "IT|",
        onlyLive: onlyLive.checked ? "1" : "0"
      });
      const origin = window.location.origin;
      return {
        manifestUrl: origin + "/manifest.json?" + params.toString(),
        m3uUrl: origin + "/playlist.m3u8?" + params.toString(),
        debugUrl: origin + "/debug?" + params.toString()
      };
    }

    function syncDebug() {
      const u = buildUrls();
      dbgBtn.href = u ? u.debugUrl : "#";
    }

    addon.addEventListener("input", syncDebug);
    q.addEventListener("input", syncDebug);
    onlyLive.addEventListener("change", syncDebug);

    genBtn.addEventListener("click", async () => {
      if (!addon.checkValidity()) {
        addon.reportValidity();
        return;
      }
      const u = buildUrls();
      genBtn.disabled = true;
      status.textContent = "Verifica manifest in corso...";
      try {
        const res = await fetch(u.manifestUrl);
        if (!res.ok) throw new Error("HTTP " + res.status);
        const manifest = await res.json();
        manifestOut.value = u.manifestUrl;
        openManifest.href = u.manifestUrl;
        directM3u.href = u.m3uUrl;
        dbgBtn.href = u.debugUrl;
        outBox.style.display = "block";
        status.textContent = "Manifest generato: " + (manifest.name || "Addon") + " (" + manifest.id + ").";
      } catch (err) {
        status.textContent = "Errore generazione manifest: " + err.message;
      } finally {
        genBtn.disabled = false;
      }
    });

    copyBtn.addEventListener("click", async () => {
      manifestOut.select();
      try {
        await navigator.clipboard.writeText(manifestOut.value);
        copyBtn.textContent = "Copiato";
      } catch {
        document.execCommand("copy");
        copyBtn.textContent = "Copiato";
      }
      setTimeout(() => { copyBtn.textContent = "Copia"; }, 1800);
    });

    f.addEventListener("submit", () => {
      syncDebug();
      status.textContent = "Preparazione download .m3u8...";
    });
  </script>
</body>
</html>`);
});

app.get("/manifest.json", (req, res) => {
  const { addonUrl, needle } = resolveAddonParams(req);
  res.json(buildManifest(addonUrl, needle));
});

function parseExtraString(extraStr) {
  const out = { genre: "", search: "", skip: 0 };
  if (!extraStr) return out;
  const decoded = decodeURIComponent(extraStr);
  const parts = decoded.split("&");
  for (const part of parts) {
    if (part.startsWith("genre=")) out.genre = part.slice(6).trim();
    else if (part.startsWith("search=")) out.search = part.slice(7).trim().toLowerCase();
    else if (part.startsWith("skip=")) out.skip = Number(part.slice(5)) || 0;
  }
  return out;
}

async function handleCatalog(req, res, extraRaw = "") {
  const { addonUrl, needle, onlyLive } = resolveAddonParams(req);
  if (!addonUrl) return res.json({ metas: [] });

  try {
    const cached = await getCachedAddon({ addonUrl, needle, onlyLive });
    const groups = [...new Set(cached.channels.map((c) => c.group).filter(Boolean))].sort((a, b) =>
      a.localeCompare(b, "it", { sensitivity: "base" })
    );
    let list = cached.channels;

    const parsed = parseExtraString(extraRaw);
    const genre = String(req.query.genre || parsed.genre || "").trim();
    const search = String(req.query.search || parsed.search || "").trim().toLowerCase();
    const skip = Number(req.query.skip ?? parsed.skip ?? 0) || 0;

    if (genre) list = list.filter((c) => c.group.trim() === genre);
    if (search) list = list.filter((c) => c.name.toLowerCase().includes(search));

    const metas = list.slice(skip).map((c) => ({
      id: c.id,
      type: "tv",
      name: c.name,
      poster: c.logo || undefined,
      posterShape: "landscape",
      genres: c.group ? [c.group] : []
    }));

    return res.json({ metas, genres: groups });
  } catch (err) {
    return res.status(502).json({ metas: [], error: err.message });
  }
}

app.get("/catalog/tv/cnc_it_live.json", (req, res) => handleCatalog(req, res, ""));
app.get("/catalog/tv/cnc_it_live/:extra.json", (req, res) => handleCatalog(req, res, req.params.extra || ""));

app.get("/stream/tv/:id.json", async (req, res) => {
  let raw = req.params.id || "";
  try { raw = decodeURIComponent(raw); } catch {}
  raw = raw.replace(/\.json$/i, "");

  if (!raw.startsWith("itlive:")) {
    const match = req.originalUrl.match(/\/stream\/tv\/(itlive[^/?]+)/i);
    if (match) {
      try { raw = decodeURIComponent(match[1]).replace(/\.json$/i, ""); } catch { raw = match[1]; }
    }
  }

  const key = raw.startsWith("itlive:") ? raw.slice(7) : raw;
  const { addonUrl, needle, onlyLive } = resolveAddonParams(req);

  let record = null;
  if (addonUrl) {
    const cacheKey = getCacheKey(addonUrl, needle, onlyLive);
    const entry = cacheStore.get(cacheKey);
    if (entry?.lookup) record = entry.lookup.get(key) || null;
  }

  if (!record) {
    for (const entry of cacheStore.values()) {
      if (entry?.lookup?.has(key)) {
        record = entry.lookup.get(key);
        break;
      }
    }
  }

  if (!record) record = fallbackLookup.get(key) || null;

  if (!record && DEFAULT_ADDON && cacheStore.size === 0) {
    try {
      const warmed = await getCachedAddon({
        addonUrl: DEFAULT_ADDON,
        needle: DEFAULT_NEEDLE,
        onlyLive: true
      });
      record = warmed.lookup?.get(key) || fallbackLookup.get(key) || null;
    } catch {}
  }

  if (!record?.url) return res.json({ streams: [] });

  return res.json({
    streams: [
      {
        name: "IT Live",
        title: record.name || "Stream",
        url: record.url
      }
    ]
  });
});

app.get("/debug", async (req, res) => {
  const { addonUrl, needle, onlyLive } = resolveAddonParams(req);
  const refresh = req.query.refresh === "1";
  if (!addonUrl) return res.status(400).json({ error: "Parametro ?addon= o DEFAULT_ADDON mancante" });

  try {
    const cached = await getCachedAddon({ addonUrl, needle, onlyLive, forceRefresh: refresh });
    return res.json({
      cacheKey: cached.cacheKey,
      count: cached.channels.length,
      lookupSize: cached.lookup ? cached.lookup.size : 0,
      fromCache: cached.fromCache,
      stale: Boolean(cached.stale),
      updatedAt: new Date(cached.updatedAt).toISOString(),
      expiresAt: new Date(cached.expiresAt).toISOString(),
      debug: cached.debug
    });
  } catch (err) {
    return res.status(502).json({ error: err.message });
  }
});

app.get("/playlist.m3u8", async (req, res) => {
  const { addonUrl, needle, onlyLive } = resolveAddonParams(req);
  const refresh = req.query.refresh === "1";
  if (!addonUrl) {
    return res.status(400).type("text/plain").send("Parametro ?addon= o DEFAULT_ADDON mancante");
  }

  try {
    const cached = await getCachedAddon({ addonUrl, needle, onlyLive, forceRefresh: refresh });
    const lines = ["#EXTM3U"];
    for (const e of cached.channels) {
      lines.push(
        `#EXTINF:-1 tvg-name="${escapeM3u(e.name)}" tvg-logo="${escapeM3u(e.logo)}" group-title="${escapeM3u(e.group)}",${escapeM3u(e.name)}`
      );
      lines.push(e.url);
    }

    res.setHeader("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="canali_it.m3u8"');
    return res.send(lines.join("\n"));
  } catch (err) {
    return res.status(502).type("text/plain").send(`Errore: ${err.message}`);
  }
});

const server = http.createServer(app);
server.requestTimeout = 0;
server.headersTimeout = 0;
server.keepAliveTimeout = 0;

server.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});
