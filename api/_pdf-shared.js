import dns from 'dns/promises';
import net from 'net';
import crypto from 'crypto';
import { Readable } from 'stream';

const FIREBASE_PROJECT_ID = 'zada-yearbook';
const FIREBASE_CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';

// Short-lived caches (in-memory per warm instance)
let cachedCerts = { certs: null, expiresAt: 0 };
const driveResolvedCache = new Map(); // fileId -> { url, cookie, expiresAt }
const driveResolveInflight = new Map(); // fileId -> Promise<{ url, cookie } | null>
const DRIVE_CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_REDIRECTS = 6;
const UPSTREAM_TIMEOUT_MS = 20000;
const VERCEL_SAFE_STREAM_LIMIT = 4 * 1024 * 1024; // Leave headroom under Vercel's 4.5MB serverless limit

function sendJson(res, statusCode, payload) {
  if (res.headersSent) return;
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(JSON.stringify(payload));
}

function getQueryParam(req, key) {
  if (req.query && typeof req.query[key] === 'string') {
    return req.query[key];
  }
  if (req.query && Array.isArray(req.query[key]) && typeof req.query[key][0] === 'string') {
    return req.query[key][0];
  }
  try {
    const u = new URL(req.url || '/', 'http://localhost');
    return u.searchParams.get(key) || '';
  } catch {
    return '';
  }
}

async function readJsonBody(req, maxBytes = 64 * 1024) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
    return req.body;
  }
  if (typeof req.body === 'string') {
    return req.body.trim() ? JSON.parse(req.body) : {};
  }
  if (Buffer.isBuffer(req.body)) {
    const str = req.body.toString('utf8').trim();
    return str ? JSON.parse(str) : {};
  }

  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(Object.assign(new Error('Payload permintaan terlalu besar.'), { statusCode: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error('Format JSON permintaan tidak valid.'), { statusCode: 400 }));
      }
    });
    req.on('error', (err) => reject(err));
  });
}

/* ==========================================================================
   SSRF Protection & URL Normalization Helpers
   ========================================================================== */

export function isPrivateOrReservedIp(ip) {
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

export async function assertSafePublicHttpsUrl(rawUrl) {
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

export function extractGoogleDriveFileId(rawUrl) {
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

export function isAnyFlipUrl(rawUrl) {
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

export async function fetchPdfUpstream(rawUrl, { method = 'GET', rangeHeader = '' } = {}) {
  await assertSafePublicHttpsUrl(rawUrl);
  const driveId = extractGoogleDriveFileId(rawUrl);
  const reqHeaders = {};
  if (rangeHeader) {
    reqHeaders.Range = rangeHeader;
  }

  if (!driveId) {
    return safeFetchFollowRedirects(rawUrl, { method, headers: reqHeaders });
  }

  const tryCachedDrive = async () => {
    const cached = driveResolvedCache.get(driveId);
    if (!cached || cached.expiresAt <= Date.now()) return null;
    try {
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
    } catch {}
    driveResolvedCache.delete(driveId);
    return null;
  };

  const hit = await tryCachedDrive();
  if (hit) return hit;

  const pendingResolve = driveResolveInflight.get(driveId);
  if (pendingResolve) {
    try {
      await pendingResolve;
    } catch {}
    const postHit = await tryCachedDrive();
    if (postHit) return postHit;
  }

  let releaseInflight;
  const inflightPromise = new Promise((resolve) => {
    releaseInflight = resolve;
  });
  driveResolveInflight.set(driveId, inflightPromise);

  try {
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
        parseDriveConfirmHtml(secondHtml, driveId, second.finalUrl);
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
  } finally {
    if (driveResolveInflight.get(driveId) === inflightPromise) {
      driveResolveInflight.delete(driveId);
    }
    releaseInflight();
  }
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

export async function verifyFirebaseBearerToken(req) {
  const authHeader = req.headers?.authorization || '';
  const match = String(authHeader).match(/^Bearer\s+(.+)$/i);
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
   Universal Handlers (Compatible with Express & Vercel Serverless Functions)
   ========================================================================== */

export async function handlePdfProxy(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return sendJson(res, 405, { error: 'Metode tidak diizinkan.' });
  }

  const targetUrl = getQueryParam(req, 'url').trim();
  if (!targetUrl) {
    return sendJson(res, 400, { error: 'Parameter url wajib disertakan.' });
  }

  const isDownload = getQueryParam(req, 'download') === '1';
  const rawName = getQueryParam(req, 'name') || 'ZADA-Yearbook';
  const safeName =
    rawName.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'ZADA-Yearbook';
  const rangeHeader = !isDownload && typeof req.headers?.range === 'string' ? req.headers.range : '';

  try {
    const { res: upstream, finalUrl } = await fetchPdfUpstream(targetUrl, {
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
      return sendJson(res, upstream.status >= 400 && upstream.status < 500 ? upstream.status : 502, {
        error: msg,
      });
    }

    const upstreamCt = (upstream.headers.get('content-type') || '').toLowerCase();
    if (upstreamCt.includes('text/html')) {
      try {
        await upstream.body?.cancel();
      } catch {}
      return sendJson(res, 400, {
        error: 'Tautan mengembalikan halaman web HTML, bukan file PDF langsung.',
      });
    }

    const contentLength = upstream.headers.get('content-length');
    const numericLength = contentLength ? Number(contentLength) : 0;

    // On Vercel serverless, streaming >4.5MB hits FUNCTION_PAYLOAD_TOO_LARGE.
    // Redirect full-file downloads (>4MB or unknown size) to the direct resolved download URL.
    if (
      isDownload &&
      process.env.VERCEL &&
      (!numericLength || numericLength > VERCEL_SAFE_STREAM_LIMIT)
    ) {
      try {
        await upstream.body?.cancel();
      } catch {}
      const driveId = extractGoogleDriveFileId(targetUrl);
      const directDownloadUrl = driveId
        ? `https://drive.usercontent.google.com/download?id=${encodeURIComponent(driveId)}&export=download&confirm=t`
        : finalUrl;
      res.statusCode = 302;
      res.setHeader('Location', directDownloadUrl);
      res.setHeader('Cache-Control', 'no-store');
      return res.end();
    }

    res.statusCode = upstream.status;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Accept-Ranges', upstream.headers.get('accept-ranges') || 'bytes');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    const contentRange = upstream.headers.get('content-range');
    if (contentRange) res.setHeader('Content-Range', contentRange);
    if (contentLength) res.setHeader('Content-Length', contentLength);

    if (isDownload) {
      res.setHeader('Content-Disposition', `attachment; filename="${safeName}.pdf"`);
      res.setHeader('Cache-Control', 'no-store');
    } else {
      res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
      res.setHeader('Vary', 'Range');
    }

    if (req.method === 'HEAD' || !upstream.body) {
      try {
        await upstream.body?.cancel();
      } catch {}
      return res.end();
    }

    const nodeStream = Readable.fromWeb(upstream.body);
    const cleanup = () => {
      if (!res.writableEnded && !nodeStream.destroyed) {
        nodeStream.destroy();
      }
    };
    res.on('close', cleanup);
    res.on('error', cleanup);
    nodeStream.on('error', (err) => {
      console.warn('[pdf-proxy] stream error:', err.message);
      if (!res.headersSent) {
        sendJson(res, 502, { error: 'Koneksi streaming PDF terputus.' });
      } else if (!res.writableEnded) {
        res.end();
      }
    });
    nodeStream.pipe(res);
  } catch (err) {
    const code = err.statusCode || (err.name === 'AbortError' ? 504 : 502);
    if (!res.headersSent) {
      sendJson(res, code, { error: err.message || 'Gagal mengalirkan file PDF.' });
    }
  }
}

export async function handlePdfVerify(req, res) {
  if (req.method !== 'POST') {
    return sendJson(res, 405, { ok: false, error: 'Metode harus POST.' });
  }

  try {
    await verifyFirebaseBearerToken(req);
  } catch (err) {
    return sendJson(res, err.statusCode || 401, { ok: false, error: err.message });
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    return sendJson(res, err.statusCode || 400, { ok: false, error: err.message });
  }

  const targetUrl = typeof body?.url === 'string' ? body.url.trim() : '';
  if (!targetUrl) {
    return sendJson(res, 400, { ok: false, error: 'Masukkan tautan URL terlebih dahulu.' });
  }

  if (isAnyFlipUrl(targetUrl)) {
    return sendJson(res, 200, {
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
      return sendJson(res, 400, {
        ok: false,
        error: `Tautan merespons status ${upstream.status}. Pastikan file dapat diakses secara publik.`,
      });
    }

    const ct = (upstream.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('text/html')) {
      try {
        await upstream.body?.cancel();
      } catch {}
      return sendJson(res, 400, {
        ok: false,
        error: 'Tautan mengarah ke halaman HTML, bukan file PDF langsung.',
      });
    }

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
      return sendJson(res, 400, {
        ok: false,
        error: 'Berkas pada tautan ini tidak terdeteksi sebagai dokumen PDF yang valid.',
      });
    }

    const contentRange = upstream.headers.get('content-range') || '';
    const rangeTotalMatch = contentRange.match(/\/(\d+)$/);
    const totalBytes = rangeTotalMatch
      ? Number(rangeTotalMatch[1])
      : upstream.headers.get('content-length')
        ? Number(upstream.headers.get('content-length'))
        : null;

    const supportsRange =
      upstream.status === 206 ||
      (upstream.headers.get('accept-ranges') || '').toLowerCase().includes('bytes');

    const isDrive = Boolean(extractGoogleDriveFileId(targetUrl));

    return sendJson(res, 200, {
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
    return sendJson(res, code, {
      ok: false,
      error: err.message || 'Gagal memverifikasi tautan PDF.',
    });
  }
}
