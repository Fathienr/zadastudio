/* ==========================================================================
   ZADA Studio Owner Dashboard — Google Calendar Read-Only Integration
   Uses a dedicated secondary Firebase Auth instance backed by
   /firebase-applet-config.json so connecting an office Google account never
   overwrites the primary Owner/Admin Firestore session.
   Access tokens are cached strictly in memory (never localStorage/sessionStorage).
   ========================================================================== */
(function initOwnerCalendar(root) {
  "use strict";

  const SCOPES = [
    "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
    "https://www.googleapis.com/auth/calendar.events.readonly",
  ];

  const PREF_STORAGE_KEY = "zada_owner_gcal_pref_v1";
  const GCAL_APP_NAME = "zadaGcalAuth";
  const CALENDAR_API_BASE = "https://www.googleapis.com/calendar/v3";

  // In-memory OAuth state (NEVER persisted to localStorage or sessionStorage)
  let cachedAccessToken = null;
  let connectedEmail = "";
  let isSigningIn = false;
  let gcalConfigCache = null;
  let gcalAuthInstance = null;
  let authUnsubscribe = null;

  function loadCalendarPreference() {
    try {
      const raw = root.localStorage ? root.localStorage.getItem(PREF_STORAGE_KEY) : null;
      if (!raw) return { calendarId: "", calendarName: "" };
      const parsed = JSON.parse(raw);
      return {
        calendarId: typeof parsed?.calendarId === "string" ? parsed.calendarId : "",
        calendarName: typeof parsed?.calendarName === "string" ? parsed.calendarName : "",
      };
    } catch {
      return { calendarId: "", calendarName: "" };
    }
  }

  function saveCalendarPreference(calendarId, calendarName) {
    try {
      if (!root.localStorage) return;
      if (!calendarId) {
        root.localStorage.removeItem(PREF_STORAGE_KEY);
        return;
      }
      root.localStorage.setItem(
        PREF_STORAGE_KEY,
        JSON.stringify({
          calendarId: String(calendarId),
          calendarName: String(calendarName || ""),
        })
      );
    } catch {
      // Ignore storage quota / private mode errors
    }
  }

  function isPreviewOrLocalHost() {
    const host = (root.location && root.location.hostname ? root.location.hostname : "").toLowerCase();
    return (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host.endsWith(".run.app")
    );
  }

  function getPrimaryFirebaseOptions() {
    try {
      const apps = firebase.apps || [];
      const primary = apps.find((app) => app && app.name === "[DEFAULT]") || apps[0] || null;
      return primary && primary.options && primary.options.apiKey ? primary.options : null;
    } catch {
      return null;
    }
  }

  async function ensureGcalAuth() {
    if (gcalAuthInstance) return gcalAuthInstance;
    if (typeof firebase === "undefined" || typeof firebase.auth !== "function") {
      throw new Error("SDK Firebase Auth belum tersedia.");
    }

    if (!gcalConfigCache) {
      if (isPreviewOrLocalHost()) {
        try {
          const res = await fetch("/firebase-applet-config.json", { cache: "no-store" });
          if (res.ok) {
            gcalConfigCache = await res.json();
          }
        } catch {
          // Fall back to primary Firebase config below
        }
      }

      if (!gcalConfigCache) {
        gcalConfigCache = getPrimaryFirebaseOptions();
      }

      if (!gcalConfigCache) {
        try {
          const res = await fetch("/firebase-applet-config.json", { cache: "no-store" });
          if (res.ok) {
            gcalConfigCache = await res.json();
          }
        } catch {
          // Handled below
        }
      }

      if (!gcalConfigCache) {
        throw new Error("Konfigurasi OAuth Google Calendar belum tersedia.");
      }
    }

    const existingApp = (firebase.apps || []).find((app) => app && app.name === GCAL_APP_NAME);
    const gcalApp = existingApp || firebase.initializeApp(gcalConfigCache, GCAL_APP_NAME);
    gcalAuthInstance = gcalApp.auth();
    return gcalAuthInstance;
  }

  async function initCalendarAuth(onAuthChange) {
    try {
      const gcalAuth = await ensureGcalAuth();
      if (authUnsubscribe) {
        authUnsubscribe();
        authUnsubscribe = null;
      }
      authUnsubscribe = gcalAuth.onAuthStateChanged((user) => {
        if (!user) {
          cachedAccessToken = null;
          connectedEmail = "";
          if (onAuthChange) {
            onAuthChange({ connected: false, needsReconnect: false, email: "" });
          }
          return;
        }
        connectedEmail = user.email || connectedEmail || "";
        if (cachedAccessToken) {
          if (onAuthChange) {
            onAuthChange({ connected: true, needsReconnect: false, email: connectedEmail });
          }
        } else if (!isSigningIn) {
          if (onAuthChange) {
            onAuthChange({ connected: false, needsReconnect: true, email: connectedEmail });
          }
        }
      });
      return authUnsubscribe;
    } catch (err) {
      console.warn("[OwnerCalendar] Inisialisasi auth kalender dilewati:", err?.message || err);
      return () => {};
    }
  }

  async function connectGoogleCalendar() {
    const gcalAuth = await ensureGcalAuth();
    const provider = new firebase.auth.GoogleAuthProvider();
    SCOPES.forEach((scope) => provider.addScope(scope));
    // Always show the Google account chooser so the Owner can pick their office account
    provider.setCustomParameters({ prompt: "select_account" });

    isSigningIn = true;
    try {
      const result = await gcalAuth.signInWithPopup(provider);
      const credential =
        (result && result.credential) ||
        (typeof firebase.auth.GoogleAuthProvider.credentialFromResult === "function"
          ? firebase.auth.GoogleAuthProvider.credentialFromResult(result)
          : null);
      const token =
        (credential && credential.accessToken) ||
        (result && result._tokenResponse && result._tokenResponse.oauthAccessToken) ||
        null;
      if (!token) {
        throw new Error("Token akses Google Calendar tidak diperoleh. Coba hubungkan ulang.");
      }
      cachedAccessToken = token;
      connectedEmail = (result.user && result.user.email) || "";
      return { email: connectedEmail, accessToken: cachedAccessToken };
    } catch (err) {
      if (err && err.code === "auth/popup-closed-by-user") {
        throw new Error("Jendela login Google ditutup sebelum selesai.");
      }
      if (err && err.code === "auth/popup-blocked") {
        throw new Error("Popup login diblokir oleh browser. Izinkan popup untuk situs ini lalu coba lagi.");
      }
      if (err && err.code === "auth/unauthorized-domain") {
        const host = root.location && root.location.hostname ? root.location.hostname : "domain ini";
        const proj = gcalConfigCache && gcalConfigCache.projectId ? gcalConfigCache.projectId : "Firebase OAuth";
        throw new Error(
          `Domain "${host}" belum diizinkan untuk login Google. Tambahkan "${host}" ke Firebase Console (project ${proj}) -> Authentication -> Settings -> Authorized domains.`
        );
      }
      if (err && err.code === "auth/operation-not-allowed") {
        const proj = gcalConfigCache && gcalConfigCache.projectId ? gcalConfigCache.projectId : "Firebase OAuth";
        throw new Error(
          `Penyedia login Google belum diaktifkan di Firebase Console (project ${proj}) -> Authentication -> Sign-in method.`
        );
      }
      throw err;
    } finally {
      isSigningIn = false;
    }
  }

  async function disconnectGoogleCalendar() {
    cachedAccessToken = null;
    connectedEmail = "";
    try {
      const gcalAuth = await ensureGcalAuth();
      await gcalAuth.signOut();
    } catch {
      // Token already cleared from memory
    }
  }

  function hasAccessToken() {
    return Boolean(cachedAccessToken);
  }

  function getConnectedEmail() {
    return connectedEmail;
  }

  async function calendarApiFetch(url) {
    if (!cachedAccessToken) {
      const err = new Error("Sesi Google Calendar belum aktif atau telah kedaluwarsa.");
      err.code = "TOKEN_MISSING";
      throw err;
    }

    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${cachedAccessToken}`,
      },
    });

    if (res.status === 401) {
      cachedAccessToken = null;
      const err = new Error("Sesi izin Google Calendar telah habis. Silakan hubungkan ulang.");
      err.code = "TOKEN_EXPIRED";
      throw err;
    }

    if (res.status === 403) {
      const body = await res.json().catch(() => ({}));
      const msg = body?.error?.message || "Akses ke Google Calendar ditolak. Pastikan izin baca kalender disetujui.";
      const err = new Error(msg);
      err.code = "FORBIDDEN";
      throw err;
    }

    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body?.error?.message || `Gagal memuat data Google Calendar (${res.status}).`);
    }

    return res.json();
  }

  async function fetchCalendarList() {
    const url = `${CALENDAR_API_BASE}/users/me/calendarList?minAccessRole=reader&maxResults=100`;
    const payload = await calendarApiFetch(url);
    const items = Array.isArray(payload?.items) ? payload.items : [];
    const mapped = items
      .filter((c) => c && c.id && !c.deleted)
      .map((c) => ({
        id: c.id,
        summary: c.summaryOverride || c.summary || c.id,
        primary: Boolean(c.primary),
        accessRole: c.accessRole || "reader",
        timeZone: c.timeZone || "Asia/Jakarta",
      }));

    mapped.sort((a, b) => {
      if (a.primary !== b.primary) return a.primary ? -1 : 1;
      return String(a.summary).localeCompare(String(b.summary), "id");
    });
    return mapped;
  }

  function addDaysDateStr(dateStr, days) {
    const m = String(dateStr || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return dateStr;
    const utc = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) + days * 86400000;
    const d = new Date(utc);
    const pad2 = (n) => String(n).padStart(2, "0");
    return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
  }

  async function fetchUpcomingEvents(calendarId, calendarName, todayStr) {
    if (!calendarId) return [];
    const startDay = todayStr || new Date().toISOString().slice(0, 10);
    const endDay = addDaysDateStr(startDay, 14);
    const timeMin = `${startDay}T00:00:00+07:00`;
    const timeMax = `${endDay}T23:59:59+07:00`;

    const params = new URLSearchParams({
      singleEvents: "true",
      orderBy: "startTime",
      timeZone: "Asia/Jakarta",
      maxResults: "100",
      timeMin,
      timeMax,
    });

    const url = `${CALENDAR_API_BASE}/calendars/${encodeURIComponent(calendarId)}/events?${params.toString()}`;
    const payload = await calendarApiFetch(url);
    const items = Array.isArray(payload?.items) ? payload.items : [];

    return items
      .filter((ev) => ev && ev.status !== "cancelled" && ev.start)
      .map((ev) => {
        const isAllDay = Boolean(ev.start.date && !ev.start.dateTime);
        const rawStart = isAllDay ? ev.start.date : ev.start.dateTime;
        const rawEnd = isAllDay ? (ev.end && ev.end.date ? ev.end.date : null) : (ev.end && ev.end.dateTime ? ev.end.dateTime : null);

        let durationMinutes = 120;
        if (!isAllDay && rawStart && rawEnd) {
          const sMs = Date.parse(rawStart);
          const eMs = Date.parse(rawEnd);
          if (Number.isFinite(sMs) && Number.isFinite(eMs) && eMs > sMs) {
            durationMinutes = Math.max(15, Math.round((eMs - sMs) / 60000));
          }
        }

        // For multi-day all-day Google Calendar events (end.date is exclusive), clamp display start
        // inside todayStr..endDay if the event started earlier and is still ongoing today.
        let effectiveStart = rawStart;
        if (isAllDay && rawStart < startDay && rawEnd && rawEnd > startDay) {
          effectiveStart = startDay;
        }

        return {
          id: `gcal_${ev.id}`,
          gcalEventId: ev.id,
          source: "google-calendar",
          calendarId,
          calendarName: calendarName || "",
          title: String(ev.summary || "(Tanpa Judul)").trim(),
          startAt: effectiveStart,
          endAt: isAllDay ? null : rawEnd,
          isAllDay,
          durationMinutes,
          location: String(ev.location || "").trim(),
          htmlLink: ev.htmlLink || "",
          team: [],
        };
      });
  }

  root.ZadaOwnerCalendar = {
    SCOPES,
    initCalendarAuth,
    connectGoogleCalendar,
    disconnectGoogleCalendar,
    hasAccessToken,
    getConnectedEmail,
    loadCalendarPreference,
    saveCalendarPreference,
    fetchCalendarList,
    fetchUpcomingEvents,
  };
})(typeof window !== "undefined" ? window : globalThis);
