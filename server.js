'use strict';

const express = require('express');
const path = require('node:path');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const dns = require('node:dns').promises;
const crypto = require('node:crypto');
const ipaddr = require('ipaddr.js');
const archiver = require('archiver');
const cheerio = require('cheerio');
const { chromium } = require('playwright');

const app = express();
const PORT = Number(process.env.PORT || 4173);
const HOST = process.env.HOST || '127.0.0.1';
const ROOT = __dirname;
// Writable-override for hosted environments (Railway/Docker): the deploy dir is read-only there.
const EXPORTS_DIR = process.env.EXPORTS_DIR ? path.resolve(process.env.EXPORTS_DIR) : path.join(ROOT, 'exports');
const PUBLIC_DIR = path.join(ROOT, 'public');
const jobs = new Map();
const dnsCache = new Map();

app.use(express.json({ limit: '64kb' }));
app.use(express.static(PUBLIC_DIR));

function safeId() {
  return crypto.randomBytes(9).toString('hex');
}

function hash(value) {
  return crypto.createHash('sha1').update(value).digest('hex').slice(0, 10);
}

function isPublicIp(value) {
  try {
    let addr = ipaddr.parse(value);
    if (addr.kind() === 'ipv6' && addr.isIPv4MappedAddress()) addr = addr.toIPv4Address();
    return addr.range() === 'unicast';
  } catch {
    return false;
  }
}

async function assertPublicUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('Enter a valid website URL, including https:// or http://.');
  }

  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error('Only public HTTP and HTTPS websites are supported.');
  }
  if (url.username || url.password) {
    throw new Error('URLs containing embedded usernames or passwords are not accepted.');
  }

  const hostname = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!hostname || hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local')) {
    throw new Error('Local and private network addresses are blocked.');
  }

  const literal = netAddress(hostname);
  if (literal) {
    if (!isPublicIp(literal)) throw new Error('Private or reserved IP addresses are blocked.');
    return url;
  }

  let result = dnsCache.get(hostname);
  if (!result || result.expires < Date.now()) {
    try {
      const records = await dns.lookup(hostname, { all: true, verbatim: true });
      if (!records.length || records.some((r) => !isPublicIp(r.address))) {
        throw new Error('The website resolves to a private or reserved network address and was blocked.');
      }
      result = { addresses: records.map((r) => r.address), expires: Date.now() + 60_000 };
      dnsCache.set(hostname, result);
    } catch (error) {
      throw new Error(error.message || 'The website hostname could not be resolved safely.');
    }
  }
  return url;
}

function netAddress(hostname) {
  // URL.hostname retains brackets around IPv6 literals.
  const value = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  return require('node:net').isIP(value) ? value : null;
}

function canonicalUrl(raw) {
  const u = new URL(raw);
  u.hash = '';
  if ((u.protocol === 'https:' && u.port === '443') || (u.protocol === 'http:' && u.port === '80')) u.port = '';
  return u.href;
}

function cleanPathPart(part) {
  let decoded = part;
  try { decoded = decodeURIComponent(part); } catch {}
  return decoded
    .replace(/[<>:"|?*\\\u0000-\u001f]/g, '_')
    .replace(/^\.+$/, '_')
    .replace(/\.{2,}/g, '.')
    .slice(0, 180) || '_';
}

function mimeExtension(contentType) {
  const mime = String(contentType || '').split(';')[0].trim().toLowerCase();
  const table = {
    'text/css': '.css',
    'text/javascript': '.js',
    'application/javascript': '.js',
    'application/x-javascript': '.js',
    'application/json': '.json',
    'application/manifest+json': '.webmanifest',
    'image/svg+xml': '.svg',
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'image/gif': '.gif',
    'image/webp': '.webp',
    'image/avif': '.avif',
    'image/x-icon': '.ico',
    'font/woff': '.woff',
    'font/woff2': '.woff2',
    'font/ttf': '.ttf',
    'font/otf': '.otf',
    'application/font-sfnt': '.ttf',
    'application/font-woff': '.woff',
    'application/font-woff2': '.woff2',
    'application/vnd.ms-fontobject': '.eot',
    'audio/mpeg': '.mp3',
    'audio/ogg': '.ogg',
    'video/mp4': '.mp4',
    'model/gltf-binary': '.glb',
    'model/gltf+json': '.gltf',
    'application/octet-stream': '.bin'
  };
  return table[mime] || '';
}

function resourceRelativePath(rawUrl, contentType) {
  const u = new URL(rawUrl);
  const host = cleanPathPart(u.host);
  const pieces = u.pathname.split('/').filter(Boolean).map(cleanPathPart);
  let filename = pieces.pop() || 'resource';
  if (!path.posix.extname(filename)) filename += mimeExtension(contentType) || '.bin';
  if (u.search) {
    const ext = path.posix.extname(filename);
    filename = filename.slice(0, -ext.length) + '__q_' + hash(u.search) + ext;
  }
  return path.posix.join('_assets', host, ...pieces, filename);
}

function pageRelativePath(rawUrl, siteOrigin) {
  const u = new URL(rawUrl);
  let parts = u.pathname.split('/').filter(Boolean).map(cleanPathPart);
  let result;
  if (parts.length === 0) {
    result = 'index.html';
  } else {
    const last = parts[parts.length - 1];
    if (path.posix.extname(last)) {
      result = path.posix.join(...parts);
      if (!/\.html?$/i.test(result)) result += '.html';
    } else {
      result = path.posix.join(...parts, 'index.html');
    }
  }
  if (u.search) {
    const ext = path.posix.extname(result) || '.html';
    result = result.slice(0, -ext.length) + '__q_' + hash(u.search) + ext;
  }
  return result;
}

function relativeReference(fromRel, toRel) {
  let rel = path.posix.relative(path.posix.dirname(fromRel), toRel);
  if (!rel.startsWith('.')) rel = './' + rel;
  return rel || './';
}

function resolveHttp(raw, base) {
  if (!raw || /^\s*(data:|blob:|javascript:|mailto:|tel:|about:|#)/i.test(raw)) return null;
  try {
    const u = new URL(raw.trim(), base);
    if (!['http:', 'https:'].includes(u.protocol)) return null;
    u.hash = '';
    return u.href;
  } catch {
    return null;
  }
}

function rewriteCss(css, sourceUrl, sourceRel, assetMap) {
  const replaceUrl = (raw) => {
    const resolved = resolveHttp(raw, sourceUrl);
    if (!resolved) return raw;
    const target = assetMap.get(canonicalUrl(resolved));
    return target ? relativeReference(sourceRel, target) : raw;
  };

  let output = css.replace(/url\(\s*(['"]?)(.*?)\1\s*\)/gi, (whole, quote, raw) => {
    const replacement = replaceUrl(raw.trim());
    return `url("${replacement}")`;
  });
  output = output.replace(/(@import\s+)(['"])([^'"]+)(\2)/gi, (whole, prefix, quote, raw, suffix) => {
    const replacement = replaceUrl(raw.trim());
    return `${prefix}${quote}${replacement}${suffix}`;
  });
  return output;
}

function rewriteSrcset(value, baseUrl, fromRel, lookup) {
  return String(value).split(',').map((entry) => {
    const trimmed = entry.trim();
    if (!trimmed) return trimmed;
    const match = trimmed.match(/^(\S+)(\s+.*)?$/);
    if (!match) return trimmed;
    const target = lookup(match[1], baseUrl);
    return (target || match[1]) + (match[2] || '');
  }).join(', ');
}

function buildOfflineRuntime(originalPageUrl, urlMap) {
  const mapJson = JSON.stringify(urlMap).replace(/</g, '\\u003c');
  const originalBase = JSON.stringify(originalPageUrl).replace(/</g, '\\u003c');
  return `/* Offline compatibility shim generated by Site Mirror. */
(() => {
  const map = ${mapJson};
  const originalBase = ${originalBase};
  const toLocal = (value) => {
    try {
      const raw = value && typeof value === 'object' && value.url ? value.url : String(value);
      const resolved = new URL(raw, originalBase);
      resolved.hash = '';
      return map[resolved.href] || map[resolved.origin + resolved.pathname] || value;
    } catch { return value; }
  };
  const nativeFetch = window.fetch ? window.fetch.bind(window) : null;
  if (nativeFetch) window.fetch = (input, init) => nativeFetch(toLocal(input), init);
  const nativeOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function(method, url, ...rest) {
    return nativeOpen.call(this, method, toLocal(url), ...rest);
  };
})();`;
}

async function ensureDir(filePath) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
}

function setJob(job, patch) {
  Object.assign(job, patch);
  job.updatedAt = Date.now();
}

async function crawlAndArchive(job, options) {
  const id = job.id;
  const jobDir = path.join(EXPORTS_DIR, id);
  const siteDir = path.join(jobDir, 'site');
  await fsp.mkdir(siteDir, { recursive: true });

  let browser;
  const pages = new Map();
  const assetMap = new Map();
  const capturedUrls = new Set();
  const captureTasks = [];
  let totalBytes = 0;
  const MAX_RESOURCE_BYTES = 25 * 1024 * 1024;
  const MAX_TOTAL_BYTES = 250 * 1024 * 1024;

  const startUrl = await assertPublicUrl(options.url);
  const startCanonical = canonicalUrl(startUrl.href);
  const siteOrigin = startUrl.origin;
  const startHost = startUrl.host;

  setJob(job, { status: 'running', stage: 'Launching browser', message: 'Starting Chromium…', pagesDone: 0, pagesFound: 1, assetsSaved: 0, bytesSaved: 0 });

  try {
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({
      viewport: { width: options.viewportWidth, height: options.viewportHeight },
      deviceScaleFactor: 1,
      ignoreHTTPSErrors: false,
      serviceWorkers: 'block'
    });
    const page = await context.newPage();
    page.setDefaultNavigationTimeout(35_000);
    page.setDefaultTimeout(12_000);

    await page.route('**/*', async (route) => {
      const requestUrl = route.request().url();
      if (!/^https?:/i.test(requestUrl)) return route.continue();
      try {
        await assertPublicUrl(requestUrl);
        await route.continue();
      } catch {
        await route.abort('blockedbyclient').catch(() => {});
      }
    });

    page.on('response', (response) => {
      const task = (async () => {
        const request = response.request();
        const type = request.resourceType();
        if (type === 'document' || response.status() < 200 || response.status() >= 400) return;
        const responseUrl = response.url();
        if (!/^https?:/i.test(responseUrl)) return;
        const parsed = new URL(responseUrl);
        if (!options.includeExternalAssets && parsed.host !== startHost) return;
        const key = canonicalUrl(responseUrl);
        if (capturedUrls.has(key)) return;
        capturedUrls.add(key);
        const headers = await response.allHeaders().catch(() => ({}));
        const contentType = headers['content-type'] || '';
        const declaredLength = Number(headers['content-length'] || 0);
        if (declaredLength > MAX_RESOURCE_BYTES || totalBytes > MAX_TOTAL_BYTES) return;
        const body = await response.body().catch(() => null);
        if (!body || body.length === 0 || body.length > MAX_RESOURCE_BYTES || totalBytes + body.length > MAX_TOTAL_BYTES) return;
        const rel = resourceRelativePath(responseUrl, contentType);
        const destination = path.join(siteDir, ...rel.split('/'));
        await ensureDir(destination);
        await fsp.writeFile(destination, body);
        assetMap.set(key, rel);
        // Preserve the pre-redirect request URL too, where it differs from the final response URL.
        const requestedKey = canonicalUrl(request.url());
        assetMap.set(requestedKey, rel);
        totalBytes += body.length;
        setJob(job, { assetsSaved: assetMap.size, bytesSaved: totalBytes });
      })().catch(() => {});
      captureTasks.push(task);
    });

    const queue = [{ url: startCanonical, depth: 0 }];
    const visited = new Set();
    const maxPages = options.maxPages;

    while (queue.length && visited.size < maxPages) {
      const item = queue.shift();
      const current = canonicalUrl(item.url);
      if (visited.has(current)) continue;
      visited.add(current);
      setJob(job, {
        stage: 'Rendering pages',
        message: `Rendering ${new URL(current).pathname || '/'} (${visited.size}/${maxPages})`,
        pagesDone: pages.size,
        pagesFound: Math.max(visited.size, queue.length + visited.size)
      });

      let response;
      try {
        response = await page.goto(current, { waitUntil: 'domcontentloaded' });
      } catch (error) {
        if (current === startCanonical) throw new Error(`Could not open the starting page: ${error.message}`);
        continue;
      }
      if (!response || response.status() >= 400) {
        if (current === startCanonical) throw new Error(`The starting page returned HTTP ${response ? response.status() : 'no response'}.`);
        continue;
      }
      const contentType = (response.headers()['content-type'] || '').toLowerCase();
      if (!contentType.includes('text/html') && !contentType.includes('application/xhtml+xml')) continue;

      await page.waitForLoadState('networkidle', { timeout: 8_000 }).catch(() => {});
      if (options.waitAfterLoadMs > 0) await page.waitForTimeout(options.waitAfterLoadMs);

      // Trigger common lazy-loading patterns by scrolling through the rendered page.
      await page.evaluate(async () => {
        const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const height = Math.max(document.body.scrollHeight, document.documentElement.scrollHeight);
        const step = Math.max(500, Math.floor(window.innerHeight * 0.8));
        for (let y = 0; y < height; y += step) {
          window.scrollTo(0, y);
          await pause(90);
        }
        window.scrollTo(0, 0);
        await pause(120);
      }).catch(() => {});

      const html = await page.content();
      const relPath = pageRelativePath(current, siteOrigin);
      pages.set(current, { url: current, html, relPath });
      setJob(job, { pagesDone: pages.size, pagesFound: Math.max(pages.size, queue.length + visited.size) });

      if (item.depth < options.depth && pages.size < maxPages) {
        const links = await page.locator('a[href], area[href]').evaluateAll((nodes) => nodes.map((node) => node.href).filter(Boolean)).catch(() => []);
        for (const href of links) {
          try {
            const next = new URL(href, current);
            next.hash = '';
            if (!['http:', 'https:'].includes(next.protocol) || next.origin !== siteOrigin) continue;
            if (next.pathname.match(/\.(?:pdf|zip|rar|7z|mp4|mp3|jpg|jpeg|png|gif|webp|svg|css|js|woff2?|ttf|ico)$/i)) continue;
            const key = canonicalUrl(next.href);
            if (!visited.has(key) && !queue.some((q) => q.url === key) && queue.length + visited.size < maxPages * 3) {
              queue.push({ url: key, depth: item.depth + 1 });
            }
          } catch {}
        }
      }
    }

    await Promise.allSettled(captureTasks);
    await context.close();
    await browser.close();
    browser = null;

    if (!pages.size) throw new Error('No HTML pages were captured. The website may require a browser challenge, login, or unsupported navigation.');

    setJob(job, { stage: 'Rewriting local links', message: 'Rewriting CSS, scripts, images, fonts, and page links for offline use…' });

    const pageMap = new Map();
    for (const [url, pageData] of pages) pageMap.set(url, pageData.relPath);

    for (const [url, pageData] of pages) {
      const $ = cheerio.load(pageData.html, { decodeEntities: false });
      // Runtime fetch/XHR rewrites must be relative to this specific saved page.
      const urlMapForRuntime = {};
      for (const [originalUrl, rel] of assetMap) urlMapForRuntime[originalUrl] = relativeReference(pageData.relPath, rel);
      for (const [originalUrl, rel] of pageMap) urlMapForRuntime[originalUrl] = relativeReference(pageData.relPath, rel);
      $('base').remove();
      $('meta[http-equiv="Content-Security-Policy" i]').remove();

      const lookup = (raw, base) => {
        const resolved = resolveHttp(raw, base);
        if (!resolved) return null;
        const key = canonicalUrl(resolved);
        const pageTarget = pageMap.get(key);
        const assetTarget = assetMap.get(key);
        const target = pageTarget || assetTarget;
        if (!target) return null;
        let fragment = '';
        try { fragment = new URL(raw, base).hash; } catch {}
        return relativeReference(pageData.relPath, target) + fragment;
      };

      $('[src], [href], [poster], [data-src], [data-lazy-src], [xlink\\:href], [background], [action], [formaction]').each((_, element) => {
        const attribs = ['src', 'href', 'poster', 'data-src', 'data-lazy-src', 'xlink:href', 'background', 'action', 'formaction'];
        for (const attr of attribs) {
          const oldValue = $(element).attr(attr);
          if (!oldValue) continue;
          const replacement = lookup(oldValue, url);
          if (replacement) {
            $(element).attr(attr, replacement);
            if (replacement.split(/[?#]/, 1)[0].toLowerCase().endsWith('.css')) $(element).removeAttr('integrity');
          }
        }
      });

      $('[srcset], [data-srcset]').each((_, element) => {
        for (const attr of ['srcset', 'data-srcset']) {
          const oldValue = $(element).attr(attr);
          if (oldValue) $(element).attr(attr, rewriteSrcset(oldValue, url, pageData.relPath, lookup));
        }
      });

      $('[style]').each((_, element) => {
        const oldValue = $(element).attr('style');
        if (oldValue) $(element).attr('style', rewriteCss(oldValue, url, pageData.relPath, assetMap));
      });

      $('style').each((_, element) => {
        const oldValue = $(element).html();
        if (oldValue) $(element).html(rewriteCss(oldValue, url, pageData.relPath, assetMap));
      });

      // Rewrite captured stylesheets after the complete resource map is known.
      const runtime = $('<script></script>').text(buildOfflineRuntime(url, urlMapForRuntime));
      $('head').prepend(runtime);

      const destination = path.join(siteDir, ...pageData.relPath.split('/'));
      await ensureDir(destination);
      await fsp.writeFile(destination, $.html(), 'utf8');
    }

    // Make the archive open at its root even when the captured URL was a nested route.
    const entryPage = pageMap.get(startCanonical);
    if (entryPage && entryPage !== 'index.html') {
      const safeEntry = entryPage.replace(/&/g, '&amp;').replace(/\"/g, '&quot;');
      const rootIndex = `<!doctype html><html><head><meta charset=\"utf-8\"><meta http-equiv=\"refresh\" content=\"0;url=${safeEntry}\"><title>Site Mirror</title></head><body><p>Opening captured page… <a href=\"${safeEntry}\">Continue</a></p><script>location.replace(${JSON.stringify(entryPage)});</script></body></html>`;
      await fsp.writeFile(path.join(siteDir, 'index.html'), rootIndex, 'utf8');
    }

    for (const [url, rel] of assetMap) {
      if (!rel.toLowerCase().endsWith('.css')) continue;
      const destination = path.join(siteDir, ...rel.split('/'));
      try {
        const css = await fsp.readFile(destination, 'utf8');
        const rewritten = rewriteCss(css, url, rel, assetMap);
        await fsp.writeFile(destination, rewritten, 'utf8');
      } catch {}
    }

    const readme = `SITE MIRROR EXPORT\n\nThis archive contains a best-effort offline copy of: ${options.url}\nCaptured HTML pages: ${pages.size}\nCaptured resources: ${assetMap.size}\n\nHOW TO PREVIEW\n1. Extract this ZIP.\n2. Open a terminal in the extracted folder.\n3. Run: python3 -m http.server 8000\n4. Visit: http://localhost:8000\n\nIMPORTANT LIMITATIONS\n- CSS hover states, local fonts, images, SVGs, scripts, and many loaded 2D/3D assets are retained when the site exposes them to the browser during capture.\n- This is a static snapshot, not a complete reconstruction of the original server. Login-only content, server-side actions, APIs not captured during browsing, WebSockets, DRM, bot challenges, and third-party services may not work offline.\n- Some sites intentionally prevent copying or reuse. Only archive sites and assets you are authorized to copy. This tool does not bypass authentication, paywalls, bot challenges, or access controls.\n`;
    await fsp.writeFile(path.join(siteDir, 'README-OFFLINE.txt'), readme, 'utf8');

    setJob(job, { stage: 'Creating ZIP', message: 'Packaging the mirrored website…' });
    const zipPath = path.join(EXPORTS_DIR, `${id}.zip`);
    await new Promise((resolve, reject) => {
      const output = fs.createWriteStream(zipPath);
      const archive = archiver('zip', { zlib: { level: 6 } });
      output.on('close', resolve);
      output.on('error', reject);
      archive.on('error', reject);
      archive.pipe(output);
      archive.directory(siteDir, false);
      archive.finalize();
    });

    setJob(job, {
      status: 'completed',
      stage: 'Complete',
      message: `Finished: ${pages.size} page(s), ${assetMap.size} resource(s).`,
      pagesDone: pages.size,
      pagesFound: pages.size,
      assetsSaved: assetMap.size,
      bytesSaved: totalBytes,
      downloadUrl: `/api/jobs/${id}/download`,
      completedAt: Date.now()
    });
  } catch (error) {
    if (browser) await browser.close().catch(() => {});
    setJob(job, { status: 'failed', stage: 'Failed', message: error.message || 'The capture failed.' });
    throw error;
  }
}

app.post('/api/jobs', async (req, res) => {
  const rawUrl = String(req.body?.url || '').trim();
  if (!rawUrl) return res.status(400).json({ error: 'Enter a website URL.' });

  let url;
  try {
    url = await assertPublicUrl(rawUrl);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }

  const options = {
    url: url.href,
    depth: Math.max(0, Math.min(3, Number(req.body?.depth ?? 1))),
    maxPages: Math.max(1, Math.min(50, Number(req.body?.maxPages ?? 10))),
    waitAfterLoadMs: Math.max(0, Math.min(10_000, Number(req.body?.waitAfterLoadMs ?? 1200))),
    includeExternalAssets: req.body?.includeExternalAssets !== false,
    viewportWidth: Math.max(800, Math.min(1920, Number(req.body?.viewportWidth ?? 1440))),
    viewportHeight: Math.max(600, Math.min(1200, Number(req.body?.viewportHeight ?? 900)))
  };

  const id = safeId();
  const job = {
    id,
    status: 'queued',
    stage: 'Queued',
    message: 'Your capture is queued.',
    pagesDone: 0,
    pagesFound: 0,
    assetsSaved: 0,
    bytesSaved: 0,
    createdAt: Date.now(),
    updatedAt: Date.now()
  };
  jobs.set(id, job);
  res.json({ id });

  crawlAndArchive(job, options).catch(() => {});
});

app.get('/api/jobs/:id', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found.' });
  res.json(job);
});

app.get('/api/jobs/:id/download', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job || job.status !== 'completed') return res.status(404).json({ error: 'The ZIP is not ready.' });
  const zipPath = path.join(EXPORTS_DIR, `${job.id}.zip`);
  if (!fs.existsSync(zipPath)) return res.status(404).json({ error: 'The archive was not found.' });
  res.download(zipPath, `site-mirror-${job.id}.zip`);
});

app.get('/api/health', (_req, res) => res.json({ ok: true }));

(async () => {
  await fsp.mkdir(EXPORTS_DIR, { recursive: true });
  app.listen(PORT, process.env.HOST || '127.0.0.1', () => {
    console.log(`Site Mirror is running at http://${process.env.HOST || '127.0.0.1'}:${PORT}`);
  });
})();
