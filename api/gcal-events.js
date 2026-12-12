import crypto from 'node:crypto';

const FIREBASE_PROJECT_ID = 'zada-yearbook';
const FIREBASE_ISSUER = `https://securetoken.google.com/${FIREBASE_PROJECT_ID}`;
const FIREBASE_CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const CALENDAR_API_BASE = 'https://www.googleapis.com/calendar/v3';
const CALENDAR_READONLY_SCOPE = 'https://www.googleapis.com/auth/calendar.readonly';

let certsCache = { certs: null, expiresAt: 0 };
let serviceTokenCache = { accessToken: '', expiresAt: 0, cacheKey: '' };

function base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function base64UrlDecode(str) {
  const padded = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  return Buffer.from(padded + '='.repeat(padLen), 'base64');
}

async function getFirebasePublicCerts() {
  const now = Date.now();
  if (certsCache.certs && certsCache.expiresAt > now) {
    return certsCache.certs;
  }
  const res = await fetch(FIREBASE_CERTS_URL);
  if (!res.ok) {
    throw new Error('Gagal memuat sertifikat verifikasi Firebase.');
  }
  const cacheControl = res.headers.get('cache-control') || '';
  const maxAgeMatch = cacheControl.match(/max-age=(\d+)/i);
  const maxAgeSec = maxAgeMatch ? Number(maxAgeMatch[1]) : 300;
  const certs = await res.json();
  certsCache = {
    certs,
    expiresAt: now + Math.max(60, maxAgeSec - 30) * 1000,
  };
  return certs;
}

async function verifyOwnerFirebaseToken(idToken) {
  if (!idToken || typeof idToken !== 'string') {
    const err = new Error('Sesi login Owner tidak ditemukan.');
    err.status = 401;
    throw err;
  }
  const parts = idToken.split('.');
  if (parts.length !== 3) {
    const err = new Error('Token sesi tidak valid.');
    err.status = 401;
    throw err;
  }

  let header;
  let payload;
  try {
    header = JSON.parse(base64UrlDecode(parts[0]).toString('utf8'));
    payload = JSON.parse(base64UrlDecode(parts[1]).toString('utf8'));
  } catch {
    const err = new Error('Format token sesi tidak valid.');
    err.status = 401;
    throw err;
  }

  if (header?.alg !== 'RS256' || !header?.kid) {
    const err = new Error('Algoritma token sesi tidak didukung.');
    err.status = 401;
    throw err;
  }

  const certs = await getFirebasePublicCerts();
  const certPem = certs[header.kid];
  if (!certPem) {
    const err = new Error('Sertifikat penandatangan token tidak ditemukan.');
    err.status = 401;
    throw err;
  }

  const signedContent = `${parts[0]}.${parts[1]}`;
  const signature = base64UrlDecode(parts[2]);
  const validSig = crypto.verify('RSA-SHA256', Buffer.from(signedContent, 'utf8'), certPem, signature);
  if (!validSig) {
    const err = new Error('Tanda tangan token sesi tidak valid.');
    err.status = 401;
    throw err;
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (payload.aud !== FIREBASE_PROJECT_ID || payload.iss !== FIREBASE_ISSUER) {
    const err = new Error('Token tidak diterbitkan untuk project ZADA Studio.');
    err.status = 401;
    throw err;
  }
  if (!payload.sub || typeof payload.sub !== 'string') {
    const err = new Error('Identitas pengguna tidak valid.');
    err.status = 401;
    throw err;
  }
  if (!Number.isFinite(payload.exp) || payload.exp <= nowSec) {
    const err = new Error('Sesi login telah kedaluwarsa. Muat ulang halaman.');
    err.status = 401;
    throw err;
  }
  if (!Number.isFinite(payload.iat) || payload.iat > nowSec + 300) {
    const err = new Error('Waktu penerbitan token tidak valid.');
    err.status = 401;
    throw err;
  }

  // Enforce RBAC against Firestore roles/{uid} using the caller's verified ID token
  const roleUrl = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents/roles/${encodeURIComponent(payload.sub)}`;
  const roleRes = await fetch(roleUrl, {
    headers: { Authorization: `Bearer ${idToken}` },
  });
  if (!roleRes.ok) {
    const err = new Error('Akun Anda belum memiliki akses Owner/Admin.');
    err.status = 403;
    throw err;
  }
  const roleDoc = await roleRes.json();
  const roleVal = String(roleDoc?.fields?.role?.stringValue || '').trim().toLowerCase();
  if (roleVal !== 'owner' && roleVal !== 'admin') {
    const err = new Error('Hanya Owner atau Admin yang diizinkan mengakses jadwal studio.');
    err.status = 403;
    throw err;
  }

  return { uid: payload.sub, email: String(payload.email || ''), role: roleVal };
}

function parseServiceAccountFromEnv() {
  const raw = String(process.env.GOOGLE_CALENDAR_SERVICE_ACCOUNT || '').trim();
  if (!raw) return null;

  const candidates = [raw];
  if (!raw.startsWith('{')) {
    try {
      candidates.push(Buffer.from(raw, 'base64').toString('utf8'));
    } catch {
      // Ignore base64 decode failure
    }
  }

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && parsed.client_email && parsed.private_key) {
        return {
          clientEmail: String(parsed.client_email).trim(),
          privateKey: String(parsed.private_key).replace(/\\n/g, '\n'),
        };
      }
    } catch {
      // Try next candidate
    }
  }

  const err = new Error('Format GOOGLE_CALENDAR_SERVICE_ACCOUNT tidak valid.');
  err.status = 500;
  throw err;
}

function parseConfiguredCalendarEntries() {
  const raw = String(process.env.GOOGLE_CALENDAR_IDS || '').trim();
  if (!raw) return [];
  return raw
    .split(/[\n,;]+/)
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const eqIdx = entry.indexOf('=');
      if (eqIdx > 0) {
        return {
          summary: entry.slice(0, eqIdx).trim(),
          id: entry.slice(eqIdx + 1).trim(),
        };
      }
      return { summary: '', id: entry };
    })
    .filter((item) => item.id && item.id.length <= 256);
}

function getApiKeyFromEnv() {
  return String(
    process.env.GOOGLE_CALENDAR_API_KEY || process.env.GOOGLE_DRIVE_API_KEY || ''
  ).trim();
}

async function getServiceAccountAccessToken(sa) {
  const now = Date.now();
  if (
    serviceTokenCache.accessToken &&
    serviceTokenCache.cacheKey === sa.clientEmail &&
    serviceTokenCache.expiresAt > now + 60_000
  ) {
    return serviceTokenCache.accessToken;
  }

  const nowSec = Math.floor(now / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = base64UrlEncode(
    JSON.stringify({
      iss: sa.clientEmail,
      scope: CALENDAR_READONLY_SCOPE,
      aud: GOOGLE_TOKEN_URL,
      iat: nowSec,
      exp: nowSec + 3600,
    })
  );
  const unsignedJwt = `${header}.${claim}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(unsignedJwt);
  signer.end();
  const sig = base64UrlEncode(signer.sign(sa.privateKey));
  const assertion = `${unsignedJwt}.${sig}`;

  const tokenRes = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }).toString(),
  });

  if (!tokenRes.ok) {
    const body = await tokenRes.json().catch(() => ({}));
    throw new Error(
      body?.error_description || 'Gagal otentikasi akun layanan Google Calendar.'
    );
  }

  const tokenData = await tokenRes.json();
  const accessToken = String(tokenData?.access_token || '');
  if (!accessToken) {
    throw new Error('Token akses akun layanan Google Calendar kosong.');
  }

  const expiresInSec = Math.max(120, Number(tokenData?.expires_in) || 3600);
  serviceTokenCache = {
    accessToken,
    cacheKey: sa.clientEmail,
    expiresAt: now + expiresInSec * 1000,
  };
  return accessToken;
}

function getMonthDayRange(monthKey) {
  const pad2 = (n) => String(n).padStart(2, '0');
  const m = String(monthKey || '').match(/^(\d{4})-(0[1-9]|1[0-2])$/);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return {
    startDay: `${year}-${pad2(month)}-01`,
    endDay: `${year}-${pad2(month)}-${pad2(lastDay)}`,
  };
}

async function googleCalendarGet(url, authConfig) {
  const headers = {};
  const parsed = new URL(url);
  if (authConfig.mode === 'service-account') {
    headers.Authorization = `Bearer ${authConfig.accessToken}`;
  } else if (authConfig.mode === 'api-key') {
    parsed.searchParams.set('key', authConfig.apiKey);
  }

  const res = await fetch(parsed.toString(), { headers });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(
      body?.error?.message || `Permintaan Google Calendar gagal (${res.status}).`
    );
    err.status = res.status >= 400 && res.status < 500 ? res.status : 502;
    throw err;
  }
  return body;
}

async function resolveCalendarAuthConfig() {
  const sa = parseServiceAccountFromEnv();
  const configuredEntries = parseConfiguredCalendarEntries();
  if (sa) {
    const accessToken = await getServiceAccountAccessToken(sa);
    return {
      configured: true,
      mode: 'service-account',
      accessToken,
      configuredEntries,
    };
  }

  const apiKey = getApiKeyFromEnv();
  if (apiKey && configuredEntries.length > 0) {
    return {
      configured: true,
      mode: 'api-key',
      apiKey,
      configuredEntries,
    };
  }

  return { configured: false, mode: 'none', configuredEntries };
}

async function listServerCalendars(authConfig) {
  const byId = new Map();

  if (authConfig.mode === 'service-account') {
    const listUrl = `${CALENDAR_API_BASE}/users/me/calendarList?minAccessRole=reader&maxResults=100`;
    const payload = await googleCalendarGet(listUrl, authConfig).catch(() => ({ items: [] }));
    const items = Array.isArray(payload?.items) ? payload.items : [];
    items
      .filter((c) => c && c.id && !c.deleted)
      .forEach((c) => {
        byId.set(c.id, {
          id: c.id,
          summary: c.summaryOverride || c.summary || c.id,
          primary: Boolean(c.primary),
          accessRole: c.accessRole || 'reader',
          timeZone: c.timeZone || 'Asia/Jakarta',
        });
      });
  }

  for (let i = 0; i < authConfig.configuredEntries.length; i++) {
    const entry = authConfig.configuredEntries[i];
    if (byId.has(entry.id)) {
      if (entry.summary) {
        byId.get(entry.id).summary = entry.summary;
      }
      continue;
    }

    let summary = entry.summary || entry.id;
    let timeZone = 'Asia/Jakarta';
    try {
      const metaUrl = `${CALENDAR_API_BASE}/calendars/${encodeURIComponent(entry.id)}`;
      const meta = await googleCalendarGet(metaUrl, authConfig);
      if (!entry.summary && meta?.summary) summary = meta.summary;
      if (meta?.timeZone) timeZone = meta.timeZone;
    } catch {
      // Keep fallback label if metadata lookup fails; events endpoint will surface permissions clearly
    }

    byId.set(entry.id, {
      id: entry.id,
      summary,
      primary: i === 0 && byId.size === 0,
      accessRole: 'reader',
      timeZone,
    });
  }

  const result = Array.from(byId.values());
  result.sort((a, b) => {
    if (a.primary !== b.primary) return a.primary ? -1 : 1;
    return String(a.summary).localeCompare(String(b.summary), 'id');
  });
  return result;
}

async function fetchServerMonthEvents(authConfig, calendarId, calendarName, monthKey) {
  const range = getMonthDayRange(monthKey);
  if (!range) {
    const err = new Error('Format bulan harus YYYY-MM.');
    err.status = 400;
    throw err;
  }

  const { startDay, endDay } = range;
  const timeMin = `${startDay}T00:00:00+07:00`;
  const timeMax = `${endDay}T23:59:59+07:00`;

  const allItems = [];
  let pageToken = '';
  let safety = 0;

  do {
    const params = new URLSearchParams({
      singleEvents: 'true',
      orderBy: 'startTime',
      timeZone: 'Asia/Jakarta',
      maxResults: '250',
      timeMin,
      timeMax,
    });
    if (pageToken) params.set('pageToken', pageToken);

    const url = `${CALENDAR_API_BASE}/calendars/${encodeURIComponent(calendarId)}/events?${params.toString()}`;
    const payload = await googleCalendarGet(url, authConfig);
    if (Array.isArray(payload?.items)) {
      allItems.push(...payload.items);
    }
    pageToken = typeof payload?.nextPageToken === 'string' ? payload.nextPageToken : '';
    safety += 1;
  } while (pageToken && safety < 10);

  return allItems
    .filter((ev) => ev && ev.status !== 'cancelled' && ev.start)
    .map((ev) => {
      const isAllDay = Boolean(ev.start.date && !ev.start.dateTime);
      const rawStart = isAllDay ? ev.start.date : ev.start.dateTime;
      const rawEnd = isAllDay
        ? ev.end && ev.end.date
          ? ev.end.date
          : null
        : ev.end && ev.end.dateTime
          ? ev.end.dateTime
          : null;

      let durationMinutes = 120;
      if (!isAllDay && rawStart && rawEnd) {
        const sMs = Date.parse(rawStart);
        const eMs = Date.parse(rawEnd);
        if (Number.isFinite(sMs) && Number.isFinite(eMs) && eMs > sMs) {
          durationMinutes = Math.max(15, Math.round((eMs - sMs) / 60000));
        }
      }

      let effectiveStart = rawStart;
      if (isAllDay && rawStart < startDay && rawEnd && rawEnd > startDay) {
        effectiveStart = startDay;
      }

      return {
        id: `gcal_${ev.id}`,
        gcalEventId: ev.id,
        source: 'google-calendar',
        calendarId,
        calendarName: calendarName || '',
        title: String(ev.summary || '(Tanpa Judul)').trim(),
        startAt: effectiveStart,
        endAt: isAllDay ? null : rawEnd,
        isAllDay,
        durationMinutes,
        location: String(ev.location || '').trim(),
        htmlLink: ev.htmlLink || '',
        team: [],
      };
    });
}

export async function handleGcalEvents(req, res) {
  res.setHeader('Cache-Control', 'no-store');

  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Metode tidak diizinkan.' });
  }

  try {
    const authHeader = String(req.headers.authorization || '');
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!match) {
      return res.status(401).json({ error: 'Otorisasi diperlukan.' });
    }

    await verifyOwnerFirebaseToken(match[1].trim());

    const authConfig = await resolveCalendarAuthConfig();
    if (!authConfig.configured) {
      return res.status(200).json({ configured: false, mode: 'none' });
    }

    const action = String(req.query?.action || 'list').trim();
    if (action === 'list' || action === 'status') {
      const calendars = await listServerCalendars(authConfig);
      return res.status(200).json({
        configured: true,
        mode: authConfig.mode,
        calendars,
      });
    }

    if (action === 'events') {
      const calendarId = String(req.query?.calendarId || '').trim();
      const monthKey = String(req.query?.month || '').trim();
      const calendarName = String(req.query?.calendarName || '').trim().slice(0, 120);

      if (!calendarId || calendarId.length > 256) {
        return res.status(400).json({ error: 'Parameter calendarId tidak valid.' });
      }
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(monthKey)) {
        return res.status(400).json({ error: 'Parameter month harus berformat YYYY-MM.' });
      }

      // Enforce calendar allowlist when GOOGLE_CALENDAR_IDS is configured in api-key mode
      if (authConfig.mode === 'api-key') {
        const allowed = authConfig.configuredEntries.some((c) => c.id === calendarId);
        if (!allowed) {
          return res.status(403).json({ error: 'Kalender tidak terdaftar pada konfigurasi studio.' });
        }
      }

      const events = await fetchServerMonthEvents(authConfig, calendarId, calendarName, monthKey);
      return res.status(200).json({
        configured: true,
        mode: authConfig.mode,
        calendarId,
        month: monthKey,
        events,
      });
    }

    return res.status(400).json({ error: 'Parameter action tidak dikenal.' });
  } catch (err) {
    const status = Number(err?.status) || 500;
    return res.status(status).json({
      error: err?.message || 'Gagal memuat Google Calendar studio.',
    });
  }
}

export default async function handler(req, res) {
  return handleGcalEvents(req, res);
}
