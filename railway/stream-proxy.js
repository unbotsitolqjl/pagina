const http = require('http');
const url  = require('url');
const puppeteer = require('puppeteer');

const PORT = process.env.PORT || 3000;
const EMBED_BASE = 'https://embed.st/embed-noads/admin';

let browser, page, currentEmbed;

async function initBrowser() {
  browser = await puppeteer.launch({
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--no-first-run',
      '--no-zygote',
      '--single-process',
    ],
    executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || undefined,
  });
  page = await browser.newPage();
  await page.setRequestInterception(true);
  page.on('request', req => {
    const u = req.url();
    if (['image','font','stylesheet'].includes(req.resourceType()) ||
        u.includes('tiktok') || u.includes('google') || u.includes('facebook')) {
      req.abort();
    } else req.continue();
  });
  console.log('[puppeteer] Browser listo');
}

async function ensureEmbed(slug, embedId) {
  const key = `${slug}/${embedId}`;
  if (currentEmbed !== key) {
    await page.goto(`${EMBED_BASE}/${slug}/${embedId}`, { waitUntil: 'domcontentloaded', timeout: 15000 });
    currentEmbed = key;
    console.log(`[puppeteer] Loaded ${key}`);
  }
}

async function fetchViaPage(targetUrl) {
  return page.evaluate(async u => {
    try {
      const r = await fetch(u, { headers: { Accept: '*/*' }, mode: 'cors' });
      if (!r.ok) return { ok: false, status: r.status };
      const ct  = r.headers.get('content-type') || '';
      const buf = await r.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let bin = '';
      for (let i = 0; i < bytes.byteLength; i++) bin += String.fromCharCode(bytes[i]);
      return { ok: true, ct, b64: btoa(bin) };
    } catch (e) { return { ok: false, error: e.message }; }
  }, targetUrl);
}

function needsProxy(u) {
  try { return new URL(u).hostname.endsWith('strmd.st'); } catch { return false; }
}

function rewriteM3u8(text, baseUrl) {
  const proxyBase = process.env.PROXY_URL || ''; // URL pública de este servidor en Railway
  const origin = new URL(baseUrl).origin;
  return text.split('\n').map(line => {
    const t = line.trim();
    if (t && !t.startsWith('#')) {
      let abs = t.startsWith('http') ? t : t.startsWith('/') ? origin + t : baseUrl + t;
      return needsProxy(abs) ? `${proxyBase}/proxy?url=${encodeURIComponent(abs)}` : abs;
    }
    return line;
  }).join('\n');
}

const server = http.createServer(async (req, res) => {
  const parsed = url.parse(req.url, true);
  const p = parsed.pathname;

  // CORS — permite peticiones desde Hostinger
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

  // Health check
  if (p === '/') { res.writeHead(200); return res.end('DROP VAULT Proxy OK'); }

  // /load?slug=...&id=...   — carga el embed para dar contexto al proxy
  if (p === '/load') {
    const { slug, id = '1' } = parsed.query;
    if (!slug) { res.writeHead(400); return res.end('Missing slug'); }
    try {
      await ensureEmbed(slug, id);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error: e.message }));
    }
  }

  // /proxy?url=...
  if (p === '/proxy') {
    const targetUrl = parsed.query.url;
    if (!targetUrl) { res.writeHead(400); return res.end('Missing url'); }

    let parsedTarget;
    try { parsedTarget = new URL(targetUrl); } catch { res.writeHead(400); return res.end('Invalid url'); }
    if (!parsedTarget.hostname.endsWith('strmd.st')) { res.writeHead(403); return res.end('Not allowed'); }
    if (!page) { res.writeHead(503); return res.end('Browser not ready'); }

    try {
      const result = await fetchViaPage(targetUrl);
      if (!result.ok) { res.writeHead(502); return res.end(`Upstream error: ${result.status || result.error}`); }

      const body = Buffer.from(result.b64, 'base64');
      const ct   = result.ct || 'application/octet-stream';
      const isM3u8 = ct.includes('mpegurl') || targetUrl.includes('.m3u8') || targetUrl.includes('playlist');

      if (isM3u8) {
        const baseUrl   = targetUrl.slice(0, targetUrl.lastIndexOf('/') + 1);
        const rewritten = Buffer.from(rewriteM3u8(body.toString('utf8'), baseUrl));
        res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Content-Length': rewritten.length });
        return res.end(rewritten);
      }

      res.writeHead(200, { 'Content-Type': ct, 'Content-Length': body.length });
      return res.end(body);
    } catch (e) {
      res.writeHead(502);
      return res.end('Proxy error: ' + e.message);
    }
  }

  res.writeHead(404); res.end('Not found');
});

(async () => {
  await initBrowser();
  server.listen(PORT, () => console.log(`Proxy en http://localhost:${PORT}`));
})();
