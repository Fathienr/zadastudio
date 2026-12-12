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
const driveResolveInflight = new Map(); // fileId -> Promise
const driveFolderCache = new Map(); // folderId -> { data, expiresAt }
const driveFolderInflight = new Map(); // folderId -> Promise
const DRIVE_CACHE_TTL_MS = 10 * 60 * 1000;
const DRIVE_FOLDER_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_REDIRECTS = 6;
const UPSTREAM_TIMEOUT_MS = 20000;
const VERCEL_SAFE_STREAM_LIMIT = 4 * 1024 * 1024; // Leave headroom under Vercel's 4.5MB serverless limit
const IMAGE_FILE_EXT_RE = /\.(jpe?g|png|webp)$/i;
const naturalPageCollator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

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

export function extractGoogleDriveFolderId(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    if (host !== 'drive.google.com' && host !== 'docs.google.com') {
      return null;
    }

    const folderMatch = u.pathname.match(/\/folders\/([a-zA-Z0-9_-]{10,})/);
    if (folderMatch) return folderMatch[1];

    if (/^\/(embeddedfolderview|folderview)\/?$/i.test(u.pathname)) {
      const idParam = u.searchParams.get('id');
      if (idParam && /^[a-zA-Z0-9_-]{10,}$/.test(idParam)) return idParam;
    }

    return null;
  } catch {
    return null;
  }
}

export function extractGoogleDriveFileId(rawUrl) {
  try {
    if (extractGoogleDriveFolderId(rawUrl)) return null;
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

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, code) => {
      const n = Number(code);
      return Number.isFinite(n) && n > 0 ? String.fromCharCode(n) : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const n = parseInt(hex, 16);
      return Number.isFinite(n) && n > 0 ? String.fromCharCode(n) : '';
    });
}

function parseDriveEmbeddedFolderHtml(html) {
  const lower = html.toLowerCase();
  if (
    lower.includes('servicelogin') ||
    lower.includes('accounts.google.com') ||
    lower.includes('you need access') ||
    lower.includes('request access')
  ) {
    throw Object.assign(
      new Error("Folder Google Drive masih privat. Ubah akses berbagi folder menjadi 'Siapa saja yang memiliki link' (Pelihat)."),
      { statusCode: 403 }
    );
  }

  const results = [];
  const seen = new Set();
  const entryRe = /id=["']entry-([a-zA-Z0-9_-]{10,})["']/g;
  const matches = [];
  let m;
  while ((m = entryRe.exec(html)) !== null) {
    matches.push({ id: m[1], index: m.index });
  }

  for (let i = 0; i < matches.length; i++) {
    const start = matches[i].index;
    const end = i + 1 < matches.length ? matches[i + 1].index : Math.min(html.length, start + 2200);
    const slice = html.slice(start, end);

    // Skip subfolders inside the directory
    if (/\/folders\/|drive_folder/i.test(slice)) continue;

    const titleMatch = slice.match(/<div[^>]*class=["'][^"']*flip-entry-title[^"']*["'][^>]*>([\s\S]*?)<\/div>/i);
    if (!titleMatch) continue;

    const rawName = titleMatch[1].replace(/<[^>]*>/g, '');
    const name = decodeHtmlEntities(rawName).trim();
    if (!name || !IMAGE_FILE_EXT_RE.test(name)) continue;

    const fileId = matches[i].id;
    if (!seen.has(fileId)) {
      seen.add(fileId);
      results.push({ id: fileId, name });
    }
  }

  return results;
}

function parseDriveMainFolderHtmlFallback(html) {
  const results = [];
  const seen = new Set();
  // Matches encoded entries inside SSR Drive payload: ["FILE_ID", ... "001.jpg"
  const unescaped = html
    .replace(/\\x22/g, '"')
    .replace(/\\u0022/gi, '"')
    .replace(/\\x27/g, "'")
    .replace(/\\u0026/gi, '&')
    .replace(/\\"/g, '"');
  const pairRe = /"([a-zA-Z0-9_-]{20,60})"[^"\n]{0,180}"([^"\n<>\\]{1,160}\.(?:jpe?g|png|webp))"/gi;
  let m;
  while ((m = pairRe.exec(unescaped)) !== null) {
    const id = m[1];
    const name = m[2].trim();
    if (!seen.has(id) && IMAGE_FILE_EXT_RE.test(name)) {
      seen.add(id);
      results.push({ id, name });
    }
  }
  return results;
}

async function listViaGoogleDriveApi(folderId, apiKey) {
  const files = [];
  let pageToken = '';

  for (let page = 0; page < 10; page++) {
    const params = new URLSearchParams({
      q: `'${folderId}' in parents and trashed = false`,
      fields: 'nextPageToken,files(id,name,mimeType,imageMediaMetadata(width,height))',
      pageSize: '1000',
      includeItemsFromAllDrives: 'true',
      supportsAllDrives: 'true',
      key: apiKey,
    });
    if (pageToken) params.set('pageToken', pageToken);

    const apiUrl = `https://www.googleapis.com/drive/v3/files?${params.toString()}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
    let res;
    try {
      res = await fetch(apiUrl, { signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }

    if (!res.ok) {
      throw Object.assign(new Error(`Drive API status ${res.status}`), { statusCode: res.status });
    }
    const json = await res.json();
    const batch = Array.isArray(json.files) ? json.files : [];
    for (const item of batch) {
      if (!item || !item.id || !item.name) continue;
      if (item.mimeType === 'application/vnd.google-apps.folder') continue;
      const isImg = (item.mimeType && item.mimeType.startsWith('image/')) || IMAGE_FILE_EXT_RE.test(item.name);
      if (!isImg) continue;
      const meta = item.imageMediaMetadata || {};
      files.push({
        id: item.id,
        name: item.name,
        width: Number(meta.width) || 0,
        height: Number(meta.height) || 0,
      });
    }

    if (!json.nextPageToken) break;
    pageToken = json.nextPageToken;
  }

  return files;
}

export async function listGoogleDriveFolderImages(folderId) {
  if (!folderId || !/^[a-zA-Z0-9_-]{10,120}$/.test(folderId)) {
    throw Object.assign(new Error('ID folder Google Drive tidak valid.'), { statusCode: 400 });
  }

  const cached = driveFolderCache.get(folderId);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }

  const inflight = driveFolderInflight.get(folderId);
  if (inflight) {
    return inflight;
  }

  const task = (async () => {
    let rawFiles = [];
    let sourceMode = 'public_html';
    const apiKey = (process.env.GOOGLE_DRIVE_API_KEY || '').trim();

    if (apiKey) {
      try {
        rawFiles = await listViaGoogleDriveApi(folderId, apiKey);
        if (rawFiles.length > 0) {
          sourceMode = 'api';
        }
      } catch (apiErr) {
        console.warn('[drive-folder] API listing fallback to public HTML:', apiErr?.message || apiErr);
      }
    }

    if (rawFiles.length === 0) {
      const embedUrl = `https://drive.google.com/embeddedfolderview?id=${encodeURIComponent(folderId)}#list`;
      const { res } = await safeFetchFollowRedirects(embedUrl, { method: 'GET' });
      if (res.status === 404) {
        throw Object.assign(new Error('Folder Google Drive tidak ditemukan. Periksa kembali tautannya.'), { statusCode: 404 });
      }
      if (res.status === 401 || res.status === 403) {
        throw Object.assign(
          new Error("Folder Google Drive masih privat. Ubah akses berbagi folder menjadi 'Siapa saja yang memiliki link' (Pelihat)."),
          { statusCode: 403 }
        );
      }
      if (!res.ok) {
        throw Object.assign(new Error(`Gagal membuka folder Google Drive (status ${res.status}).`), { statusCode: 502 });
      }
      const html = await res.text();
      rawFiles = parseDriveEmbeddedFolderHtml(html);

      if (rawFiles.length === 0) {
        const mainUrl = `https://drive.google.com/drive/folders/${encodeURIComponent(folderId)}`;
        const mainResp = await safeFetchFollowRedirects(mainUrl, { method: 'GET' });
        if (mainResp.res.ok) {
          const mainHtml = await mainResp.res.text();
          if (mainHtml.toLowerCase().includes('servicelogin') || mainHtml.toLowerCase().includes('request access')) {
            throw Object.assign(
              new Error("Folder Google Drive masih privat. Ubah akses berbagi folder menjadi 'Siapa saja yang memiliki link' (Pelihat)."),
              { statusCode: 403 }
            );
          }
          rawFiles = parseDriveMainFolderHtmlFallback(mainHtml);
        } else {
          try {
            await mainResp.res.body?.cancel();
          } catch {}
        }
      }
    }

    if (!rawFiles.length) {
      throw Object.assign(
        new Error('Tidak ada file gambar (.jpg, .jpeg, .png, .webp) yang ditemukan di folder tersebut. Pastikan folder bersifat publik dan berisi gambar per halaman.'),
        { statusCode: 400 }
      );
    }

    const sorted = rawFiles
      .slice()
      .sort((a, b) => naturalPageCollator.compare(a.name, b.name))
      .map((item, idx) => ({
        page: idx + 1,
        id: item.id,
        name: item.name,
        ...(item.width ? { width: item.width } : {}),
        ...(item.height ? { height: item.height } : {}),
      }));

    const payload = {
      folderId,
      pageCount: sorted.length,
      sourceMode,
      firstFile: sorted[0]?.name || '',
      lastFile: sorted[sorted.length - 1]?.name || '',
      pages: sorted,
    };

    driveFolderCache.set(folderId, {
      data: payload,
      expiresAt: Date.now() + DRIVE_FOLDER_CACHE_TTL_MS,
    });
    return payload;
  })();

  driveFolderInflight.set(folderId, task);
  try {
    return await task;
  } finally {
    if (driveFolderInflight.get(folderId) === task) {
      driveFolderInflight.delete(folderId);
    }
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

  const folderId = extractGoogleDriveFolderId(targetUrl);
  if (folderId) {
    try {
      await assertSafePublicHttpsUrl(targetUrl);
      const listing = await listGoogleDriveFolderImages(folderId);
      return sendJson(res, 200, {
        ok: true,
        sourceType: 'gdrive-folder',
        hostType: 'gdrive-folder',
        supportsRange: true,
        pageCount: listing.pageCount,
        firstFile: listing.firstFile,
        lastFile: listing.lastFile,
        sourceMode: listing.sourceMode,
        sizeBytes: null,
        message: `Folder Google Drive valid: ${listing.pageCount} halaman gambar (${listing.firstFile} s.d. ${listing.lastFile}).`,
      });
    } catch (err) {
      return sendJson(res, err.statusCode || 400, {
        ok: false,
        error: err.message || 'Gagal membaca isi folder Google Drive.',
      });
    }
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

export async function handleDriveFolder(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return sendJson(res, 405, { ok: false, error: 'Metode tidak diizinkan.' });
  }

  // Optional fallback image proxy when direct Google CDN is blocked by browser
  const fileId = getQueryParam(req, 'fileId').trim();
  if (fileId) {
    if (!/^[a-zA-Z0-9_-]{10,120}$/.test(fileId)) {
      return sendJson(res, 400, { ok: false, error: 'ID file gambar tidak valid.' });
    }
    try {
      const targetFileUrl = `https://drive.google.com/file/d/${encodeURIComponent(fileId)}/view`;
      const { res: upstream } = await fetchPdfUpstream(targetFileUrl, { method: req.method });
      if (!upstream.ok) {
        try {
          await upstream.body?.cancel();
        } catch {}
        return sendJson(res, upstream.status >= 400 && upstream.status < 500 ? upstream.status : 502, {
          ok: false,
          error: 'Gambar halaman tidak dapat dimuat dari Google Drive.',
        });
      }

      const ct = (upstream.headers.get('content-type') || '').toLowerCase();
      if (!ct.startsWith('image/')) {
        try {
          await upstream.body?.cancel();
        } catch {}
        return sendJson(res, 400, { ok: false, error: 'Berkas yang diminta bukan gambar yang valid.' });
      }

      res.statusCode = 200;
      res.setHeader('Content-Type', ct.split(';')[0]);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
      const len = upstream.headers.get('content-length');
      if (len) res.setHeader('Content-Length', len);

      if (req.method === 'HEAD' || !upstream.body) {
        try {
          await upstream.body?.cancel();
        } catch {}
        return res.end();
      }

      const nodeStream = Readable.fromWeb(upstream.body);
      const cleanup = () => {
        if (!res.writableEnded && !nodeStream.destroyed) nodeStream.destroy();
      };
      res.on('close', cleanup);
      res.on('error', cleanup);
      nodeStream.on('error', () => {
        if (!res.writableEnded) res.end();
      });
      nodeStream.pipe(res);
      return;
    } catch (err) {
      return sendJson(res, err.statusCode || 502, { ok: false, error: err.message || 'Gagal memuat gambar.' });
    }
  }

  const rawUrl = getQueryParam(req, 'url').trim();
  if (!rawUrl) {
    return sendJson(res, 400, { ok: false, error: 'Parameter url folder wajib disertakan.' });
  }

  try {
    await assertSafePublicHttpsUrl(rawUrl);
    const folderId = extractGoogleDriveFolderId(rawUrl);
    if (!folderId) {
      return sendJson(res, 400, { ok: false, error: 'URL bukan tautan folder Google Drive yang valid.' });
    }
    const listing = await listGoogleDriveFolderImages(folderId);
    res.setHeader('Cache-Control', 'public, max-age=300, stale-while-revalidate=3600');
    return sendJson(res, 200, { ok: true, ...listing });
  } catch (err) {
    return sendJson(res, err.statusCode || 502, {
      ok: false,
      error: err.message || 'Gagal membaca daftar halaman dari folder Google Drive.',
    });
  }
}
