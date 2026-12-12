/* ==========================================================================
   ZADA Studio Owner Dashboard — Firebase Auth & Role Verification
   ========================================================================== */
(function initOwnerAuth(root) {
  "use strict";

  const ALLOWED_ROLES = ["owner", "admin"];

  async function verifyUserRole(user) {
    if (!user || !user.uid) {
      return { authorized: false, reason: "unauthenticated", role: null };
    }
    if (typeof db === "undefined" || !db) {
      return {
        authorized: false,
        reason: "db-unavailable",
        message: "Layanan verifikasi akses sedang tidak tersedia. Silakan coba beberapa saat lagi.",
        role: null,
      };
    }

    try {
      const snap = await db.collection("roles").doc(user.uid).get();
      if (!snap.exists) {
        return {
          authorized: false,
          reason: "no-role",
          message: `Akun (${user.email || "yang sedang digunakan"}) belum terdaftar dengan wewenang Owner atau Administrator. Silakan hubungi pengelola sistem ZADA Studio untuk aktivasi akses.`,
          uid: user.uid,
          email: user.email || "",
          role: null,
        };
      }

      const data = snap.data() || {};
      const role = String(data.role || "").trim().toLowerCase();
      if (!ALLOWED_ROLES.includes(role)) {
        return {
          authorized: false,
          reason: "forbidden-role",
          message: "Akun Anda saat ini tidak memiliki wewenang untuk mengakses Dashboard Owner ZADA Studio.",
          uid: user.uid,
          email: user.email || "",
          role,
        };
      }

      return {
        authorized: true,
        role,
        displayName: data.name || data.displayName || user.displayName || user.email || "Owner ZADA",
        uid: user.uid,
        email: user.email || "",
      };
    } catch (err) {
      const code = err && err.code ? err.code : "";
      if (code === "permission-denied") {
        return {
          authorized: false,
          reason: "permission-denied",
          message:
            "Verifikasi hak akses akun tidak dapat diproses saat ini. Silakan hubungi administrator sistem ZADA Studio.",
          uid: user.uid,
          email: user.email || "",
          role: null,
          error: err,
        };
      }
      return {
        authorized: false,
        reason: "error",
        message: "Terjadi kendala saat memverifikasi hak akses akun. Silakan coba beberapa saat lagi.",
        uid: user.uid,
        email: user.email || "",
        role: null,
        error: err,
      };
    }
  }

  function watchOwnerAuth({ onAuthorized, onUnauthenticated, onUnauthorized } = {}) {
    if (typeof auth === "undefined" || !auth) {
      if (onUnauthorized) {
        onUnauthorized({
          authorized: false,
          reason: "auth-unavailable",
          message: "Firebase Auth belum termuat.",
        });
      }
      return () => {};
    }

    let lastHandledUid = null;
    let inFlightUid = null;

    return auth.onAuthStateChanged(async (user) => {
      if (!user) {
        lastHandledUid = null;
        inFlightUid = null;
        if (onUnauthenticated) onUnauthenticated();
        return;
      }
      if (inFlightUid === user.uid || lastHandledUid === user.uid) {
        return;
      }
      inFlightUid = user.uid;
      try {
        const res = await verifyUserRole(user);
        lastHandledUid = user.uid;
        if (res.authorized) {
          if (onAuthorized) onAuthorized(res, user);
        } else if (onUnauthorized) {
          onUnauthorized(res, user);
        }
      } finally {
        if (inFlightUid === user.uid) inFlightUid = null;
      }
    });
  }

  async function signOutTo(targetUrl = "owner-login.html") {
    if (root.ZadaOwnerCalendar && typeof root.ZadaOwnerCalendar.disconnectGoogleCalendar === "function") {
      try {
        await root.ZadaOwnerCalendar.disconnectGoogleCalendar();
      } catch {}
    }
    if (typeof auth !== "undefined" && auth) {
      await auth.signOut();
    }
    window.location.href = targetUrl;
  }

  root.ZadaOwnerAuth = {
    ALLOWED_ROLES,
    verifyUserRole,
    watchOwnerAuth,
    signOutTo,
  };
})(typeof window !== "undefined" ? window : globalThis);
