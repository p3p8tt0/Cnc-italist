const express = require("express");
const app = express();
const PORT = process.env.PORT || 3000;

const DEFAULT_NEEDLE = "IT|";
const MAX_SKIP_PAGES = 40;
const STREAM_CONCURRENCY = 2;

function baseFromManifest(manifestUrl) {
  return String(manifestUrl || "")
    .trim()
    .replace(/\/manifest\.json(\?.*)?$/i, "")
    .replace(/\/+$/, "");
}

function escapeM3u(v) {
  return String(v || "").replace(/[\r\n]+/g, " ").replace(/"/g, "'");
}

async function fetchJson(url, timeoutMs = 12000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        "User-Agent": "Mozilla/5.0 (Stremio-M3U8-Bridge)",
        Accept: "application/json, text/plain, */*"
      }
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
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

function matchesFilter(meta, cat, needle) {
  if (!needle) return true;
  const q = needle.toLowerCase();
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
    .map(String);
  return parts.some((s) => s.toLowerCase().includes(q));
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

async function fetchAllCatalogMetas(baseUrl, cat, debugInfo) {
  const all = [];
  const seenPageSignatures = new Set();
  const canSkip = supportsSkipExtra(cat);
  const step = getSkipStep(cat);

  for (let page = 0; page < MAX_SKIP_PAGES; page++) {
    const skip = page * step;
    const encodedType = encodeURIComponent(cat.type);
    const encodedId = encodeURIComponent(cat.id);
    const url =
      skip === 0
        ? `${baseUrl}/catalog/${encodedType}/${encodedId}.json`
        : `${baseUrl}/catalog/${encodedType}/${encodedId}/skip=${skip}.json`;

    let data;
    try {
      data = await fetchJson(url);
    } catch (err) {
      if (debugInfo) {
        debugInfo.catalogErrors.push({
          catalog: `${cat.type}/${cat.id}`,
          skip,
          error: err.message
        });
      }
      break;
    }

    const metas = Array.isArray(data?.metas) ? data.metas : [];
    if (!metas.length) break;

    const sig = `${metas.length}:${metas[0]?.id || ""}:${metas[metas.length - 1]?.id || ""}`;
    if (page > 0 && seenPageSignatures.has(sig)) break;
    seenPageSignatures.add(sig);

    all.push(...metas);
    if (debugInfo) debugInfo.pagesFetched += 1;

    if (!canSkip && metas.length < 20) break;
    if (metas.length < 5) break;
  }

  return all;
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

async function scanAddon({ addonUrl, needle, onlyLive, includeDebug = false }) {
  const baseUrl = baseFromManifest(new URL(addonUrl).toString());
  const manifest = await fetchJson(`${baseUrl}/manifest.json`);
  const allCatalogs = Array.isArray(manifest?.catalogs) ? manifest.catalogs : [];
  const catalogs = allCatalogs.filter((c) => isLiveCatalog(c, onlyLive));

  const debugInfo = {
    baseUrl,
    manifestName: manifest?.name || "",
    totalCatalogs: allCatalogs.length,
    selectedCatalogs: catalogs.map((c) => ({ id: c.id, type: c.type, name: c.name })),
    pagesFetched: 0,
    totalMetasRead: 0,
    matchedCount: 0,
    decodedDirectly: 0,
    streamErrors: [],
    catalogErrors: [],
    skippedNoUrl: 0
  };

  const candidates = [];
  const seenKeys = new Set();

  for (const cat of catalogs) {
    const metas = await fetchAllCatalogMetas(baseUrl, cat, debugInfo);
    debugInfo.totalMetasRead += metas.length;

    for (const meta of metas) {
      if (!meta?.id) continue;
      if (!matchesFilter(meta, cat, needle)) continue;

      const key = `${cat.type}:${meta.id}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);

      candidates.push({ cat, meta });
    }
  }

  debugInfo.matchedCount = candidates.length;

  const entries = await mapLimit(candidates, STREAM_CONCURRENCY, async ({ cat, meta }) => {
    const direct = decodeChannelFromId(meta.id);
    if (direct) {
      debugInfo.decodedDirectly += 1;
      return {
        name: direct.name || meta.name || meta.id,
        logo: direct.logo || meta.poster || "",
        group: direct.group || cat.name || needle || "TV",
        url: direct.url
      };
    }

    const streamUrl = `${baseUrl}/stream/${encodeURIComponent(cat.type)}/${encodeURIComponent(meta.id)}.json`;
    try {
      const streamData = await fetchJson(streamUrl);
      const url = extractStreamUrl(streamData);
      if (!url) {
        debugInfo.skippedNoUrl += 1;
        return null;
      }

      const matchedGenre = Array.isArray(meta?.genres)
        ? meta.genres.find((g) => String(g).toLowerCase().includes(needle.toLowerCase()))
        : null;

      return {
        name: meta.name || meta.id,
        logo: meta.poster || "",
        group: matchedGenre || cat.name || needle || "TV",
        url
      };
    } catch (err) {
      debugInfo.streamErrors.push({
        id: meta.id,
        name: meta.name || "",
        error: err.message
      });
      return null;
    }
  });

  const validEntries = entries.filter(Boolean);

  const lines = ["#EXTM3U"];
  for (const e of validEntries) {
    lines.push(
      `#EXTINF:-1 tvg-name="${escapeM3u(e.name)}" tvg-logo="${escapeM3u(e.logo)}" group-title="${escapeM3u(e.group)}",${escapeM3u(e.name)}`
    );
    lines.push(e.url);
  }

  return {
    m3u8: lines.join("\n"),
    count: validEntries.length,
    debug: includeDebug ? debugInfo : undefined
  };
}

app.get("/health", (_req, res) => res.status(200).send("ok"));

app.get("/", (_req, res) => {
  res.type("html").send(`<!doctype html>
<html lang="it">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Stremio Live → M3U8</title>
  <style>
    :root { color-scheme: dark; }
    body {
      font-family: system-ui, -apple-system, sans-serif;
      background: #0f1115; color: #e6e8ee;
      display: grid; place-items: center; min-height: 100vh; margin: 0; padding: 1rem;
    }
    .card {
      width: 100%; max-width: 580px; background: #171a21;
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
      background: #4f7cff; color: #fff; font-size: .98rem; font-weight: 600;
      cursor: pointer;
    }
    a.btn.secondary {
      background: #252b38; color: #dbe1ec; flex: 0 0 auto;
    }
    button:disabled { opacity: .6; cursor: wait; }
    #status { margin-top: .9rem; font-size: .88rem; color: #9aa3b2; min-height: 1.2em; }
  </style>
</head>
<body>
  <main class="card">
    <h1>Stremio Live → M3U8</h1>
    <p>Incolla il <code>manifest.json</code> dell'addon per scansionare tutte le pagine dei cataloghi e scaricare la playlist.</p>
    <form id="f" action="/playlist.m3u8" method="get">
      <label for="addon">URL manifest.json</label>
      <input id="addon" name="addon" type="url" required placeholder="https://esempio-addon.com/manifest.json" />
      <label for="q">Filtro (default: IT|)</label>
      <input id="q" name="q" type="text" value="IT|" />
      <label class="check">
        <input id="onlyLive" name="onlyLive" type="checkbox" value="1" checked />
        Solo cataloghi live (disattiva se i canali sono sotto altri tipi)
      </label>
      <div class="row">
        <button id="btn" type="submit">Cerca e scarica .m3u8</button>
        <a id="dbg" class="btn secondary" href="#" target="_blank" rel="noopener">Debug JSON</a>
      </div>
    </form>
    <div id="status"></div>
  </main>
  <script>
    const f = document.getElementById("f");
    const addon = document.getElementById("addon");
    const q = document.getElementById("q");
    const onlyLive = document.getElementById("onlyLive");
    const dbg = document.getElementById("dbg");
    const btn = document.getElementById("btn");
    const status = document.getElementById("status");

    function updateDebugLink() {
      const params = new URLSearchParams({
        addon: addon.value.trim(),
        q: q.value.trim() || "IT|",
        onlyLive: onlyLive.checked ? "1" : "0"
      });
      dbg.href = "/debug?" + params.toString();
    }
    addon.addEventListener("input", updateDebugLink);
    q.addEventListener("input", updateDebugLink);
    onlyLive.addEventListener("change", updateDebugLink);

    f.addEventListener("submit", () => {
      updateDebugLink();
      btn.disabled = true;
      status.textContent = "Scansione paginata in corso... il download partirà al termine.";
      setTimeout(() => { btn.disabled = false; }, 25000);
    });
  </script>
</body>
</html>`);
});

app.get("/debug", async (req, res) => {
  const addonUrl = req.query.addon;
  if (!addonUrl) return res.status(400).json({ error: "Parametro ?addon= obbligatorio" });

  const needle = String(req.query.q ?? DEFAULT_NEEDLE).trim();
  const onlyLive = req.query.onlyLive !== "0";

  try {
    const result = await scanAddon({ addonUrl, needle, onlyLive, includeDebug: true });
    return res.json({
      count: result.count,
      debug: result.debug
    });
  } catch (err) {
    return res.status(502).json({ error: err.message });
  }
});

app.get("/playlist.m3u8", async (req, res) => {
  const addonUrl = req.query.addon;
  if (!addonUrl) {
    return res.status(400).type("text/plain").send("Parametro ?addon= obbligatorio");
  }

  const needle = String(req.query.q ?? DEFAULT_NEEDLE).trim();
  const onlyLive = req.query.onlyLive !== "0";

  try {
    const result = await scanAddon({ addonUrl, needle, onlyLive, includeDebug: true });
    console.log(
      `[scan] addon=${baseFromManifest(addonUrl)} pages=${result.debug.pagesFetched} metas=${result.debug.totalMetasRead} matched=${result.debug.matchedCount} decoded=${result.debug.decodedDirectly} streams=${result.count} noUrl=${result.debug.skippedNoUrl} streamErr=${result.debug.streamErrors.length}`
    );

    res.setHeader("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="canali_it.m3u8"');
    return res.send(result.m3u8);
  } catch (err) {
    return res.status(502).type("text/plain").send(`Errore: ${err.message}`);
  }
});

app.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});
