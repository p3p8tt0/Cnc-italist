const express = require("express");
const app = express();
const PORT = process.env.PORT || 3000;

const NEEDLE = "IT|";

function baseFromManifest(manifestUrl) {
  return manifestUrl.trim().replace(/\/manifest\.json(\?.*)?$/i, "");
}

function escapeM3u(v) {
  return String(v || "").replace(/[\r\n]+/g, " ").replace(/"/g, "'");
}

async function fetchJson(url, timeoutMs = 10000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { signal: ctrl.signal });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.json();
  } finally {
    clearTimeout(t);
  }
}

function hasIT(meta, catalog) {
  const parts = [
    catalog?.name,
    catalog?.id,
    meta?.name,
    meta?.group,
    ...(Array.isArray(meta?.genres) ? meta.genres : [])
  ]
    .filter(Boolean)
    .map(String);
  return parts.some((s) => s.includes(NEEDLE));
}

async function mapLimit(items, limit, worker) {
  const out = [];
  let i = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await worker(items[idx]);
    }
  });
  await Promise.all(runners);
  return out;
}

app.get("/", (_req, res) => {
  res.type("html").send(`<!doctype html>
<html lang="it">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Stremio Live IT| -> M3U8</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 640px; margin: 4rem auto; padding: 0 1rem; }
    input { width: 100%; padding: .75rem; font-size: 1rem; box-sizing: border-box; }
    button { margin-top: .75rem; padding: .75rem 1.25rem; font-size: 1rem; cursor: pointer; }
  </style>
</head>
<body>
  <h1>Esporta canali live IT| in M3U8</h1>
  <form action="/playlist.m3u8" method="get">
    <label for="addon">URL manifest.json dell'addon Stremio</label>
    <input id="addon" name="addon" type="url" required placeholder="https://esempio-addon.com/manifest.json" />
    <button type="submit">Cerca e scarica .m3u8</button>
  </form>
</body>
</html>`);
});

app.get("/playlist.m3u8", async (req, res) => {
  const addon = req.query.addon;
  if (!addon) return res.status(400).type("text/plain").send("Manca ?addon=");

  let baseUrl;
  try {
    baseUrl = baseFromManifest(new URL(addon).toString());
  } catch {
    return res.status(400).type("text/plain").send("URL manifest non valido");
  }

  try {
    const manifest = await fetchJson(`${baseUrl}/manifest.json`);
    const catalogs = (manifest.catalogs || []).filter((c) => c.type === "tv" || c.type === "channel");

    const candidates = [];
    const seen = new Set();

    for (const cat of catalogs) {
      let data;
      try {
        data = await fetchJson(`${baseUrl}/catalog/${encodeURIComponent(cat.type)}/${encodeURIComponent(cat.id)}.json`);
      } catch {
        continue;
      }
      for (const meta of data.metas || []) {
        if (!hasIT(meta, cat)) continue;
        const key = `${cat.type}:${meta.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        candidates.push({ cat, meta });
      }
    }

    const rows = await mapLimit(candidates, 6, async ({ cat, meta }) => {
      try {
        const sData = await fetchJson(
          `${baseUrl}/stream/${encodeURIComponent(cat.type)}/${encodeURIComponent(meta.id)}.json`
        );
        const stream = (sData.streams || []).find(
          (s) => typeof s.url === "string" && s.url.startsWith("http")
        );
        if (!stream) return null;
        return {
          name: meta.name || meta.id,
          logo: meta.poster || "",
          group: cat.name || "IT|",
          url: stream.url
        };
      } catch {
        return null;
      }
    });

    const lines = ["#EXTM3U"];
    for (const r of rows.filter(Boolean)) {
      lines.push(
        `#EXTINF:-1 tvg-name="${escapeM3u(r.name)}" tvg-logo="${escapeM3u(r.logo)}" group-title="${escapeM3u(r.group)}",${escapeM3u(r.name)}`
      );
      lines.push(r.url);
    }

    res.setHeader("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="canali_it.m3u8"');
    return res.send(lines.join("\n"));
  } catch (err) {
    return res.status(502).type("text/plain").send(`Errore: ${err.message}`);
  }
});

app.listen(PORT, () => console.log(`Running on ${PORT}`));
