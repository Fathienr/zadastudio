import express from 'express';
import path from 'path';
import dns from 'dns/promises';
import net from 'net';
import crypto from 'crypto';
import { Readable } from 'stream';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const FIREBASE_PROJECT_ID = 'zada-yearbook';
const FIREBASE_CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';

// Short-lived caches (in-memory)
let cachedCerts = { certs: null, expiresAt: 0 };
const driveResolvedCache = new Map(); // fileId -> { url, cookie, expiresAt }
const DRIVE_CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_REDIRECTS = 6;
const UPSTREAM_TIMEOUT_MS = 20000;

app.use('/api', express.json({ limit: '64kb' }));

// Health check endpoint for container probes and warmups
app.get('/health', (req, res) => {
  res.status(200).json({ status: 'healthy', timestamp: new Date().toISOString() });
});

/* ==========================================================================
   SSRF Protection & URL Normalization Helpers
   ========================================================================== */

function isPrivateOrReservedIp(ip) {
  if (!ip) return true;
  const clean = ip.replace(/^::ffff:/i, '');
  const version = net.isIP(clean);
  if (!version) return true;

  if (version === 4) {
    const parts = clean.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
      return true;
    }
    const [a, b] = parts;
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
    if (a >= 224) return true; // Multicast & reserved
    return false;
  }

  const lower = clean.toLowerCase();
  if (lower === '::' || lower === '::1') return true;
  if (lower.startsWith('fc') || lower.startsWith('fd')) return true; // Unique local fc00::/7
  if (lower.startsWith('fe8') || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb')) {
    return true; // Link-local fe80::/10
  }
  if (lower.startsWith('ff')) return true; // Multicast
  return false;
}

async function assertSafePublicHttpsUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    throw Object.assign(new Error('Format URL tidak valid.'), { statusCode: 400 });
  }

  if (parsed.protocol !== 'https:') {
    throw Object.assign(new Error('Tautan PDF wajib menggunakan protokol HTTPS.'), { statusCode: 400 });
  }
  if (parsed.username || parsed.password) {
    throw Object.assign(new Error('URL tidak boleh menyertakan kredensial tertanam.'), { statusCode: 400 });
  }

  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    throw Object.assign(new Error('Host tautan tidak diizinkan.'), { statusCode: 400 });
  }

  if (net.isIP(host)) {
    if (isPrivateOrReservedIp(host)) {
      throw Object.assign(new Error('Alamat IP privat atau lokal tidak diizinkan.'), { statusCode: 400 });
    }
    return parsed;
  }

  let records;
  try {
    records = await dns.lookup(host, { all: true });
  } catch {
    throw Object.assign(new Error('Domain tautan PDF tidak dapat dijangkau (DNS gagal).'), { statusCode: 400 });
  }

  if (!records || !records.length || records.some((r) => isPrivateOrReservedIp(r.address))) {
    throw Object.assign(new Error('Tujuan tautan mengarah ke jaringan privat yang diblokir.'), { statusCode: 400 });
  }

  return parsed;
}

function extractGoogleDriveFileId(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    if (
      host !== 'drive.google.com' &&
      host !== 'docs.google.com' &&
      host !== 'drive.usercontent.google.com'
    ) {
      return null;
    }

    const filePathMatch = u.pathname.match(/\/file\/d\/([a-zA-Z0-9_-]{10,})/);
    if (filePathMatch) return filePathMatch[1];

    const idParam = u.searchParams.get('id');
    if (idParam && /^[a-zA-Z0-9_-]{10,}$/.test(idParam)) return idParam;

    return null;
  } catch {
    return null;
  }
}

function isAnyFlipUrl(rawUrl) {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return host === 'anyflip.com' || host.endsWith('.anyflip.com');
  } catch {
    return false;
  }
}

function mergeSetCookies(existingCookie, setCookieHeaders) {
  const jar = new Map();
  if (existingCookie) {
    existingCookie.split(';').forEach((part) => {
      const idx = part.indexOf('=');
      if (idx > 0) {
        jar.set(part.slice(0, idx).trim(), part.slice(idx + 1).trim());
      }
    });
  }
  (setCookieHeaders || []).forEach((sc) => {
    const first = String(sc).split(';')[0];
    const idx = first.indexOf('=');
    if (idx > 0) {
      jar.set(first.slice(0, idx).trim(), first.slice(idx + 1).trim());
    }
  });
  return Array.from(jar.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

async function safeFetchFollowRedirects(initialUrl, { method = 'GET', headers = {}, cookie = '' } = {}) {
  let currentUrl = initialUrl;
  let currentCookie = cookie;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    await assertSafePublicHttpsUrl(currentUrl);

    const reqHeaders = {
      'User-Agent': 'ZADA-Yearbook-PDF-Streamer/1.0',
      'Accept-Encoding': 'identity',
      ...headers,
    };
    if (currentCookie) {
      reqHeaders.Cookie = currentCookie;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);

    let res;
    try {
      res = await fetch(currentUrl, {
        method,
        headers: reqHeaders,
        redirect: 'manual',
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    if (setCookies.length) {
      currentCookie = mergeSetCookies(currentCookie, setCookies);
    }

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) {
        throw Object.assign(new Error('Redirect tanpa alamat tujuan dari server PDF.'), { statusCode: 502 });
      }
      // Cancel body before following redirect
      try {
        await res.body?.cancel();
      } catch {}
      currentUrl = new URL(loc, currentUrl).toString();
      continue;
    }

    return { res, finalUrl: currentUrl, cookie: currentCookie };
  }

  throw Object.assign(new Error('Terlalu banyak pengalihan URL dari sumber PDF.'), { statusCode: 502 });
}

function parseDriveConfirmHtml(html, fileId, baseUrl) {
  const lower = html.toLowerCase();
  if (
    lower.includes('servicelogin') ||
    lower.includes('accounts.google.com') ||
    lower.includes('you need access') ||
    lower.includes('request access')
  ) {
    throw Object.assign(
      new Error("File Google Drive masih privat. Ubah akses berbagi menjadi 'Siapa saja yang memiliki link' (Pelihat)."),
      { statusCode: 403 }
    );
  }
  if (
    lower.includes('too many users have viewed or downloaded') ||
    lower.includes('quota exceeded')
  ) {
    throw Object.assign(
      new Error('Kuota unduhan harian Google Drive sedang penuh. Disarankan menggunakan CDN (Cloudflare R2 / BunnyCDN) untuk peluncuran sekolah.'),
      { statusCode: 429 }
    );
  }

  // Try extracting the download form action and hidden inputs (Drive >100MB virus-scan bypass page)
  const formMatch = html.match(/<form[^>]*id=["']download-form["'][^>]*action=["']([^"']+)["'][^>]*>([\s\S]*?)<\/form>/i)
    || html.match(/<form[^>]*action=["']([^"']*download[^"']*)["'][^>]*>([\s\S]*?)<\/form>/i);

  if (formMatch) {
    const actionUrl = new URL(formMatch[1].replace(/&amp;/g, '&'), baseUrl);
    const formBody = formMatch[2];
    const inputRegex = /<input[^>]*name=["']([^"']+)["'][^>]*value=["']([^"']*)["'][^>]*>/gi;
    let match;
    while ((match = inputRegex.exec(formBody)) !== null) {
      actionUrl.searchParams.set(match[1], match[2]);
    }
    if (!actionUrl.searchParams.get('id')) {
      actionUrl.searchParams.set('id', fileId);
    }
    return actionUrl.toString();
  }

  // Fallback regex for confirm token & uuid
  const confirmMatch = html.match(/name=["']confirm["'][^>]*value=["']([^"']+)["']/i)
    || html.match(/[?&]confirm=([a-zA-Z0-9_-]+)/i);
  const uuidMatch = html.match(/name=["']uuid["'][^>]*value=["']([^"']+)["']/i)
    || html.match(/[?&]uuid=([a-zA-Z0-9_-]+)/i);

  const confirmedUrl = new URL('https://drive.usercontent.google.com/download');
  confirmedUrl.searchParams.set('id', fileId);
  confirmedUrl.searchParams.set('export', 'download');
  confirmedUrl.searchParams.set('confirm', confirmMatch ? confirmMatch[1] : 't');
  if (uuidMatch) confirmedUrl.searchParams.set('uuid', uuidMatch[1]);
  return confirmedUrl.toString();
}

async function fetchPdfUpstream(rawUrl, { method = 'GET', rangeHeader = '' } = {}) {
  await assertSafePublicHttpsUrl(rawUrl);
  const driveId = extractGoogleDriveFileId(rawUrl);
  const reqHeaders = {};
  if (rangeHeader) {
    reqHeaders.Range = rangeHeader;
  }

  if (!driveId) {
    return safeFetchFollowRedirects(rawUrl, { method, headers: reqHeaders });
  }

  // Check cached confirmed Drive URL first
  const cached = driveResolvedCache.get(driveId);
  if (cached && cached.expiresAt > Date.now()) {
    const attempt = await safeFetchFollowRedirects(cached.url, {
      method,
      headers: reqHeaders,
      cookie: cached.cookie,
    });
    const ct = (attempt.res.headers.get('content-type') || '').toLowerCase();
    if (!ct.includes('text/html') && attempt.res.status < 400) {
      return attempt;
    }
    try {
      await attempt.res.body?.cancel();
    } catch {}
    driveResolvedCache.delete(driveId);
  }

  const candidateUrls = [
    `https://drive.usercontent.google.com/download?id=${encodeURIComponent(driveId)}&export=download&confirm=t`,
    `https://drive.google.com/uc?export=download&confirm=t&id=${encodeURIComponent(driveId)}`,
  ];

  for (const candidate of candidateUrls) {
    const first = await safeFetchFollowRedirects(candidate, {
      method: method === 'HEAD' ? 'GET' : method,
      headers: reqHeaders,
    });

    const ct = (first.res.headers.get('content-type') || '').toLowerCase();
    if (!ct.includes('text/html')) {
      if (first.res.status === 200 || first.res.status === 206) {
        driveResolvedCache.set(driveId, {
          url: first.finalUrl,
          cookie: first.cookie,
          expiresAt: Date.now() + DRIVE_CACHE_TTL_MS,
        });
      }
      return first;
    }

    // Read small confirmation HTML page
    const html = await first.res.text();
    const confirmedUrl = parseDriveConfirmHtml(html, driveId, first.finalUrl);
    const second = await safeFetchFollowRedirects(confirmedUrl, {
      method,
      headers: reqHeaders,
      cookie: first.cookie,
    });

    const secondCt = (second.res.headers.get('content-type') || '').toLowerCase();
    if (!secondCt.includes('text/html') && (second.res.status === 200 || second.res.status === 206)) {
      driveResolvedCache.set(driveId, {
        url: second.finalUrl,
        cookie: second.cookie,
        expiresAt: Date.now() + DRIVE_CACHE_TTL_MS,
      });
      return second;
    }

    if (secondCt.includes('text/html')) {
      const secondHtml = await second.res.text();
      parseDriveConfirmHtml(secondHtml, driveId, second.finalUrl); // throws 403 or 429 if applicable
    } else {
      try {
        await second.res.body?.cancel();
      } catch {}
    }
  }

  throw Object.assign(
    new Error('Gagal membaca PDF dari Google Drive. Pastikan link bersifat publik dan file berformat PDF.'),
    { statusCode: 502 }
  );
}

/* ==========================================================================
   Firebase ID Token Verification (for /api/pdf-verify)
   ========================================================================== */

async function getFirebasePublicCerts() {
  if (cachedCerts.certs && cachedCerts.expiresAt > Date.now()) {
    return cachedCerts.certs;
  }
  const res = await fetch(FIREBASE_CERTS_URL);
  if (!res.ok) {
    throw new Error('Gagal mengambil sertifikat publik autentikasi Firebase.');
  }
  const certs = await res.json();
  const cc = res.headers.get('cache-control') || '';
  const maxAgeMatch = cc.match(/max-age=(\d+)/);
  const ttlSec = maxAgeMatch ? Number(maxAgeMatch[1]) : 3600;
  cachedCerts = { certs, expiresAt: Date.now() + ttlSec * 1000 };
  return certs;
}

async function verifyFirebaseBearerToken(req) {
  const authHeader = req.headers.authorization || '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    throw Object.assign(new Error('Sesi admin diperlukan.'), { statusCode: 401 });
  }
  const token = match[1].trim();
  const segments = token.split('.');
  if (segments.length !== 3) {
    throw Object.assign(new Error('Token autentikasi tidak valid.'), { statusCode: 401 });
  }

  const [headerB64, payloadB64, sigB64] = segments;
  let header, payload;
  try {
    header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8'));
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    throw Object.assign(new Error('Format token autentikasi rusak.'), { statusCode: 401 });
  }

  if (header.alg !== 'RS256' || !header.kid) {
    throw Object.assign(new Error('Algoritma token tidak didukung.'), { statusCode: 401 });
  }

  const certs = await getFirebasePublicCerts();
  const pem = certs[header.kid];
  if (!pem) {
    throw Object.assign(new Error('Sertifikat penandatangan token tidak ditemukan.'), { statusCode: 401 });
  }

  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(`${headerB64}.${payloadB64}`);
  verifier.end();
  const signature = Buffer.from(sigB64, 'base64url');
  if (!verifier.verify(pem, signature)) {
    throw Object.assign(new Error('Tanda tangan token autentikasi tidak sah.'), { statusCode: 401 });
  }

  const now = Math.floor(Date.now() / 1000);
  if (payload.aud !== FIREBASE_PROJECT_ID) {
    throw Object.assign(new Error('Audience token tidak sesuai.'), { statusCode: 401 });
  }
  if (payload.iss !== `https://securetoken.google.com/${FIREBASE_PROJECT_ID}`) {
    throw Object.assign(new Error('Issuer token tidak sesuai.'), { statusCode: 401 });
  }
  if (!payload.sub || typeof payload.sub !== 'string') {
    throw Object.assign(new Error('Subject token tidak valid.'), { statusCode: 401 });
  }
  if (typeof payload.exp !== 'number' || payload.exp <= now) {
    throw Object.assign(new Error('Sesi login admin telah kedaluwarsa.'), { statusCode: 401 });
  }

  return payload;
}

/* ==========================================================================
   PDF Streaming & Admin Verification API Routes
   ========================================================================== */

app.all('/api/pdf-proxy', async (req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return res.status(405).json({ error: 'Metode tidak diizinkan.' });
  }

  const targetUrl = typeof req.query.url === 'string' ? req.query.url.trim() : '';
  if (!targetUrl) {
    return res.status(400).json({ error: 'Parameter url wajib disertakan.' });
  }

  const isDownload = req.query.download === '1';
  const rawName = typeof req.query.name === 'string' ? req.query.name : 'ZADA-Yearbook';
  const safeName = rawName.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'ZADA-Yearbook';
  const rangeHeader = !isDownload && typeof req.headers.range === 'string' ? req.headers.range : '';

  try {
    const { res: upstream } = await fetchPdfUpstream(targetUrl, {
      method: req.method,
      rangeHeader,
    });

    if (!upstream.ok && upstream.status !== 206) {
      try {
        await upstream.body?.cancel();
      } catch {}
      const msg =
        upstream.status === 403 || upstream.status === 401
          ? 'File PDF tidak dapat diakses (privat/terbatas). Pastikan tautan disetel publik.'
          : upstream.status === 404
            ? 'File PDF tidak ditemukan pada tautan tersebut.'
            : `Sumber PDF merespons dengan status ${upstream.status}.`;
      return res.status(upstream.status >= 400 && upstream.status < 500 ? upstream.status : 502).json({ error: msg });
    }

    const upstreamCt = (upstream.headers.get('content-type') || '').toLowerCase();
    if (upstreamCt.includes('text/html')) {
      try {
        await upstream.body?.cancel();
      } catch {}
      return res.status(400).json({ error: 'Tautan mengembalikan halaman web HTML, bukan file PDF langsung.' });
    }

    res.status(upstream.status);
    res.set('Content-Type', 'application/pdf');
    res.set('Accept-Ranges', upstream.headers.get('accept-ranges') || 'bytes');
    res.set('X-Content-Type-Options', 'nosniff');

    const contentRange = upstream.headers.get('content-range');
    if (contentRange) res.set('Content-Range', contentRange);

    const contentLength = upstream.headers.get('content-length');
    if (contentLength) res.set('Content-Length', contentLength);

    if (isDownload) {
      res.set('Content-Disposition', `attachment; filename="${safeName}.pdf"`);
      res.set('Cache-Control', 'no-store');
    } else {
      res.set('Cache-Control', 'public, max-age=300');
    }

    if (req.method === 'HEAD' || !upstream.body) {
      try {
        await upstream.body?.cancel();
      } catch {}
      return res.end();
    }

    const nodeStream = Readable.fromWeb(upstream.body);
    const cleanup = () => {
      if (!nodeStream.destroyed) nodeStream.destroy();
    };
    req.on('close', cleanup);
    nodeStream.on('error', (err) => {
      console.warn('[pdf-proxy] stream error:', err.message);
      if (!res.headersSent) {
        res.status(502).json({ error: 'Koneksi streaming PDF terputus.' });
      } else if (!res.writableEnded) {
        res.end();
      }
    });
    nodeStream.pipe(res);
  } catch (err) {
    const code = err.statusCode || (err.name === 'AbortError' ? 504 : 502);
    if (!res.headersSent) {
      res.status(code).json({ error: err.message || 'Gagal mengalirkan file PDF.' });
    }
  }
});

app.post('/api/pdf-verify', async (req, res) => {
  try {
    await verifyFirebaseBearerToken(req);
  } catch (err) {
    return res.status(err.statusCode || 401).json({ ok: false, error: err.message });
  }

  const targetUrl = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
  if (!targetUrl) {
    return res.status(400).json({ ok: false, error: 'Masukkan tautan URL terlebih dahulu.' });
  }

  if (isAnyFlipUrl(targetUrl)) {
    return res.status(200).json({
      ok: true,
      sourceType: 'anyflip',
      hostType: 'anyflip',
      supportsRange: false,
      sizeBytes: null,
      message: 'Tautan AnyFlip terdeteksi (akan ditampilkan dengan mode kompatibilitas iframe).',
    });
  }

  try {
    const { res: upstream } = await fetchPdfUpstream(targetUrl, {
      method: 'GET',
      rangeHeader: 'bytes=0-1023',
    });

    if (!upstream.ok && upstream.status !== 206) {
      try {
        await upstream.body?.cancel();
      } catch {}
      return res.status(400).json({
        ok: false,
        error: `Tautan merespons status ${upstream.status}. Pastikan file dapat diakses secara publik.`,
      });
    }

    const ct = (upstream.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('text/html')) {
      try {
        await upstream.body?.cancel();
      } catch {}
      return res.status(400).json({
        ok: false,
        error: 'Tautan mengarah ke halaman HTML, bukan file PDF langsung.',
      });
    }

    // Read only first chunk to validate %PDF- magic bytes without downloading 150MB
    const reader = upstream.body?.getReader();
    let sample = Buffer.alloc(0);
    if (reader) {
      while (sample.length < 1024) {
        const { done, value } = await reader.read();
        if (done || !value) break;
        sample = Buffer.concat([sample, Buffer.from(value)]);
      }
      try {
        await reader.cancel();
      } catch {}
    }

    const headerText = sample.subarray(0, 1024).toString('latin1');
    if (!headerText.includes('%PDF-')) {
      return res.status(400).json({
        ok: false,
        error: 'Berkas pada tautan ini tidak terdeteksi sebagai dokumen PDF yang valid.',
      });
    }

    const contentRange = upstream.headers.get('content-range') || '';
    const rangeTotalMatch = contentRange.match(/\/(\d+)$/);
    const totalBytes = rangeTotalMatch
      ? Number(rangeTotalMatch[1])
      : (upstream.headers.get('content-length') ? Number(upstream.headers.get('content-length')) : null);

    const supportsRange =
      upstream.status === 206 ||
      (upstream.headers.get('accept-ranges') || '').toLowerCase().includes('bytes');

    const isDrive = Boolean(extractGoogleDriveFileId(targetUrl));

    return res.status(200).json({
      ok: true,
      sourceType: 'pdf',
      hostType: isDrive ? 'gdrive' : 'cdn',
      supportsRange,
      sizeBytes: Number.isFinite(totalBytes) && totalBytes > 0 ? totalBytes : null,
      message: isDrive
        ? 'PDF Google Drive valid dan siap dialirkan ke Flipbook ZADA.'
        : 'PDF CDN valid dan siap dialirkan ke Flipbook ZADA.',
    });
  } catch (err) {
    const code = err.statusCode || 502;
    return res.status(code).json({ ok: false, error: err.message || 'Gagal memverifikasi tautan PDF.' });
  }
});

/* ==========================================================================
   Vendor Assets & Static Site Serving
   ========================================================================== */

app.use('/vendor/pdfjs', express.static(path.join(__dirname, 'node_modules/pdfjs-dist'), { maxAge: '7d' }));
app.use('/vendor/pageflip', express.static(path.join(__dirname, 'node_modules/page-flip'), { maxAge: '7d' }));

// Disable caching for development environment HTML/JS/CSS
app.use((req, res, next) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.set('Pragma', 'no-cache');
  res.set('Expires', '0');
  next();
});

// Serve static assets with automatic .html extension resolution
app.use(express.static(__dirname, {
  extensions: ['html', 'htm'],
  maxAge: 0,
  etag: false,
  lastModified: false
}));

// Explicit HTML page routes
const pages = [
  'index',
  'studio',
  'photobooth',
  'yearbook',
  'school',
  'progress',
  'admin-login',
  'admin-dashboard',
  'admin-invoice',
  'owner-login',
  'owner'
];

pages.forEach((page) => {
  app.get(`/${page}`, (req, res) => {
    res.sendFile(path.join(__dirname, `${page}.html`));
  });
});

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

// Fallback for client-side navigation
app.use((req, res, next) => {
  if (req.method === 'GET' && req.accepts('html')) {
    res.sendFile(path.join(__dirname, 'index.html'));
  } else {
    next();
  }
});

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server listening on http://0.0.0.0:${PORT}`);
  console.log(`➜  Local:   http://localhost:${PORT}/`);
});

process.on('SIGTERM', () => {
  server.close(() => {
    process.exit(0);
  });
});
