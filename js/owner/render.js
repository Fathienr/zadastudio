/* ==========================================================================
   ZADA Studio Owner Dashboard — UI Renderer & Interactive Controller
   ========================================================================== */
(function initOwnerRender() {
  "use strict";

  const M = window.ZadaOwnerMetrics;
  const A = window.ZadaOwnerAuth;
  const D = window.ZadaOwnerData;
  const G = window.ZadaOwnerCalendar;

  const MONTHS_ID = [
    "Januari", "Februari", "Maret", "April", "Mei", "Juni",
    "Juli", "Agustus", "September", "Oktober", "November", "Desember",
  ];
  const MONTHS_SHORT_ID = [
    "Jan", "Feb", "Mar", "Apr", "Mei", "Jun",
    "Jul", "Agu", "Sep", "Okt", "Nov", "Des",
  ];

  const savedCalPref = G && typeof G.loadCalendarPreference === "function"
    ? G.loadCalendarPreference()
    : { calendarId: "", calendarName: "" };

  const state = {
    authInfo: null,
    raw: null,
    snapshot: null,
    activeMonth: M.toJakartaMonthKey(Date.now()),
    scheduleMonth: M.toJakartaMonthKey(Date.now()),
    stageFilter: "all",
    serviceFilter: "all",
    ledgerTab: "unpaid",
    confirmAction: null,
    gcal: {
      serverAuto: false,
      serverMode: "none",
      connected: false,
      needsReconnect: false,
      loading: false,
      email: "",
      calendars: [],
      selectedCalendarId: savedCalPref.calendarId || "",
      selectedCalendarName: savedCalPref.calendarName || "",
      events: [],
      error: "",
      requestSeq: 0,
    },
  };

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function formatRupiah(amount) {
    const num = Math.round(Number(amount) || 0);
    return "Rp " + num.toLocaleString("id-ID");
  }

  function formatDateID(dateStr) {
    if (!dateStr) return "—";
    const m = String(dateStr).match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (!m) return String(dateStr);
    const day = Number(m[3]);
    const monthIdx = Number(m[2]) - 1;
    return `${day} ${MONTHS_SHORT_ID[monthIdx] || m[2]} ${m[1]}`;
  }

  function formatMonthLabel(monthKey) {
    const m = String(monthKey || "").match(/^(\d{4})-(\d{2})$/);
    if (!m) return monthKey || "—";
    return `${MONTHS_ID[Number(m[2]) - 1] || m[2]} ${m[1]}`;
  }

  function showToast(msg) {
    const el = document.getElementById("toast");
    if (!el) return;
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => el.classList.remove("show"), 2600);
  }

  function openModal(id) {
    const el = document.getElementById(id);
    if (!el) return;
    el.classList.add("open");
    document.body.classList.add("modal-open");
  }

  function closeModal(id) {
    const el = document.getElementById(id);
    if (!el) return;
    el.classList.remove("open");
    if (!document.querySelector(".modal-overlay.open")) {
      document.body.classList.remove("modal-open");
    }
  }

  function setupModalCloseHandlers() {
    document.querySelectorAll("[data-close-modal]").forEach((btn) => {
      btn.addEventListener("click", () => closeModal(btn.dataset.closeModal));
    });
    document.querySelectorAll(".modal-overlay").forEach((overlay) => {
      overlay.addEventListener("click", (e) => {
        if (e.target === overlay) closeModal(overlay.id);
      });
    });
  }

  function openConfirm(title, message, onProceed, options = {}) {
    document.getElementById("confirm-title").textContent = title;
    document.getElementById("confirm-message").textContent = message;
    const proceedBtn = document.getElementById("btn-confirm-proceed");
    if (proceedBtn) {
      proceedBtn.textContent = options.confirmText || "Ya, Lanjutkan";
      proceedBtn.classList.remove("btn-danger", "btn-primary");
      proceedBtn.classList.add(options.variant === "primary" ? "btn-primary" : "btn-danger");
    }
    state.confirmAction = onProceed;
    openModal("modal-confirm");
  }

  /* ========================================================================
     RENDERING SECTIONS
     ======================================================================== */

  function renderContextBanner(errors) {
    const banner = document.getElementById("owner-error-banner");
    if (!banner) return;
    if (!errors || !errors.length) {
      banner.style.display = "none";
      banner.innerHTML = "";
      return;
    }
    const items = errors
      .map((e) => `<li><strong class="mono-num">${esc(e.collection)}</strong>: ${esc(e.message)}</li>`)
      .join("");
    banner.innerHTML = `
      <strong>Sebagian data gagal dimuat dari Firestore:</strong>
      <ul style="margin: 0.4rem 0 0 1.2rem; padding: 0;">${items}</ul>
    `;
    banner.style.display = "block";
  }

  function renderAttentionZone(snap) {
    const { overdueProjects, dueThisWeekProjects, overdueInvoices, urgentTotal, scheduleConflictsCount, staleLeads } =
      snap.alerts;

    const totalLabel = document.getElementById("attention-total-label");
    if (totalLabel) {
      const extras = [];
      if (scheduleConflictsCount > 0) extras.push(`${scheduleConflictsCount} bentrok jadwal`);
      if (staleLeads.length > 0) extras.push(`${staleLeads.length} klien mandek`);
      totalLabel.textContent = `${urgentTotal} item mendesak` + (extras.length ? ` · ${extras.join(" · ")}` : "");
    }

    const renderProjectAlertItems = (list, kind) => {
      if (!list.length) {
        return `<li class="attention-empty">${
          kind === "overdue" ? "Tidak ada proyek terlambat." : "Tidak ada deadline dalam 7 hari ke depan."
        }</li>`;
      }
      return list
        .slice(0, 6)
        .map((p) => {
          const badge =
            kind === "overdue"
              ? `<span class="status-tag status-tag--red">Telat ${p.daysLate} hr</span>`
              : `<span class="status-tag status-tag--amber">${
                  p.daysLeft === 0 ? "Hari ini" : `${p.daysLeft} hr lagi`
                }</span>`;
          const svc = M.SERVICE_LABELS[p.service] || p.service;
          return `
            <li class="attention-item">
              <div>
                <span class="attention-item__title">${esc(p.clientName)}</span>
                <span class="attention-item__meta">${esc(svc)} · Target <span class="mono-num">${esc(formatDateID(p.targetDate))}</span>${p.stage ? ` · Tahap ${p.stage}` : ""}</span>
              </div>
              <div style="display:flex;flex-direction:column;align-items:flex-end;gap:0.35rem;">
                ${badge}
                <button type="button" class="btn btn-outline btn-xs" data-edit-project="${esc(p.id)}">Atur</button>
              </div>
            </li>`;
        })
        .join("");
    };

    const renderInvoiceAlertItems = (list) => {
      if (!list.length) {
        return `<li class="attention-empty">Tidak ada tagihan jatuh tempo yang belum dibayar.</li>`;
      }
      return list
        .slice(0, 6)
        .map((inv) => {
          const badge = `<span class="status-tag status-tag--red">${
            inv.overdueDays > 0 ? `Lewat ${inv.overdueDays} hr` : "Jatuh tempo hari ini"
          }</span>`;
          return `
            <li class="attention-item">
              <div>
                <span class="attention-item__title">${esc(inv.clientName)}</span>
                <span class="attention-item__meta"><span class="mono-num">${esc(inv.invoiceNumber)}</span> · Sisa <strong class="mono-num">${esc(formatRupiah(inv.remaining))}</strong> · Tempo <span class="mono-num">${esc(formatDateID(inv.dueDate))}</span></span>
              </div>
              <div style="display:flex;flex-direction:column;align-items:flex-end;gap:0.35rem;">
                ${badge}
                <button type="button" class="btn btn-outline btn-xs" data-pay-invoice="${esc(inv.id)}">Bayar</button>
              </div>
            </li>`;
        })
        .join("");
    };

    const grid = document.getElementById("attention-grid");
    grid.innerHTML = `
      <div class="attention-card">
        <div class="attention-card__head">
          <span class="attention-card__label">Proyek Terlambat</span>
          <strong class="attention-card__count ${overdueProjects.length ? "text-red" : "text-green"}">${overdueProjects.length}</strong>
        </div>
        <ul class="attention-list">${renderProjectAlertItems(overdueProjects, "overdue")}</ul>
      </div>

      <div class="attention-card">
        <div class="attention-card__head">
          <span class="attention-card__label">Deadline Minggu Ini (&le; 7 hr)</span>
          <strong class="attention-card__count ${dueThisWeekProjects.length ? "text-amber" : "text-green"}">${dueThisWeekProjects.length}</strong>
        </div>
        <ul class="attention-list">${renderProjectAlertItems(dueThisWeekProjects, "week")}</ul>
      </div>

      <div class="attention-card">
        <div class="attention-card__head">
          <span class="attention-card__label">Tagihan Jatuh Tempo</span>
          <strong class="attention-card__count ${overdueInvoices.length ? "text-red" : "text-green"}">${overdueInvoices.length}</strong>
        </div>
        <ul class="attention-list">${renderInvoiceAlertItems(overdueInvoices)}</ul>
      </div>
    `;
  }

  function renderProjectsZone(snap) {
    const { list, activeCount, completedCount, total } = snap.projects;
    const summaryEl = document.getElementById("projects-summary-line");
    if (summaryEl) {
      summaryEl.textContent = `${total} total · ${activeCount} berjalan · ${completedCount} selesai`;
    }

    const filtered = list.filter((p) => {
      if (state.serviceFilter !== "all" && p.service !== state.serviceFilter) return false;
      if (state.stageFilter === "all") return true;
      if (state.stageFilter === "overdue") return p.isOverdue;
      if (state.stageFilter === "completed") return p.completed;
      return !p.completed && Number(p.stage) === Number(state.stageFilter);
    });

    const tbody = document.getElementById("projects-table-body");
    if (!filtered.length) {
      tbody.innerHTML = `<tr><td colspan="6" class="owner-empty-box">Belum ada data proyek untuk filter ini.</td></tr>`;
      return;
    }

    tbody.innerHTML = filtered
      .map((p) => {
        const svcLabel = M.SERVICE_LABELS[p.service] || p.service;
        const levelText = p.level ? `${esc(p.level)} · ` : "";
        const editionText = p.editionsCount ? ` · ${p.editionsCount} edisi` : "";

        let stageCell = "";
        if (p.service === "yearbook" && p.stage) {
          const dots = [1, 2, 3, 4, 5, 6]
            .map((step) => {
              const cls = p.completed || step < p.stage ? "is-done" : step === p.stage ? "is-current" : "";
              return `<span class="stage-dot ${cls}" title="Tahap ${step}: ${esc(M.STAGE_TITLES[step])}"></span>`;
            })
            .join("");
          stageCell = `
            <div>
              <strong>Tahap ${p.stage}/6 · ${esc(p.stageTitle)}</strong>
              <div class="stage-dots">${dots}</div>
            </div>`;
        } else {
          stageCell = `<span>${p.completed ? "Produksi Selesai" : "Sedang Berjalan"}</span>`;
        }

        const targetCell = p.targetDate
          ? `<span class="mono-num">${esc(formatDateID(p.targetDate))}</span>`
          : `<span style="color: var(--color-muted);">Belum diatur</span>`;

        let statusTag = `<span class="status-tag status-tag--neutral">Berjalan</span>`;
        if (p.completed) {
          statusTag = `<span class="status-tag status-tag--green">Selesai</span>`;
        } else if (p.isOverdue) {
          statusTag = `<span class="status-tag status-tag--red">Telat ${p.daysLate} hr</span>`;
        } else if (p.isDueThisWeek) {
          statusTag = `<span class="status-tag status-tag--amber">${p.daysLeft === 0 ? "Deadline hari ini" : `${p.daysLeft} hr lagi`}</span>`;
        } else if (p.targetDate) {
          statusTag = `<span class="status-tag status-tag--green">Tepat waktu</span>`;
        }

        const actions = [];
        actions.push(`<button type="button" class="btn btn-outline btn-xs" data-edit-project="${esc(p.id)}">${p.targetDate ? "Ubah Target" : "Set Target"}</button>`);
        if (!p.isSchoolYearbook && p.projectDocId) {
          actions.push(
            `<button type="button" class="btn btn-outline btn-xs" data-toggle-complete="${esc(p.projectDocId)}" data-next-complete="${!p.completed}">${p.completed ? "Buka Lagi" : "Selesai"}</button>`
          );
        } else if (p.isSchoolYearbook) {
          actions.push(`<a href="admin-dashboard.html" class="btn btn-outline btn-xs" style="text-decoration:none;">Kelola Tahap</a>`);
        }

        return `
          <tr>
            <td>
              <strong>${esc(p.clientName)}</strong>
              <span class="owner-table__sub">${levelText}${esc(svcLabel)}${editionText}</span>
            </td>
            <td>
              <span>${esc(svcLabel)}</span>
              <span class="owner-table__sub">PIC: ${esc(p.pic || "Belum diisi")}</span>
            </td>
            <td>${stageCell}</td>
            <td>${targetCell}</td>
            <td>${statusTag}</td>
            <td><div style="display:flex;gap:0.35rem;flex-wrap:wrap;">${actions.join("")}</div></td>
          </tr>`;
      })
      .join("");
  }

  function formatConflictListHtml(conflicts) {
    if (!conflicts || !conflicts.length) return "";
    const parts = conflicts.map((c) => {
      if (c.kind === "time") {
        return `Bentrok Jam: beririsan dengan "${esc(c.otherTitle)}" (${esc(c.otherTimeStr)})`;
      }
      return `Bentrok Tim: ${esc((c.members || []).join(", "))} juga dijadwalkan di "${esc(c.otherTitle)}" (${esc(c.otherTimeStr)})`;
    });
    return `<div class="schedule-conflict-note">${parts.join("; ")}</div>`;
  }

  function renderGcalSyncBar() {
    const bar = document.getElementById("gcal-sync-bar");
    if (!bar) return;

    if (!G) {
      bar.style.display = "none";
      return;
    }
    bar.style.display = "flex";

    const gcal = state.gcal;
    const errorHtml = gcal.error
      ? `<div class="gcal-sync-bar__error">${esc(gcal.error)}</div>`
      : "";

    if (!gcal.connected) {
      const subText = gcal.needsReconnect || gcal.selectedCalendarName
        ? `Sesi perlu disambungkan ulang${gcal.selectedCalendarName ? ` · Kalender terakhir: ${gcal.selectedCalendarName}` : ""}. Pilih akun Google kantor saat popup muncul.`
        : "Hubungkan akun Google kantor untuk menarik jadwal baca-saja dari kalender studio pilihan.";

      bar.innerHTML = `
        <div class="gcal-sync-bar__row">
          <div class="gcal-sync-bar__info">
            <div class="gcal-sync-bar__title">
              <span>Google Calendar</span>
              <span class="status-tag status-tag--neutral">${gcal.needsReconnect ? "Perlu Sambung Ulang" : "Belum Terhubung"}</span>
            </div>
            <div class="gcal-sync-bar__sub">${esc(subText)}</div>
          </div>
          <div class="gcal-sync-bar__controls">
            <button type="button" class="gsi-material-button" id="btn-gcal-connect" ${gcal.loading ? "disabled" : ""}>
              <div class="gsi-material-button-state"></div>
              <div class="gsi-material-button-content-wrapper">
                <div class="gsi-material-button-icon">
                  <svg version="1.1" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" style="display:block;">
                    <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"></path>
                    <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"></path>
                    <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"></path>
                    <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"></path>
                    <path fill="none" d="M0 0h48v48H0z"></path>
                  </svg>
                </div>
                <span class="gsi-material-button-contents">${gcal.loading ? "Menghubungkan..." : "Sign in with Google"}</span>
                <span style="display:none;">Sign in with Google</span>
              </div>
            </button>
          </div>
        </div>
        ${errorHtml}
      `;
      return;
    }

    const calendarOptions = gcal.calendars.length
      ? gcal.calendars
          .map((c) => {
            const label = c.primary ? `${c.summary} (Utama)` : c.summary;
            return `<option value="${esc(c.id)}" ${c.id === gcal.selectedCalendarId ? "selected" : ""}>${esc(label)}</option>`;
          })
          .join("")
      : `<option value="">Tidak ada kalender ditemukan</option>`;

    const statusBadge = gcal.serverAuto
      ? `<span class="status-tag status-tag--green">Otomatis · Baca-Saja</span>`
      : `<span class="status-tag status-tag--blue">Baca-Saja</span>`;

    const accountMeta = gcal.serverAuto
      ? (gcal.calendars.length
          ? `Tersambung otomatis ke kalender studio · ${gcal.events.length} acara di ${esc(formatMonthLabel(state.scheduleMonth))}`
          : "Mode otomatis aktif, tetapi belum ada kalender yang dibagikan atau diisi di GOOGLE_CALENDAR_IDS.")
      : `Akun: <strong>${esc(gcal.email || "Terhubung")}</strong> · ${gcal.events.length} acara di ${esc(formatMonthLabel(state.scheduleMonth))}`;

    const disconnectBtn = gcal.serverAuto
      ? ""
      : `<button type="button" class="btn btn-outline btn-xs" id="btn-gcal-disconnect" ${gcal.loading ? "disabled" : ""}>Putuskan</button>`;

    bar.innerHTML = `
      <div class="gcal-sync-bar__row">
        <div class="gcal-sync-bar__info">
          <div class="gcal-sync-bar__title">
            <span>Google Calendar</span>
            ${statusBadge}
          </div>
          <div class="gcal-sync-bar__sub">
            ${accountMeta}
          </div>
        </div>
        <div class="gcal-sync-bar__controls">
          <select id="gcal-calendar-select" class="owner-select-sm" aria-label="Pilih kalender Google" ${gcal.loading || !gcal.calendars.length ? "disabled" : ""}>
            ${calendarOptions}
          </select>
          <button type="button" class="btn btn-outline btn-xs" id="btn-gcal-sync" ${gcal.loading || !gcal.selectedCalendarId ? "disabled" : ""}>
            ${gcal.loading ? "Sinkron..." : "Sinkronkan"}
          </button>
          ${disconnectBtn}
        </div>
      </div>
      ${errorHtml}
    `;
  }

  function renderScheduleZone(snap) {
    const { events, total, conflictsCount } = snap.schedule;
    const monthLabel = formatMonthLabel(state.scheduleMonth);
    const sub = document.getElementById("schedule-subtitle");
    if (sub) {
      sub.textContent = `${monthLabel} · ${total} jadwal${conflictsCount ? ` · ${conflictsCount} jadwal bentrok` : ""}`;
    }

    const schedPicker = document.getElementById("schedule-month-picker");
    if (schedPicker && schedPicker.value !== state.scheduleMonth) {
      schedPicker.value = state.scheduleMonth;
    }

    const container = document.getElementById("schedule-list");
    if (!events.length) {
      container.innerHTML = `<div class="owner-empty-box">Belum ada data jadwal pemotretan atau acara di ${esc(monthLabel)}.</div>`;
      return;
    }

    const dayGroupsMap = new Map();
    events.forEach((ev) => {
      const key = ev.dateStr || "unknown";
      if (!dayGroupsMap.has(key)) {
        dayGroupsMap.set(key, []);
      }
      dayGroupsMap.get(key).push(ev);
    });

    container.innerHTML = Array.from(dayGroupsMap.entries())
      .map(([dateStr, dayEvents]) => {
        const firstEv = dayEvents[0];
        const hasGroupConflict = dayEvents.some((ev) => ev.conflicts.some((c) => c.kind === "team"));

        let dayTag = "";
        if (firstEv.daysUntil === 0) {
          dayTag = `<span class="status-tag status-tag--amber">Hari ini</span>`;
        } else if (firstEv.daysUntil > 0) {
          dayTag = `<span class="status-tag status-tag--neutral">${firstEv.daysUntil} hr lagi</span>`;
        } else {
          dayTag = `<span class="status-tag status-tag--neutral">${Math.abs(firstEv.daysUntil)} hr lalu</span>`;
        }

        const countTag = dayEvents.length > 1
          ? `<span class="status-tag status-tag--neutral">${dayEvents.length} jadwal</span>`
          : "";

        const entriesHtml = dayEvents
          .map((ev) => {
            const isGcal = ev.source === "google-calendar";
            const teamConflicts = ev.conflicts.filter((c) => c.kind === "team");
            const hasTeamConflict = teamConflicts.length > 0;
            const conflictBanner = formatConflictListHtml(teamConflicts);
            const typeLabel = ev.type === "acara" ? "Acara" : "Pemotretan";
            const svcLabel = M.SERVICE_LABELS[ev.service] || ev.service;

            if (isGcal) {
              const openLink = ev.htmlLink
                ? `<a href="${esc(ev.htmlLink)}" target="_blank" rel="noopener noreferrer" class="btn btn-outline btn-xs" style="text-decoration:none;">Buka di Calendar</a>`
                : `<span class="status-tag status-tag--neutral">Baca-Saja</span>`;

              return `
                <div class="schedule-day-entry">
                  <div class="schedule-item__top">
                    <div>
                      <div class="schedule-item__title">${esc(ev.title)}</div>
                      <div class="schedule-item__meta">
                        <span class="mono-num">${esc(ev.timeStr)}${ev.timed ? " WIB" : ""}</span>
                      </div>
                      <div class="schedule-item__meta">
                        Lokasi: ${esc(ev.location || "Belum diisi")}
                      </div>
                    </div>
                    <div style="display:flex;flex-direction:column;align-items:flex-end;gap:0.35rem;">
                      <span class="status-tag status-tag--blue">Google Calendar</span>
                      ${openLink}
                    </div>
                  </div>
                  ${conflictBanner}
                </div>`;
            }

            return `
              <div class="schedule-day-entry">
                <div class="schedule-item__top">
                  <div>
                    <div class="schedule-item__title">${esc(ev.title)}</div>
                    <div class="schedule-item__meta">
                      <span class="mono-num">${esc(ev.timeStr)}${ev.timed ? " WIB" : ""}</span>
                      · ${esc(typeLabel)} · ${esc(svcLabel)}
                    </div>
                    <div class="schedule-item__meta">
                      Lokasi: ${esc(ev.location || "Belum diisi")} · Tim: ${esc(ev.team.length ? ev.team.join(", ") : "Belum ditentukan")}
                    </div>
                  </div>
                  <div style="display:flex;flex-direction:column;align-items:flex-end;gap:0.35rem;">
                    ${hasTeamConflict ? `<span class="status-tag status-tag--amber">Bentrok Tim</span>` : ""}
                    <div style="display:flex;gap:0.3rem;">
                      <button type="button" class="btn btn-outline btn-xs" data-edit-event="${esc(ev.id)}">Edit</button>
                      <button type="button" class="btn btn-outline btn-xs" data-del-event="${esc(ev.id)}" title="Hapus Jadwal">&times;</button>
                    </div>
                  </div>
                </div>
                ${conflictBanner}
              </div>`;
          })
          .join("");

        return `
          <div class="schedule-day-card ${hasGroupConflict ? "is-conflict" : ""}">
            <div class="schedule-day-card__head">
              <span class="schedule-day-card__date mono-num">${esc(formatDateID(dateStr))}</span>
              <div class="schedule-day-card__badges">
                ${countTag}
                ${dayTag}
              </div>
            </div>
            <div class="schedule-day-entries">
              ${entriesHtml}
            </div>
          </div>`;
      })
      .join("");
  }

  function normalizeWaPhone(raw) {
    let digits = String(raw || "").replace(/[^0-9]/g, "");
    if (!digits) return "";
    if (digits.startsWith("0")) digits = "62" + digits.slice(1);
    return digits.length >= 8 ? digits : "";
  }

  function renderLeadsZone(snap) {
    const { counts, list } = snap.leads;
    document.getElementById("lead-cnt-tanya").textContent = counts.tanya || 0;
    document.getElementById("lead-cnt-ditawari").textContent = counts.ditawari || 0;
    document.getElementById("lead-cnt-deal").textContent = counts.deal || 0;
    document.getElementById("lead-cnt-batal").textContent = counts.batal || 0;

    const container = document.getElementById("leads-list");
    if (!list.length) {
      container.innerHTML = `<div class="owner-empty-box">Belum ada data calon klien.</div>`;
      return;
    }

    container.innerHTML = list
      .slice(0, 12)
      .map((lead) => {
        const svcLabel = M.SERVICE_LABELS[lead.service] || lead.service;
        const staleBadge = lead.isStale
          ? `<span class="status-tag status-tag--amber">Mandek ${lead.staleDays} hr</span>`
          : `<span class="status-tag status-tag--neutral mono-num">${esc(formatDateID(lead.updatedDateStr))}</span>`;

        const waDigits = normalizeWaPhone(lead.contact);
        const waBtn = waDigits
          ? `<a href="https://wa.me/${esc(waDigits)}" target="_blank" rel="noopener noreferrer" class="btn btn-outline btn-xs" style="text-decoration:none;">WhatsApp</a>`
          : "";

        return `
          <div class="lead-item">
            <div class="lead-item__top">
              <div>
                <div class="lead-item__title">${esc(lead.name)}</div>
                <div class="lead-item__meta">
                  ${esc(svcLabel)}${lead.contact ? ` · ${esc(lead.contact)}` : ""}
                  ${lead.notes ? ` — ${esc(lead.notes)}` : ""}
                </div>
              </div>
              ${staleBadge}
            </div>
            <div class="lead-item__actions">
              <select class="owner-select-sm" data-lead-status-select="${esc(lead.id)}" aria-label="Status calon klien ${esc(lead.name)}">
                <option value="tanya" ${lead.status === "tanya" ? "selected" : ""}>Tanya</option>
                <option value="ditawari" ${lead.status === "ditawari" ? "selected" : ""}>Ditawari</option>
                <option value="deal" ${lead.status === "deal" ? "selected" : ""}>Deal</option>
                <option value="batal" ${lead.status === "batal" ? "selected" : ""}>Batal</option>
              </select>
              ${waBtn}
              <button type="button" class="btn btn-outline btn-xs" data-edit-lead="${esc(lead.id)}">Edit</button>
              <button type="button" class="btn btn-outline btn-xs" data-del-lead="${esc(lead.id)}" title="Hapus">&times;</button>
            </div>
          </div>`;
      })
      .join("");
  }

  function renderFinanceZone(snap) {
    const fin = snap.financials;
    const periodLabel = document.getElementById("finance-period-label");
    if (periodLabel) {
      periodLabel.textContent = `Periode ${formatMonthLabel(fin.monthKey)} dibanding ${formatMonthLabel(fin.prevMonthKey)} (Asia/Jakarta)`;
    }

    document.getElementById("kpi-orders-count").textContent = fin.ordersCount;
    document.getElementById("kpi-orders-hint").textContent = `Bulan lalu: ${fin.prevOrdersCount} order`;

    document.getElementById("kpi-omzet").textContent = formatRupiah(fin.omzet);
    document.getElementById("kpi-omzet-hint").textContent = `Bulan lalu: ${formatRupiah(fin.prevOmzet)}`;

    document.getElementById("kpi-cash").textContent = formatRupiah(fin.cashReceived);
    document.getElementById("kpi-cash-hint").textContent = `Bulan lalu: ${formatRupiah(fin.prevCashReceived)}`;

    document.getElementById("kpi-unpaid").textContent = formatRupiah(fin.unpaidTotal);
    document.getElementById("kpi-unpaid-hint").textContent = `${fin.unpaidInvoicesCount} tagihan belum lunas`;

    document.getElementById("kpi-completed").textContent = fin.completedProjectsThisMonth;
    document.getElementById("kpi-completed-hint").textContent = `Selesai di ${formatMonthLabel(fin.monthKey)}`;

    // Service Breakdown Grid
    const svcGrid = document.getElementById("service-breakdown-grid");
    svcGrid.innerHTML = fin.serviceBreakdown
      .map((s) => {
        let deltaBadge = `<span class="status-tag status-tag--neutral mono-num">0%</span>`;
        if (s.deltaOmzet > 0) {
          deltaBadge = `<span class="status-tag status-tag--green mono-num">+${s.pctOmzet}%</span>`;
        } else if (s.deltaOmzet < 0) {
          deltaBadge = `<span class="status-tag status-tag--red mono-num">${s.pctOmzet}%</span>`;
        }
        return `
          <div class="service-metric-card">
            <div class="service-metric-card__head">
              <span class="service-metric-card__name">${esc(s.label)}</span>
              ${deltaBadge}
            </div>
            <div class="service-metric-card__rows">
              <div>
                <span>Order Bulan Ini</span>
                <strong>${s.current.orders}</strong>
              </div>
              <div>
                <span>Omzet Bulan Ini</span>
                <strong>${esc(formatRupiah(s.current.omzet))}</strong>
              </div>
            </div>
            <div class="service-metric-card__prev mono-num">
              Bulan lalu: ${s.previous.orders} order · ${esc(formatRupiah(s.previous.omzet))}
            </div>
          </div>`;
      })
      .join("");

    renderFinanceLedger(snap);
  }

  function renderFinanceLedger(snap) {
    const head = document.getElementById("finance-ledger-head");
    const body = document.getElementById("finance-ledger-body");
    const fin = snap.financials;

    if (state.ledgerTab === "payments") {
      head.innerHTML = `
        <tr>
          <th>Tanggal Bayar</th>
          <th>Klien &amp; No. Tagihan</th>
          <th>Metode</th>
          <th>Nominal Masuk</th>
          <th>Catatan</th>
        </tr>`;

      const payments = (state.raw?.payments || []).slice().sort((a, b) => {
        return (M.parseToMs(b.paidAt || b.createdAt) || 0) - (M.parseToMs(a.paidAt || a.createdAt) || 0);
      });

      if (!payments.length) {
        body.innerHTML = `<tr><td colspan="5" class="owner-empty-box">Belum ada data riwayat pembayaran tercatat.</td></tr>`;
        return;
      }

      body.innerHTML = payments
        .slice(0, 30)
        .map((p) => {
          return `
            <tr>
              <td class="mono-num">${esc(formatDateID(M.toJakartaDateStr(p.paidAt || p.createdAt)))}</td>
              <td>
                <strong>${esc(p.clientName || "Klien")}</strong>
                <span class="owner-table__sub mono-num">${esc(p.invoiceNumber || p.invoiceId || "—")}</span>
              </td>
              <td>${esc(p.method || "—")}</td>
              <td class="mono-num text-green"><strong>${esc(formatRupiah(p.amount))}</strong></td>
              <td>${esc(p.note || "Pembayaran termin")}</td>
            </tr>`;
        })
        .join("");
      return;
    }

    head.innerHTML = `
      <tr>
        <th>No. Tagihan &amp; Tanggal</th>
        <th>Klien &amp; Layanan</th>
        <th>Total Tagihan</th>
        <th>Sudah Dibayar</th>
        <th>Sisa Belum Lunas</th>
        <th>Aksi</th>
      </tr>`;

    const rows = state.ledgerTab === "unpaid" ? fin.unpaidInvoices : fin.activeInvoices;
    const sorted = rows.slice().sort((a, b) => (b.dateStr || "").localeCompare(a.dateStr || ""));

    if (!sorted.length) {
      const msg =
        state.ledgerTab === "unpaid"
          ? "Semua tagihan aktif saat ini sudah lunas."
          : "Belum ada data tagihan / struk digital.";
      body.innerHTML = `<tr><td colspan="6" class="owner-empty-box">${msg}</td></tr>`;
      return;
    }

    body.innerHTML = sorted
      .slice(0, 40)
      .map((inv) => {
        const svcLabel = M.SERVICE_LABELS[inv.service] || inv.service;
        const dueMeta = inv.dueDate
          ? `Tempo <span class="mono-num">${esc(formatDateID(inv.dueDate))}</span>`
          : "Tanpa jatuh tempo";
        const statusBadge = inv.isOverdue
          ? `<span class="status-tag status-tag--red">Jatuh tempo</span>`
          : inv.remaining === 0
            ? `<span class="status-tag status-tag--green">Lunas</span>`
            : `<span class="status-tag status-tag--amber">Belum Lunas</span>`;

        const payBtn =
          inv.remaining > 0
            ? `<button type="button" class="btn btn-primary btn-xs" data-pay-invoice="${esc(inv.id)}">Catat Bayar</button>`
            : "";

        return `
          <tr>
            <td>
              <strong class="mono-num">${esc(inv.invoiceNumber)}</strong>
              <span class="owner-table__sub mono-num">${esc(formatDateID(inv.dateStr))} · ${dueMeta}</span>
            </td>
            <td>
              <strong>${esc(inv.clientName)}</strong>
              <span class="owner-table__sub">${esc(svcLabel)} · ${esc(inv.serviceTitle)}</span>
            </td>
            <td class="mono-num"><strong>${esc(formatRupiah(inv.amount))}</strong></td>
            <td class="mono-num text-green">${esc(formatRupiah(inv.paidAmount))}</td>
            <td class="mono-num ${inv.remaining > 0 ? "text-red" : "text-green"}">
              <strong>${esc(formatRupiah(inv.remaining))}</strong>
              <div style="margin-top:0.2rem;">${statusBadge}</div>
            </td>
            <td>
              <div style="display:flex;gap:0.35rem;flex-wrap:wrap;">
                ${payBtn}
                <a href="admin-invoice.html" class="btn btn-outline btn-xs" style="text-decoration:none;">Struk</a>
              </div>
            </td>
          </tr>`;
      })
      .join("");
  }

  function renderAll() {
    if (!state.raw) return;
    const mergedEvents = [...(state.raw.events || []), ...(state.gcal.events || [])];
    state.snapshot = M.computeDashboardSnapshot(
      { ...state.raw, events: mergedEvents },
      { monthKey: state.activeMonth, scheduleMonth: state.scheduleMonth }
    );

    const ctxLine = document.getElementById("owner-context-line");
    if (ctxLine) {
      ctxLine.textContent = `Hari ini ${formatDateID(state.snapshot.meta.todayStr)} (Asia/Jakarta) · Bulan acuan ${formatMonthLabel(state.snapshot.meta.monthKey)}`;
    }

    renderAttentionZone(state.snapshot);
    renderProjectsZone(state.snapshot);
    renderGcalSyncBar();
    renderScheduleZone(state.snapshot);
    renderLeadsZone(state.snapshot);
    renderFinanceZone(state.snapshot);
  }

  async function syncGoogleCalendarEvents({ reloadCalendars = false } = {}) {
    const isConnected = G && (typeof G.hasActiveConnection === "function" ? G.hasActiveConnection() : G.hasAccessToken());
    if (!isConnected) return;
    const reqSeq = ++state.gcal.requestSeq;
    const targetMonth = state.scheduleMonth;
    state.gcal.loading = true;
    state.gcal.error = "";
    renderGcalSyncBar();

    try {
      if (reloadCalendars || !state.gcal.calendars.length) {
        const calendars = await G.fetchCalendarList();
        if (reqSeq !== state.gcal.requestSeq) return;
        state.gcal.calendars = calendars;
        const hasSaved = calendars.some((c) => c.id === state.gcal.selectedCalendarId);
        if (!hasSaved) {
          const primary = calendars.find((c) => c.primary) || calendars[0] || null;
          state.gcal.selectedCalendarId = primary ? primary.id : "";
          state.gcal.selectedCalendarName = primary ? primary.summary : "";
          G.saveCalendarPreference(state.gcal.selectedCalendarId, state.gcal.selectedCalendarName);
        } else {
          const chosen = calendars.find((c) => c.id === state.gcal.selectedCalendarId);
          state.gcal.selectedCalendarName = chosen ? chosen.summary : state.gcal.selectedCalendarName;
        }
      }

      if (state.gcal.selectedCalendarId) {
        const fetchedEvents = typeof G.fetchMonthEvents === "function"
          ? await G.fetchMonthEvents(state.gcal.selectedCalendarId, state.gcal.selectedCalendarName, targetMonth)
          : await G.fetchUpcomingEvents(state.gcal.selectedCalendarId, state.gcal.selectedCalendarName, M.toJakartaDateStr(Date.now()));
        if (reqSeq !== state.gcal.requestSeq) return;
        state.gcal.events = fetchedEvents;
      } else {
        state.gcal.events = [];
      }
      state.gcal.connected = true;
      state.gcal.needsReconnect = false;
    } catch (err) {
      if (reqSeq !== state.gcal.requestSeq) return;
      if (err && (err.code === "TOKEN_EXPIRED" || err.code === "TOKEN_MISSING")) {
        state.gcal.connected = false;
        state.gcal.needsReconnect = true;
        state.gcal.events = [];
      }
      state.gcal.error = err?.message || "Gagal memuat jadwal dari Google Calendar.";
    } finally {
      if (reqSeq === state.gcal.requestSeq) {
        state.gcal.loading = false;
        renderGcalSyncBar();
        if (state.raw) renderAll();
      }
    }
  }

  async function handleConnectGoogleCalendar() {
    if (!G || state.gcal.loading) return;
    state.gcal.loading = true;
    state.gcal.error = "";
    renderGcalSyncBar();

    try {
      const res = await G.connectGoogleCalendar();
      state.gcal.connected = true;
      state.gcal.needsReconnect = false;
      state.gcal.email = res.email || G.getConnectedEmail() || "";
      await syncGoogleCalendarEvents({ reloadCalendars: true });
      showToast("Google Calendar berhasil terhubung.");
    } catch (err) {
      state.gcal.loading = false;
      state.gcal.error = err?.message || "Gagal menghubungkan Google Calendar.";
      renderGcalSyncBar();
      showToast(state.gcal.error);
    }
  }

  async function handleDisconnectGoogleCalendar() {
    if (!G || state.gcal.serverAuto) return;
    state.gcal.loading = true;
    renderGcalSyncBar();
    await G.disconnectGoogleCalendar();
    state.gcal.connected = false;
    state.gcal.needsReconnect = false;
    state.gcal.loading = false;
    state.gcal.email = "";
    state.gcal.calendars = [];
    state.gcal.events = [];
    state.gcal.error = "";
    renderAll();
    showToast("Koneksi Google Calendar diputuskan.");
  }

  async function refreshData() {
    const refreshBtn = document.getElementById("btn-owner-refresh");
    if (refreshBtn) {
      refreshBtn.disabled = true;
      refreshBtn.textContent = "Memuat...";
    }
    try {
      const { data, errors } = await D.fetchAllOwnerData();
      state.raw = data;
      renderContextBanner(errors);
      renderAll();
      const isConnected = G && (typeof G.hasActiveConnection === "function" ? G.hasActiveConnection() : G.hasAccessToken());
      if (isConnected) {
        await syncGoogleCalendarEvents({ reloadCalendars: false });
      }
    } catch (err) {
      showToast(err?.message || "Gagal memuat data Dashboard Owner.");
    } finally {
      if (refreshBtn) {
        refreshBtn.disabled = false;
        refreshBtn.textContent = "Muat Ulang";
      }
    }
  }

  /* ========================================================================
     MODALS & FORMS
     ======================================================================== */

  function openProjectModal(projectId = null) {
    const form = document.getElementById("form-project");
    form.reset();

    const picker = document.getElementById("prj-school-picker");
    const schools = (state.raw?.schools || []).slice().sort((a, b) => (a.school || "").localeCompare(b.school || "", "id"));
    picker.innerHTML =
      `<option value="__custom__">Proyek Studio / Photo Booth (Non-Sekolah)</option>` +
      schools.map((s) => `<option value="${esc(s.id)}">${esc(s.school)} (${esc(s.level || "Sekolah")})</option>`).join("");

    const existing = projectId ? state.snapshot?.projects.list.find((p) => p.id === projectId) : null;
    const completedWrap = document.getElementById("prj-completed-wrap");

    if (existing) {
      document.getElementById("modal-project-title").textContent = "Atur Target & Detail Proyek";
      document.getElementById("prj-id").value = existing.projectDocId || existing.id || "";
      document.getElementById("prj-school-id").value = existing.schoolId || "";
      document.getElementById("prj-service").value = existing.service || "studio";
      document.getElementById("prj-client-name").value = existing.clientName || "";
      document.getElementById("prj-pic").value = existing.pic || "";
      document.getElementById("prj-target-date").value = existing.targetDate || "";
      document.getElementById("prj-completed").checked = Boolean(existing.completed);

      if (existing.schoolId) {
        picker.value = existing.schoolId;
        picker.disabled = true;
        document.getElementById("prj-service").disabled = true;
        completedWrap.style.display = "none";
      } else {
        picker.value = "__custom__";
        picker.disabled = true;
        document.getElementById("prj-service").disabled = false;
        completedWrap.style.display = "block";
      }
    } else {
      document.getElementById("modal-project-title").textContent = "Atur Target Sekolah / Tambah Proyek";
      document.getElementById("prj-id").value = "";
      document.getElementById("prj-school-id").value = "";
      picker.disabled = false;
      picker.value = "__custom__";
      document.getElementById("prj-service").disabled = false;
      document.getElementById("prj-service").value = "studio";
      completedWrap.style.display = "block";
    }

    openModal("modal-project");
  }

  function updateConflictPreview() {
    const previewEl = document.getElementById("evt-conflict-preview");
    if (!previewEl) return;

    const editingId = document.getElementById("evt-id").value;
    const dateVal = document.getElementById("evt-date").value;
    const timeVal = document.getElementById("evt-time").value || "09:00";
    const durationVal = Number(document.getElementById("evt-duration").value) || 120;
    const teamRaw = document.getElementById("evt-team").value;
    const teamList = M.parseTeamMembers(teamRaw);

    if (!dateVal || !teamList.length) {
      previewEl.style.display = "none";
      previewEl.innerHTML = "";
      return;
    }

    const startAt = `${dateVal}T${timeVal}`;
    const candidate = {
      id: editingId || "__draft__",
      title: document.getElementById("evt-title").value.trim() || "Jadwal Baru",
      startAt,
      durationMinutes: durationVal,
      team: teamList,
    };

    const existing = [
      ...(state.raw?.events || []).filter((e) => e && e.id !== editingId),
      ...(state.gcal.events || []),
    ];
    const targetMonthKey = M.toJakartaMonthKey(startAt);
    const simulated = M.buildScheduleForMonth(
      [...existing, candidate],
      targetMonthKey,
      M.toJakartaDateStr(startAt)
    );
    const draft = simulated.find((e) => e.id === candidate.id);

    if (draft && draft.conflicts.length) {
      previewEl.className = "schedule-conflict-note";
      previewEl.style.display = "block";
      previewEl.innerHTML = draft.conflicts
        .map((c) =>
          c.kind === "time"
            ? `Peringatan Bentrok Jam: beririsan dengan "${esc(c.otherTitle)}" (${esc(c.otherTimeStr)})`
            : `Peringatan Bentrok Tim: ${esc((c.members || []).join(", "))} bentrok dengan "${esc(c.otherTitle)}" (${esc(c.otherTimeStr)})`
        )
        .join("; ");
    } else {
      previewEl.style.display = "none";
      previewEl.innerHTML = "";
    }
  }

  function openEventModal(eventId = null) {
    const form = document.getElementById("form-event");
    form.reset();
    const existing = eventId ? (state.raw?.events || []).find((e) => e.id === eventId) : null;

    if (existing) {
      document.getElementById("modal-event-title").textContent = "Edit Jadwal";
      document.getElementById("evt-id").value = existing.id;
      document.getElementById("evt-title").value = existing.title || "";
      document.getElementById("evt-service").value = M.normalizeService(existing.service);
      document.getElementById("evt-type").value = existing.type === "acara" ? "acara" : "pemotretan";
      document.getElementById("evt-date").value = M.toJakartaDateStr(existing.startAt) || M.toJakartaDateStr(Date.now());
      document.getElementById("evt-time").value = M.toJakartaTimeStr(existing.startAt) || "09:00";
      document.getElementById("evt-duration").value = existing.durationMinutes || 120;
      document.getElementById("evt-location").value = existing.location || "";
      document.getElementById("evt-team").value = M.parseTeamMembers(existing.team).join(", ");
      document.getElementById("evt-notes").value = existing.notes || "";
    } else {
      const currentMonth = M.toJakartaMonthKey(Date.now());
      const defaultDate =
        state.scheduleMonth && state.scheduleMonth !== currentMonth
          ? `${state.scheduleMonth}-01`
          : M.toJakartaDateStr(Date.now());
      document.getElementById("modal-event-title").textContent = "Tambah Jadwal Pemotretan / Acara";
      document.getElementById("evt-id").value = "";
      document.getElementById("evt-date").value = defaultDate;
      document.getElementById("evt-time").value = "09:00";
      document.getElementById("evt-duration").value = 120;
    }

    updateConflictPreview();
    openModal("modal-event");
  }

  function openLeadModal(leadId = null) {
    const form = document.getElementById("form-lead");
    form.reset();
    const existing = leadId ? (state.raw?.leads || []).find((l) => l.id === leadId) : null;

    if (existing) {
      document.getElementById("modal-lead-title").textContent = "Edit Calon Klien";
      document.getElementById("lead-id").value = existing.id;
      document.getElementById("lead-name").value = existing.name || "";
      document.getElementById("lead-service").value = M.normalizeService(existing.service);
      document.getElementById("lead-status").value = existing.status || "tanya";
      document.getElementById("lead-contact").value = existing.contact || "";
      document.getElementById("lead-notes").value = existing.notes || "";
    } else {
      document.getElementById("modal-lead-title").textContent = "Tambah Calon Klien";
      document.getElementById("lead-id").value = "";
      document.getElementById("lead-status").value = "tanya";
    }
    openModal("modal-lead");
  }

  function openOrderModal() {
    const form = document.getElementById("form-order");
    form.reset();
    const today = M.toJakartaDateStr(Date.now());
    document.getElementById("ord-date").value = today;
    document.getElementById("ord-due-date").value = M.addDaysToDateStr(today, 14);
    document.getElementById("ord-create-invoice").checked = true;
    openModal("modal-order");
  }

  function updatePaymentSummaryBox() {
    const invId = document.getElementById("pay-invoice-id").value;
    const summaryEl = document.getElementById("pay-invoice-summary");
    const inv = state.snapshot?.financials.unpaidInvoices.find((i) => i.id === invId);
    if (!inv) {
      summaryEl.textContent = "Tidak ada tagihan belum lunas yang dipilih.";
      return;
    }
    summaryEl.innerHTML = `
      <strong>${esc(inv.clientName)}</strong> (<span class="mono-num">${esc(inv.invoiceNumber)}</span>)<br/>
      Total: <span class="mono-num">${esc(formatRupiah(inv.amount))}</span> ·
      Sudah Bayar: <span class="mono-num text-green">${esc(formatRupiah(inv.paidAmount))}</span> ·
      Sisa Tagihan: <strong class="mono-num text-red">${esc(formatRupiah(inv.remaining))}</strong>
    `;
  }

  function openPaymentModal(preselectedInvoiceId = null) {
    const unpaid = state.snapshot?.financials.unpaidInvoices || [];
    if (!unpaid.length) {
      showToast("Semua tagihan aktif sudah lunas.");
      return;
    }

    const select = document.getElementById("pay-invoice-id");
    select.innerHTML = unpaid
      .map(
        (inv) =>
          `<option value="${esc(inv.id)}">${esc(inv.clientName)} — ${esc(inv.invoiceNumber)} (Sisa ${esc(formatRupiah(inv.remaining))})</option>`
      )
      .join("");

    if (preselectedInvoiceId && unpaid.some((i) => i.id === preselectedInvoiceId)) {
      select.value = preselectedInvoiceId;
    }

    const activeInv = unpaid.find((i) => i.id === select.value) || unpaid[0];
    document.getElementById("pay-date").value = M.toJakartaDateStr(Date.now());
    document.getElementById("pay-amount").value = activeInv ? activeInv.remaining : "";
    document.getElementById("pay-note").value = "";
    updatePaymentSummaryBox();
    openModal("modal-payment");
  }

  /* ========================================================================
     EVENT BINDINGS
     ======================================================================== */

  function bindUiEvents() {
    setupModalCloseHandlers();

    document.getElementById("btn-owner-logout")?.addEventListener("click", () => {
      A.signOutTo("owner-login.html");
    });
    document.getElementById("btn-denied-logout")?.addEventListener("click", () => {
      A.signOutTo("owner-login.html");
    });

    document.getElementById("btn-owner-refresh")?.addEventListener("click", refreshData);

    const monthPicker = document.getElementById("owner-month-picker");
    if (monthPicker) {
      monthPicker.value = state.activeMonth;
      monthPicker.addEventListener("change", () => {
        if (monthPicker.value) {
          state.activeMonth = monthPicker.value;
          renderAll();
        }
      });
    }

    function applyScheduleMonth(nextMonth) {
      if (!nextMonth || !/^\d{4}-\d{2}$/.test(nextMonth) || nextMonth === state.scheduleMonth) return;
      state.scheduleMonth = nextMonth;
      const pickerEl = document.getElementById("schedule-month-picker");
      if (pickerEl && pickerEl.value !== nextMonth) {
        pickerEl.value = nextMonth;
      }
      const isConnected = G && (typeof G.hasActiveConnection === "function" ? G.hasActiveConnection() : G.hasAccessToken());
      if (isConnected) {
        state.gcal.events = [];
        renderAll();
        syncGoogleCalendarEvents({ reloadCalendars: false });
      } else {
        renderAll();
      }
    }

    const scheduleMonthPicker = document.getElementById("schedule-month-picker");
    if (scheduleMonthPicker) {
      scheduleMonthPicker.value = state.scheduleMonth;
      scheduleMonthPicker.addEventListener("change", () => {
        applyScheduleMonth(scheduleMonthPicker.value);
      });
    }

    document.getElementById("btn-schedule-prev-month")?.addEventListener("click", () => {
      applyScheduleMonth(M.getPrevMonthKey(state.scheduleMonth));
    });

    document.getElementById("btn-schedule-next-month")?.addEventListener("click", () => {
      applyScheduleMonth(M.getNextMonthKey(state.scheduleMonth));
    });

    // Quick-action & inline buttons
    document.getElementById("btn-open-project-modal")?.addEventListener("click", () => openProjectModal(null));
    document.getElementById("btn-open-event-modal")?.addEventListener("click", () => openEventModal(null));
    document.getElementById("btn-inline-add-event")?.addEventListener("click", () => openEventModal(null));
    document.getElementById("btn-open-lead-modal")?.addEventListener("click", () => openLeadModal(null));
    document.getElementById("btn-inline-add-lead")?.addEventListener("click", () => openLeadModal(null));
    document.getElementById("btn-open-order-modal")?.addEventListener("click", openOrderModal);
    document.getElementById("btn-inline-add-order")?.addEventListener("click", openOrderModal);
    document.getElementById("btn-open-payment-modal")?.addEventListener("click", () => openPaymentModal(null));
    document.getElementById("btn-inline-add-payment")?.addEventListener("click", () => openPaymentModal(null));

    // Google Calendar Sync Bar actions
    const gcalBar = document.getElementById("gcal-sync-bar");
    gcalBar?.addEventListener("click", (e) => {
      if (e.target.closest("#btn-gcal-connect")) {
        handleConnectGoogleCalendar();
      } else if (e.target.closest("#btn-gcal-sync")) {
        syncGoogleCalendarEvents({ reloadCalendars: true });
      } else if (e.target.closest("#btn-gcal-disconnect")) {
        handleDisconnectGoogleCalendar();
      }
    });
    gcalBar?.addEventListener("change", (e) => {
      const sel = e.target.closest("#gcal-calendar-select");
      if (!sel || !G) return;
      const calId = sel.value;
      const chosen = state.gcal.calendars.find((c) => c.id === calId);
      state.gcal.selectedCalendarId = calId;
      state.gcal.selectedCalendarName = chosen ? chosen.summary : "";
      G.saveCalendarPreference(state.gcal.selectedCalendarId, state.gcal.selectedCalendarName);
      syncGoogleCalendarEvents({ reloadCalendars: false });
    });

    // Stage & service filters
    document.getElementById("project-stage-filters")?.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-stage-filter]");
      if (!btn) return;
      document.querySelectorAll("#project-stage-filters .owner-tab-btn").forEach((b) => b.classList.remove("is-active"));
      btn.classList.add("is-active");
      state.stageFilter = btn.dataset.stageFilter;
      if (state.snapshot) renderProjectsZone(state.snapshot);
    });

    document.getElementById("project-service-filter")?.addEventListener("change", (e) => {
      state.serviceFilter = e.target.value;
      if (state.snapshot) renderProjectsZone(state.snapshot);
    });

    const completeAllYearbooksBtn = document.getElementById("btn-complete-all-yearbooks");
    completeAllYearbooksBtn?.addEventListener("click", () => {
      if (completeAllYearbooksBtn.disabled) return;
      openConfirm(
        "Tandai Semua Buku Tahunan Selesai?",
        "Semua proyek buku tahunan (Yearbook) yang belum selesai akan diatur ke Tahap 6/6 dengan status Selesai.",
        async () => {
          if (!window.ZadaData || typeof window.ZadaData.markAllYearbooksCompleted !== "function") {
            throw new Error("Fungsi pembaruan massal Yearbook tidak tersedia.");
          }
          const originalLabel = completeAllYearbooksBtn.textContent;
          completeAllYearbooksBtn.disabled = true;
          completeAllYearbooksBtn.textContent = "Memperbarui...";
          try {
            const res = await window.ZadaData.markAllYearbooksCompleted({
              onProgress: ({ processed, total }) => {
                completeAllYearbooksBtn.textContent = `Memperbarui ${processed}/${total}...`;
              },
            });
            await refreshData();
            const totalChanged = res.updated + res.standaloneUpdated;
            if (res.failed.length > 0) {
              showToast(`${totalChanged} buku tahunan selesai, ${res.failed.length} gagal diperbarui.`);
            } else if (totalChanged === 0) {
              showToast("Semua proyek buku tahunan sudah berstatus Selesai.");
            } else {
              showToast(`${totalChanged} proyek buku tahunan berhasil ditandai Selesai.`);
            }
          } finally {
            completeAllYearbooksBtn.disabled = false;
            completeAllYearbooksBtn.textContent = originalLabel;
          }
        },
        { confirmText: "Ya, Tandai Selesai", variant: "primary" }
      );
    });

    // Finance ledger tabs
    document.getElementById("finance-ledger-tabs")?.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-ledger-tab]");
      if (!btn) return;
      document.querySelectorAll("#finance-ledger-tabs .owner-tab-btn").forEach((b) => b.classList.remove("is-active"));
      btn.classList.add("is-active");
      state.ledgerTab = btn.dataset.ledgerTab;
      if (state.snapshot) renderFinanceLedger(state.snapshot);
    });

    // Delegated action clicks inside dashboard
    document.getElementById("owner-dashboard-shell")?.addEventListener("click", async (e) => {
      const editProjBtn = e.target.closest("[data-edit-project]");
      if (editProjBtn) {
        openProjectModal(editProjBtn.dataset.editProject);
        return;
      }

      const toggleCompBtn = e.target.closest("[data-toggle-complete]");
      if (toggleCompBtn) {
        const id = toggleCompBtn.dataset.toggleComplete;
        const nextVal = toggleCompBtn.dataset.nextComplete === "true";
        try {
          await D.toggleProjectCompletion(id, nextVal);
          showToast(nextVal ? "Proyek ditandai selesai." : "Proyek dibuka kembali.");
          await refreshData();
        } catch (err) {
          showToast(err?.message || "Gagal memperbarui status proyek.");
        }
        return;
      }

      const editEvtBtn = e.target.closest("[data-edit-event]");
      if (editEvtBtn) {
        openEventModal(editEvtBtn.dataset.editEvent);
        return;
      }

      const delEvtBtn = e.target.closest("[data-del-event]");
      if (delEvtBtn) {
        const evtId = delEvtBtn.dataset.delEvent;
        openConfirm("Hapus Jadwal?", "Jadwal ini akan dihapus permanen dari kalender tim.", async () => {
          await D.deleteEvent(evtId);
          showToast("Jadwal dihapus.");
          await refreshData();
        });
        return;
      }

      const editLeadBtn = e.target.closest("[data-edit-lead]");
      if (editLeadBtn) {
        openLeadModal(editLeadBtn.dataset.editLead);
        return;
      }

      const delLeadBtn = e.target.closest("[data-del-lead]");
      if (delLeadBtn) {
        const leadId = delLeadBtn.dataset.delLead;
        openConfirm("Hapus Calon Klien?", "Data calon klien akan dihapus dari daftar pipeline.", async () => {
          await D.deleteLead(leadId);
          showToast("Calon klien dihapus.");
          await refreshData();
        });
        return;
      }

      const payBtn = e.target.closest("[data-pay-invoice]");
      if (payBtn) {
        openPaymentModal(payBtn.dataset.payInvoice);
      }
    });

    // Inline lead status selector
    document.getElementById("leads-list")?.addEventListener("change", async (e) => {
      const sel = e.target.closest("[data-lead-status-select]");
      if (!sel) return;
      try {
        await D.updateLeadStatus(sel.dataset.leadStatusSelect, sel.value);
        showToast("Status calon klien diperbarui.");
        await refreshData();
      } catch (err) {
        showToast(err?.message || "Gagal memperbarui status calon klien.");
      }
    });

    // School picker inside Project Modal
    document.getElementById("prj-school-picker")?.addEventListener("change", (e) => {
      const val = e.target.value;
      const completedWrap = document.getElementById("prj-completed-wrap");
      if (val && val !== "__custom__") {
        const school = (state.raw?.schools || []).find((s) => s.id === val);
        const existingProj = state.snapshot?.projects.list.find((p) => p.schoolId === val);
        document.getElementById("prj-school-id").value = val;
        document.getElementById("prj-service").value = "yearbook";
        document.getElementById("prj-service").disabled = true;
        document.getElementById("prj-client-name").value = school ? school.school : "";
        document.getElementById("prj-pic").value = existingProj?.pic || school?.progress?.pic || "";
        document.getElementById("prj-target-date").value = existingProj?.targetDate || "";
        document.getElementById("prj-id").value = existingProj?.projectDocId || "";
        completedWrap.style.display = "none";
      } else {
        document.getElementById("prj-school-id").value = "";
        document.getElementById("prj-service").disabled = false;
        document.getElementById("prj-id").value = "";
        completedWrap.style.display = "block";
      }
    });

    // Live conflict detection in Event Modal
    ["evt-date", "evt-time", "evt-duration", "evt-team", "evt-title"].forEach((id) => {
      document.getElementById(id)?.addEventListener("input", updateConflictPreview);
      document.getElementById(id)?.addEventListener("change", updateConflictPreview);
    });

    // Payment invoice change & quick full-pay button
    document.getElementById("pay-invoice-id")?.addEventListener("change", () => {
      const invId = document.getElementById("pay-invoice-id").value;
      const inv = state.snapshot?.financials.unpaidInvoices.find((i) => i.id === invId);
      if (inv) {
        document.getElementById("pay-amount").value = inv.remaining;
      }
      updatePaymentSummaryBox();
    });

    document.getElementById("btn-pay-full")?.addEventListener("click", () => {
      const invId = document.getElementById("pay-invoice-id").value;
      const inv = state.snapshot?.financials.unpaidInvoices.find((i) => i.id === invId);
      if (inv) {
        document.getElementById("pay-amount").value = inv.remaining;
      }
    });

    // Form Submissions
    document.getElementById("form-project")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = document.getElementById("btn-save-project");
      btn.disabled = true;
      try {
        await D.saveProjectTarget({
          id: document.getElementById("prj-id").value || null,
          schoolId: document.getElementById("prj-school-id").value || null,
          service: document.getElementById("prj-service").value,
          clientName: document.getElementById("prj-client-name").value,
          pic: document.getElementById("prj-pic").value,
          targetDate: document.getElementById("prj-target-date").value,
          completed: document.getElementById("prj-completed").checked,
        });
        closeModal("modal-project");
        showToast("Data proyek & target selesai tersimpan.");
        await refreshData();
      } catch (err) {
        showToast(err?.message || "Gagal menyimpan proyek.");
      } finally {
        btn.disabled = false;
      }
    });

    document.getElementById("form-event")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = document.getElementById("btn-save-event");
      btn.disabled = true;
      try {
        const dateVal = document.getElementById("evt-date").value;
        const timeVal = document.getElementById("evt-time").value || "09:00";
        await D.saveEvent({
          id: document.getElementById("evt-id").value || null,
          title: document.getElementById("evt-title").value,
          service: document.getElementById("evt-service").value,
          type: document.getElementById("evt-type").value,
          startAt: `${dateVal}T${timeVal}`,
          durationMinutes: Number(document.getElementById("evt-duration").value) || 120,
          location: document.getElementById("evt-location").value,
          team: document.getElementById("evt-team").value,
          notes: document.getElementById("evt-notes").value,
        });
        closeModal("modal-event");
        showToast("Jadwal tersimpan.");
        await refreshData();
      } catch (err) {
        showToast(err?.message || "Gagal menyimpan jadwal.");
      } finally {
        btn.disabled = false;
      }
    });

    document.getElementById("form-lead")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = document.getElementById("btn-save-lead");
      btn.disabled = true;
      try {
        await D.saveLead({
          id: document.getElementById("lead-id").value || null,
          name: document.getElementById("lead-name").value,
          service: document.getElementById("lead-service").value,
          status: document.getElementById("lead-status").value,
          contact: document.getElementById("lead-contact").value,
          notes: document.getElementById("lead-notes").value,
        });
        closeModal("modal-lead");
        showToast("Data calon klien tersimpan.");
        await refreshData();
      } catch (err) {
        showToast(err?.message || "Gagal menyimpan calon klien.");
      } finally {
        btn.disabled = false;
      }
    });

    document.getElementById("form-order")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = document.getElementById("btn-save-order");
      btn.disabled = true;
      try {
        await D.saveOrderAndInvoice({
          service: document.getElementById("ord-service").value,
          orderDate: document.getElementById("ord-date").value,
          dueDate: document.getElementById("ord-due-date").value || null,
          clientName: document.getElementById("ord-client-name").value,
          clientPhone: document.getElementById("ord-client-phone").value,
          serviceTitle: document.getElementById("ord-service-title").value,
          total: Number(document.getElementById("ord-total").value) || 0,
          initialPaid: Number(document.getElementById("ord-initial-paid").value) || 0,
          paymentMethod: document.getElementById("ord-method").value,
          createInvoice: document.getElementById("ord-create-invoice").checked,
          servedBy: state.authInfo?.displayName || "Owner",
        });
        closeModal("modal-order");
        showToast("Order & tagihan tersimpan.");
        await refreshData();
      } catch (err) {
        showToast(err?.message || "Gagal menyimpan order.");
      } finally {
        btn.disabled = false;
      }
    });

    document.getElementById("form-payment")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = document.getElementById("btn-save-payment");
      btn.disabled = true;
      try {
        await D.recordPaymentTransaction({
          invoiceId: document.getElementById("pay-invoice-id").value,
          amount: Number(document.getElementById("pay-amount").value) || 0,
          paidAt: document.getElementById("pay-date").value,
          method: document.getElementById("pay-method").value,
          note: document.getElementById("pay-note").value,
          recordedBy: state.authInfo?.displayName || "Owner",
        });
        closeModal("modal-payment");
        showToast("Pembayaran berhasil dicatat secara atomik.");
        await refreshData();
      } catch (err) {
        showToast(err?.message || "Gagal mencatat pembayaran.");
      } finally {
        btn.disabled = false;
      }
    });

    document.getElementById("btn-confirm-proceed")?.addEventListener("click", async () => {
      const fn = state.confirmAction;
      closeModal("modal-confirm");
      state.confirmAction = null;
      if (typeof fn === "function") {
        try {
          await fn();
        } catch (err) {
          showToast(err?.message || "Operasi gagal.");
        }
      }
    });
  }

  /* ========================================================================
     BOOTSTRAP AUTH GUARD
     ======================================================================== */

  document.addEventListener("DOMContentLoaded", () => {
    bindUiEvents();

    const loadingGate = document.getElementById("owner-loading-gate");
    const deniedGate = document.getElementById("owner-denied-gate");
    const shell = document.getElementById("owner-dashboard-shell");
    const headerControls = document.getElementById("owner-header-controls");

    A.watchOwnerAuth({
      onUnauthenticated: () => {
        window.location.href = "owner-login.html";
      },
      onUnauthorized: (res) => {
        loadingGate.style.display = "none";
        shell.style.display = "none";
        headerControls.style.display = "none";
        deniedGate.style.display = "block";
        document.getElementById("owner-denied-msg").textContent =
          res?.message || "Akun Anda belum memiliki wewenang akses untuk Dashboard Owner ZADA Studio.";
        const accountBox = document.getElementById("denied-account-box");
        if (accountBox) {
          if (res?.email) {
            accountBox.innerHTML = `Akun aktif saat ini: <strong>${esc(res.email)}</strong>`;
            accountBox.style.display = "block";
          } else {
            accountBox.style.display = "none";
          }
        }
      },
      onAuthorized: (authInfo) => {
        state.authInfo = authInfo;
        loadingGate.style.display = "none";
        deniedGate.style.display = "none";
        shell.style.display = "block";
        headerControls.style.display = "flex";
        const roleEl = document.getElementById("owner-role-badge");
        if (roleEl) {
          roleEl.innerHTML = `Peran: <strong>${esc(authInfo.role)}</strong>`;
        }
        if (G) {
          (async () => {
            if (typeof G.checkServerCalendarConfig === "function") {
              const serverCfg = await G.checkServerCalendarConfig();
              if (serverCfg && serverCfg.configured) {
                state.gcal.serverAuto = true;
                state.gcal.serverMode = serverCfg.mode || "service-account";
                state.gcal.connected = true;
                state.gcal.needsReconnect = false;
                state.gcal.calendars = serverCfg.calendars || [];
                const hasSaved = state.gcal.calendars.some((c) => c.id === state.gcal.selectedCalendarId);
                if (!hasSaved) {
                  const primary = state.gcal.calendars.find((c) => c.primary) || state.gcal.calendars[0] || null;
                  state.gcal.selectedCalendarId = primary ? primary.id : "";
                  state.gcal.selectedCalendarName = primary ? primary.summary : "";
                  G.saveCalendarPreference(state.gcal.selectedCalendarId, state.gcal.selectedCalendarName);
                } else {
                  const chosen = state.gcal.calendars.find((c) => c.id === state.gcal.selectedCalendarId);
                  state.gcal.selectedCalendarName = chosen ? chosen.summary : state.gcal.selectedCalendarName;
                }
                renderGcalSyncBar();
                await syncGoogleCalendarEvents({ reloadCalendars: false });
                return;
              }
            }

            if (typeof G.initCalendarAuth === "function") {
              G.initCalendarAuth((gcalStatus) => {
                state.gcal.serverAuto = false;
                state.gcal.connected = Boolean(gcalStatus.connected);
                state.gcal.needsReconnect = Boolean(gcalStatus.needsReconnect);
                state.gcal.email = gcalStatus.email || "";
                if (!state.gcal.connected) {
                  state.gcal.events = [];
                }
                renderGcalSyncBar();
                if (state.raw) renderAll();
              });
            }
          })();
        }
        refreshData();
      },
    });
  });
})();
