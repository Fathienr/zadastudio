/* ==========================================================================
   ZADA Studio Owner Dashboard — Pure Metrics & Asia/Jakarta Engine
   No DOM or Firestore side effects; safe to unit-test in Node and reuse in UI.
   ========================================================================== */
(function initOwnerMetrics(root) {
  "use strict";

  const JAKARTA_OFFSET_MS = 7 * 60 * 60 * 1000; // UTC+7 (Asia/Jakarta, no DST)
  const DAY_MS = 24 * 60 * 60 * 1000;

  const SERVICE_LABELS = {
    studio: "Foto Studio",
    photobooth: "Photo Booth",
    yearbook: "Yearbook",
    custom: "Layanan Lain",
  };

  const STAGE_TITLES = {
    1: "Konsep & Konsultasi",
    2: "Produksi",
    3: "Revisi",
    4: "Publikasi Flipbook",
    5: "Publikasi Cetakan",
    6: "Pengarsipan",
  };

  const LEAD_STATUSES = ["tanya", "ditawari", "deal", "batal"];

  function pad2(n) {
    return String(n).padStart(2, "0");
  }

  /**
   * Parse Firestore Timestamp, Date, ISO string, YYYY-MM-DD, or naive WIB datetime
   * into UTC epoch milliseconds. Date-only strings & naive YYYY-MM-DDTHH:mm strings
   * are interpreted strictly as Asia/Jakarta wall time (UTC+7).
   */
  function parseToMs(val) {
    if (val === null || val === undefined || val === "") return null;
    if (typeof val === "number") {
      return Number.isFinite(val) ? val : null;
    }
    if (val instanceof Date) {
      const t = val.getTime();
      return Number.isFinite(t) ? t : null;
    }
    if (typeof val === "object") {
      if (typeof val.toDate === "function") {
        const d = val.toDate();
        const t = d instanceof Date ? d.getTime() : NaN;
        return Number.isFinite(t) ? t : null;
      }
      if (typeof val.seconds === "number") {
        return val.seconds * 1000 + Math.floor((val.nanoseconds || 0) / 1e6);
      }
    }
    const str = String(val).trim();
    if (!str) return null;

    // Date-only: YYYY-MM-DD -> 00:00:00 Asia/Jakarta
    let m = str.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (m) {
      const y = Number(m[1]);
      const mo = Number(m[2]);
      const d = Number(m[3]);
      return Date.UTC(y, mo - 1, d, 0, 0, 0) - JAKARTA_OFFSET_MS;
    }

    // Naive datetime without timezone suffix: YYYY-MM-DD[T ]HH:mm(:ss)?
    m = str.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/);
    if (m) {
      const y = Number(m[1]);
      const mo = Number(m[2]);
      const d = Number(m[3]);
      const hh = Number(m[4]);
      const mm = Number(m[5]);
      const ss = Number(m[6] || 0);
      return Date.UTC(y, mo - 1, d, hh, mm, ss) - JAKARTA_OFFSET_MS;
    }

    const parsed = Date.parse(str);
    return Number.isFinite(parsed) ? parsed : null;
  }

  function toJakartaParts(val) {
    const ms = parseToMs(val);
    if (ms === null) return null;
    const jkt = new Date(ms + JAKARTA_OFFSET_MS);
    return {
      ms,
      year: jkt.getUTCFullYear(),
      month: jkt.getUTCMonth() + 1,
      day: jkt.getUTCDate(),
      hours: jkt.getUTCHours(),
      minutes: jkt.getUTCMinutes(),
      seconds: jkt.getUTCSeconds(),
    };
  }

  function toJakartaDateStr(val) {
    const p = toJakartaParts(val);
    if (!p) return null;
    return `${p.year}-${pad2(p.month)}-${pad2(p.day)}`;
  }

  function toJakartaMonthKey(val) {
    const p = toJakartaParts(val);
    if (!p) return null;
    return `${p.year}-${pad2(p.month)}`;
  }

  function toJakartaTimeStr(val) {
    const p = toJakartaParts(val);
    if (!p) return "";
    return `${pad2(p.hours)}:${pad2(p.minutes)}`;
  }

  function hasExplicitClockTime(rawVal) {
    if (typeof rawVal === "string") {
      return /\d{2}:\d{2}/.test(rawVal);
    }
    const p = toJakartaParts(rawVal);
    if (!p) return false;
    return p.hours !== 0 || p.minutes !== 0;
  }

  function dateStrToUtcMidnight(dateStr) {
    const m = String(dateStr || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return null;
    return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  }

  function addDaysToDateStr(dateStr, days) {
    const base = dateStrToUtcMidnight(dateStr);
    if (base === null) return null;
    const d = new Date(base + days * DAY_MS);
    return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
  }

  /**
   * Returns (toDateStr - fromDateStr) in whole calendar days.
   * Positive if toDateStr is later than fromDateStr.
   */
  function diffDaysDateStr(fromDateStr, toDateStr) {
    const a = dateStrToUtcMidnight(fromDateStr);
    const b = dateStrToUtcMidnight(toDateStr);
    if (a === null || b === null) return null;
    return Math.round((b - a) / DAY_MS);
  }

  function getPrevMonthKey(monthKey) {
    const m = String(monthKey || "").match(/^(\d{4})-(\d{2})$/);
    if (!m) return null;
    let y = Number(m[1]);
    let mo = Number(m[2]) - 1;
    if (mo < 1) {
      mo = 12;
      y -= 1;
    }
    return `${y}-${pad2(mo)}`;
  }

  function getNextMonthKey(monthKey) {
    const m = String(monthKey || "").match(/^(\d{4})-(\d{2})$/);
    if (!m) return null;
    let y = Number(m[1]);
    let mo = Number(m[2]) + 1;
    if (mo > 12) {
      mo = 1;
      y += 1;
    }
    return `${y}-${pad2(mo)}`;
  }

  function normalizeService(raw) {
    const s = String(raw || "").trim().toLowerCase();
    if (!s) return "studio";
    if (s.includes("photobooth") || s.includes("photo booth") || s === "pb") return "photobooth";
    if (s.includes("yearbook") || s.includes("buku tahunan") || s === "yb") return "yearbook";
    if (s === "custom") return "custom";
    return "studio";
  }

  function parseTeamMembers(teamInput) {
    if (Array.isArray(teamInput)) {
      return teamInput.map((x) => String(x || "").trim()).filter(Boolean);
    }
    if (typeof teamInput === "string") {
      return teamInput
        .split(/[,;/+&]+/)
        .map((x) => x.trim())
        .filter(Boolean);
    }
    return [];
  }

  function buildProjectsList(schools = [], projects = [], todayStr) {
    const result = [];
    const matchedSchoolProjectIds = new Set();

    // Index projects by schoolId (and fallback project id "school_<schoolId>")
    const projectBySchoolId = new Map();
    projects.forEach((p) => {
      if (!p) return;
      if (p.schoolId) {
        projectBySchoolId.set(String(p.schoolId), p);
      }
    });

    // 1. Merge schools with single source of truth for stage & completed
    schools.forEach((school) => {
      if (!school || !school.id) return;
      const linkedProj =
        projectBySchoolId.get(String(school.id)) ||
        projects.find((p) => p && p.id === `school_${school.id}`) ||
        null;
      if (linkedProj && linkedProj.id) {
        matchedSchoolProjectIds.add(linkedProj.id);
      }

      const prog = school.progress || null;
      const stage = Number(prog?.currentStage || linkedProj?.stage || 1);
      const completed = Boolean(prog ? prog.completed : linkedProj?.completed);
      const targetDate = toJakartaDateStr(linkedProj?.targetDate || prog?.targetDate || null);
      const completedAtRaw =
        linkedProj?.completedAt || (completed ? prog?.updatedAt || linkedProj?.updatedAt || null : null);
      const completedAtStr = completed ? toJakartaDateStr(completedAtRaw) : null;

      const diffTarget = targetDate ? diffDaysDateStr(todayStr, targetDate) : null;
      const isOverdue = Boolean(!completed && targetDate && diffTarget < 0);
      const isDueThisWeek = Boolean(!completed && targetDate && diffTarget >= 0 && diffTarget <= 7);

      result.push({
        id: linkedProj?.id || `school_${school.id}`,
        projectDocId: linkedProj?.id || null,
        isSchoolYearbook: true,
        schoolId: school.id,
        service: "yearbook",
        clientName: school.school || linkedProj?.clientName || "Sekolah",
        level: school.level || "",
        editionsCount: Number(school.editionCount || (school.editions ? school.editions.length : 0) || 0),
        stage: Math.min(6, Math.max(1, stage)),
        stageTitle: STAGE_TITLES[Math.min(6, Math.max(1, stage))] || `Tahap ${stage}`,
        pic: prog?.pic || linkedProj?.pic || "",
        statusBadge: prog?.statusBadge || "Lancar",
        printOrdered: Boolean(prog?.printOrdered),
        hasPassword: Boolean(school.hasPassword),
        targetDate,
        completed,
        completedAt: completedAtRaw,
        completedAtDateStr: completedAtStr,
        completedAtMonthKey: completed ? toJakartaMonthKey(completedAtRaw) : null,
        daysDelta: diffTarget,
        daysLate: isOverdue ? Math.abs(diffTarget) : 0,
        daysLeft: isDueThisWeek ? diffTarget : null,
        isOverdue,
        isDueThisWeek,
      });
    });

    // 2. Include non-school projects (Studio, Photo Booth, or standalone Yearbook)
    projects.forEach((p) => {
      if (!p || (p.id && matchedSchoolProjectIds.has(p.id))) return;
      if (p.schoolId && schools.some((s) => String(s.id) === String(p.schoolId))) return;

      const service = normalizeService(p.service);
      const completed = Boolean(p.completed);
      const targetDate = toJakartaDateStr(p.targetDate || null);
      const completedAtRaw = completed ? p.completedAt || p.updatedAt || null : null;
      const diffTarget = targetDate ? diffDaysDateStr(todayStr, targetDate) : null;
      const isOverdue = Boolean(!completed && targetDate && diffTarget < 0);
      const isDueThisWeek = Boolean(!completed && targetDate && diffTarget >= 0 && diffTarget <= 7);
      const stage = service === "yearbook" ? Math.min(6, Math.max(1, Number(p.stage || 1))) : null;

      result.push({
        id: p.id,
        projectDocId: p.id,
        isSchoolYearbook: false,
        schoolId: p.schoolId || null,
        service,
        clientName: p.clientName || "Proyek Klien",
        level: "",
        editionsCount: 0,
        stage,
        stageTitle: stage ? STAGE_TITLES[stage] : (completed ? "Selesai" : "Berjalan"),
        pic: p.pic || "",
        statusBadge: completed ? "Selesai" : (p.statusBadge || "Lancar"),
        printOrdered: false,
        hasPassword: false,
        targetDate,
        completed,
        completedAt: completedAtRaw,
        completedAtDateStr: completed ? toJakartaDateStr(completedAtRaw) : null,
        completedAtMonthKey: completed ? toJakartaMonthKey(completedAtRaw) : null,
        daysDelta: diffTarget,
        daysLate: isOverdue ? Math.abs(diffTarget) : 0,
        daysLeft: isDueThisWeek ? diffTarget : null,
        isOverdue,
        isDueThisWeek,
      });
    });

    // Sort: Overdue (most late first) -> Due this week (soonest first) -> Active -> Completed
    result.sort((a, b) => {
      if (a.completed !== b.completed) return a.completed ? 1 : -1;
      if (a.isOverdue !== b.isOverdue) return a.isOverdue ? -1 : 1;
      if (a.isOverdue && b.isOverdue) return b.daysLate - a.daysLate;
      if (a.isDueThisWeek !== b.isDueThisWeek) return a.isDueThisWeek ? -1 : 1;
      if (a.targetDate && b.targetDate && a.targetDate !== b.targetDate) {
        return a.targetDate.localeCompare(b.targetDate);
      }
      if (a.targetDate && !b.targetDate) return -1;
      if (!a.targetDate && b.targetDate) return 1;
      return String(a.clientName).localeCompare(String(b.clientName), "id");
    });

    return result;
  }

  function mapAndDetectScheduleConflicts(events = [], todayStr, includePredicate) {
    const items = [];

    events.forEach((ev) => {
      if (!ev || !ev.startAt) return;
      const startMs = parseToMs(ev.startAt);
      if (startMs === null) return;
      const dateStr = toJakartaDateStr(startMs);
      if (!dateStr || !includePredicate(dateStr, startMs)) return;

      const source = ev.source === "google-calendar" ? "google-calendar" : "manual";
      const timed = ev.isAllDay ? false : hasExplicitClockTime(ev.startAt);
      const durationMin = Math.max(15, Number(ev.durationMinutes) || 120);
      const endMs = ev.endAt ? (parseToMs(ev.endAt) || startMs + durationMin * 60000) : startMs + durationMin * 60000;
      const teamMembers = parseTeamMembers(ev.team);
      const startTimeStr = timed ? toJakartaTimeStr(startMs) : "";
      const endTimeStr = timed && endMs > startMs ? toJakartaTimeStr(endMs) : "";

      items.push({
        id: ev.id,
        source,
        calendarId: ev.calendarId || "",
        calendarName: ev.calendarName || "",
        htmlLink: ev.htmlLink || "",
        projectId: ev.projectId || null,
        service: normalizeService(ev.service),
        type: ev.type === "acara" ? "acara" : "pemotretan",
        title: ev.title || ev.clientName || SERVICE_LABELS[normalizeService(ev.service)],
        startAt: ev.startAt,
        startMs,
        endMs,
        durationMinutes: durationMin,
        dateStr,
        timeStr: timed ? (endTimeStr && endTimeStr !== startTimeStr ? `${startTimeStr}–${endTimeStr}` : startTimeStr) : "Seharian",
        startTimeStr,
        endTimeStr,
        timed,
        daysUntil: diffDaysDateStr(todayStr, dateStr),
        location: ev.location || "",
        team: teamMembers,
        notes: ev.notes || "",
        conflicts: [],
      });
    });

    items.sort((a, b) => a.startMs - b.startMs);

    // Pairwise conflict check across schedule events:
    // 1. Team overlap for manual studio schedules
    // 2. Time overlap on the same date whenever a Google Calendar event overlaps another timed event
    for (let i = 0; i < items.length; i++) {
      const a = items[i];
      for (let j = i + 1; j < items.length; j++) {
        const b = items[j];
        if (a.dateStr !== b.dateStr) continue;

        const sameDayUntimed = !a.timed || !b.timed;
        const timeOverlap = a.timed && b.timed && a.startMs < b.endMs && b.startMs < a.endMs;

        // Team-member conflict (manual events with shared crew)
        if (a.team.length && b.team.length && (sameDayUntimed || timeOverlap)) {
          const bLowerMap = new Map(b.team.map((name) => [name.toLowerCase(), name]));
          const overlappingMembers = a.team.filter((name) => bLowerMap.has(name.toLowerCase()));
          if (overlappingMembers.length) {
            a.conflicts.push({
              kind: "team",
              members: overlappingMembers,
              otherEventId: b.id,
              otherTitle: b.title,
              otherTimeStr: b.timeStr,
            });
            b.conflicts.push({
              kind: "team",
              members: overlappingMembers,
              otherEventId: a.id,
              otherTitle: a.title,
              otherTimeStr: a.timeStr,
            });
            continue;
          }
        }

        // Time-overlap check involving Google Calendar events
        if ((a.source === "google-calendar" || b.source === "google-calendar") && timeOverlap) {
          a.conflicts.push({
            kind: "time",
            members: [],
            otherEventId: b.id,
            otherTitle: b.title,
            otherTimeStr: b.timeStr,
            otherSource: b.source,
          });
          b.conflicts.push({
            kind: "time",
            members: [],
            otherEventId: a.id,
            otherTitle: a.title,
            otherTimeStr: a.timeStr,
            otherSource: a.source,
          });
        }
      }
    }

    return items;
  }

  function buildSchedule14Days(events = [], todayStr) {
    const endWindowStr = addDaysToDateStr(todayStr, 14);
    return mapAndDetectScheduleConflicts(
      events,
      todayStr,
      (dateStr) => dateStr >= todayStr && dateStr <= endWindowStr
    );
  }

  function buildScheduleForMonth(events = [], monthKey, todayStr) {
    const targetMonth = /^\d{4}-\d{2}$/.test(String(monthKey || ""))
      ? String(monthKey)
      : toJakartaMonthKey(todayStr);
    return mapAndDetectScheduleConflicts(
      events,
      todayStr,
      (dateStr) => dateStr.slice(0, 7) === targetMonth
    );
  }

  function buildLeadsPipeline(leads = [], todayStr) {
    const counts = { tanya: 0, ditawari: 0, deal: 0, batal: 0 };
    const normalized = [];

    leads.forEach((lead) => {
      if (!lead) return;
      const rawStatus = String(lead.status || "tanya").trim().toLowerCase();
      const status = LEAD_STATUSES.includes(rawStatus) ? rawStatus : "tanya";
      counts[status] = (counts[status] || 0) + 1;

      const updatedRaw = lead.updatedAt || lead.createdAt || null;
      const updatedDateStr = toJakartaDateStr(updatedRaw);
      const staleDays = updatedDateStr ? diffDaysDateStr(updatedDateStr, todayStr) : 0;
      const isOpen = status === "tanya" || status === "ditawari";
      const isStale = Boolean(isOpen && staleDays !== null && staleDays > 7);

      normalized.push({
        id: lead.id,
        name: lead.name || "Calon Klien",
        service: normalizeService(lead.service),
        contact: lead.contact || "",
        notes: lead.notes || "",
        status,
        createdAt: lead.createdAt || null,
        updatedAt: updatedRaw,
        updatedDateStr,
        staleDays: staleDays !== null ? Math.max(0, staleDays) : 0,
        isStale,
      });
    });

    normalized.sort((a, b) => {
      if (a.isStale !== b.isStale) return a.isStale ? -1 : 1;
      if (a.isStale && b.isStale && a.staleDays !== b.staleDays) return b.staleDays - a.staleDays;
      const order = { tanya: 0, ditawari: 1, deal: 2, batal: 3 };
      if (order[a.status] !== order[b.status]) return order[a.status] - order[b.status];
      return (parseToMs(b.updatedAt) || 0) - (parseToMs(a.updatedAt) || 0);
    });

    return {
      counts,
      total: normalized.length,
      openCount: counts.tanya + counts.ditawari,
      staleLeads: normalized.filter((l) => l.isStale),
      list: normalized,
    };
  }

  function resolveInvoiceFinancials(inv, todayStr) {
    const amount = Math.max(0, Number(inv.amount ?? inv.totalAmount ?? 0) || 0);
    let paidAmount;
    if (inv.paidAmount !== undefined && inv.paidAmount !== null && inv.paidAmount !== "") {
      paidAmount = Math.max(0, Number(inv.paidAmount) || 0);
    } else if (inv.paymentStatus === "lunas") {
      paidAmount = amount;
    } else {
      paidAmount = Math.max(0, Number(inv.downPayment) || 0);
    }
    const remaining = Math.max(0, amount - paidAmount);
    const dueDate = toJakartaDateStr(inv.dueDate || null);
    const cancelled = Boolean(inv.cancelled || inv.status === "batal");
    const isOverdue = Boolean(!cancelled && dueDate && dueDate <= todayStr && remaining > 0);
    const overdueDays = isOverdue ? Math.max(0, diffDaysDateStr(dueDate, todayStr) || 0) : 0;

    return {
      id: inv.id,
      invoiceNumber: inv.invoiceNumber || inv.id,
      orderId: inv.orderId || null,
      clientName: inv.clientName || "Klien",
      clientPhone: inv.clientPhone || "",
      service: normalizeService(inv.serviceType || inv.service),
      serviceTitle: inv.serviceTitle || SERVICE_LABELS[normalizeService(inv.serviceType || inv.service)],
      date: inv.date || inv.createdAt || null,
      dateStr: toJakartaDateStr(inv.date || inv.createdAt),
      monthKey: toJakartaMonthKey(inv.date || inv.createdAt),
      dueDate,
      amount,
      paidAmount,
      remaining,
      paymentStatus: remaining === 0 && amount > 0 ? "lunas" : paidAmount > 0 ? "dp" : "pending",
      cancelled,
      isOverdue,
      overdueDays,
    };
  }

  function computeFinancialMetrics({ orders = [], invoices = [], payments = [] }, { todayStr, monthKey }) {
    const prevMonthKey = getPrevMonthKey(monthKey);

    const orderMap = new Map();
    orders.forEach((o) => {
      if (o && o.id) orderMap.set(String(o.id), o);
    });

    // Resolve invoices & filter out ones tied to cancelled orders
    const resolvedInvoices = invoices
      .filter(Boolean)
      .map((inv) => {
        const linkedOrder = inv.orderId ? orderMap.get(String(inv.orderId)) : null;
        const effectiveCancelled = Boolean(inv.cancelled || inv.status === "batal" || (linkedOrder && linkedOrder.status === "batal"));
        return resolveInvoiceFinancials({ ...inv, cancelled: effectiveCancelled }, todayStr);
      });

    const activeInvoices = resolvedInvoices.filter((i) => !i.cancelled);
    const activeInvoiceIds = new Set(activeInvoices.map((i) => String(i.id)));

    // Build unified active orders list without double-counting invoice + order
    const linkedInvoiceOrderIds = new Set();
    resolvedInvoices.forEach((i) => {
      if (i.orderId) linkedInvoiceOrderIds.add(String(i.orderId));
    });

    const unifiedOrders = [];
    orders.forEach((o) => {
      if (!o) return;
      unifiedOrders.push({
        id: o.id,
        service: normalizeService(o.service),
        clientName: o.clientName || "Order",
        dateStr: toJakartaDateStr(o.orderDate || o.createdAt),
        monthKey: toJakartaMonthKey(o.orderDate || o.createdAt),
        total: Math.max(0, Number(o.total) || 0),
        status: o.status === "batal" ? "batal" : "aktif",
      });
    });

    // Include standalone invoices (e.g. created directly in admin-invoice.html without an orders doc)
    const invoiceIdsLinkedFromOrder = new Set(orders.filter((o) => o && o.invoiceId).map((o) => String(o.invoiceId)));
    resolvedInvoices.forEach((inv) => {
      if (inv.orderId && orderMap.has(String(inv.orderId))) return;
      if (invoiceIdsLinkedFromOrder.has(String(inv.id))) return;
      unifiedOrders.push({
        id: `inv_ord_${inv.id}`,
        service: inv.service,
        clientName: inv.clientName,
        dateStr: inv.dateStr,
        monthKey: inv.monthKey,
        total: inv.amount,
        status: inv.cancelled ? "batal" : "aktif",
      });
    });

    // Monthly order counts & omzet
    const activeOrdersThisMonth = unifiedOrders.filter((o) => o.status === "aktif" && o.monthKey === monthKey);
    const activeOrdersPrevMonth = unifiedOrders.filter((o) => o.status === "aktif" && o.monthKey === prevMonthKey);

    const ordersCount = activeOrdersThisMonth.length;
    const omzet = activeOrdersThisMonth.reduce((sum, o) => sum + o.total, 0);

    // Cash received (payments docs + untracked initial invoice paidAmount without double counting)
    const paymentsSumByInvoice = new Map();
    let cashFromPaymentsThisMonth = 0;
    let cashFromPaymentsPrevMonth = 0;

    payments.forEach((p) => {
      if (!p) return;
      const amt = Math.max(0, Number(p.amount) || 0);
      if (p.invoiceId) {
        const key = String(p.invoiceId);
        paymentsSumByInvoice.set(key, (paymentsSumByInvoice.get(key) || 0) + amt);
        if (!activeInvoiceIds.has(key) && resolvedInvoices.some((i) => String(i.id) === key && i.cancelled)) {
          return;
        }
      }
      const pMonth = toJakartaMonthKey(p.paidAt || p.createdAt);
      if (pMonth === monthKey) cashFromPaymentsThisMonth += amt;
      else if (pMonth === prevMonthKey) cashFromPaymentsPrevMonth += amt;
    });

    let untrackedCashThisMonth = 0;
    let untrackedCashPrevMonth = 0;

    activeInvoices.forEach((inv) => {
      const tracked = paymentsSumByInvoice.get(String(inv.id)) || 0;
      const untracked = Math.max(0, inv.paidAmount - tracked);
      if (untracked > 0) {
        if (inv.monthKey === monthKey) untrackedCashThisMonth += untracked;
        else if (inv.monthKey === prevMonthKey) untrackedCashPrevMonth += untracked;
      }
    });

    const cashReceived = cashFromPaymentsThisMonth + untrackedCashThisMonth;
    const prevCashReceived = cashFromPaymentsPrevMonth + untrackedCashPrevMonth;

    // Unpaid receivables across all active invoices
    const unpaidInvoices = activeInvoices.filter((i) => i.remaining > 0);
    const unpaidTotal = unpaidInvoices.reduce((sum, i) => sum + i.remaining, 0);
    const overdueInvoices = unpaidInvoices
      .filter((i) => i.isOverdue)
      .sort((a, b) => (a.dueDate || "").localeCompare(b.dueDate || ""));

    // Service breakdown (current vs previous month)
    const coreServices = ["studio", "photobooth", "yearbook"];
    const hasCustom = unifiedOrders.some((o) => o.service === "custom" && (o.monthKey === monthKey || o.monthKey === prevMonthKey));
    const serviceKeys = hasCustom ? [...coreServices, "custom"] : coreServices;

    const serviceBreakdown = serviceKeys.map((svc) => {
      const currList = activeOrdersThisMonth.filter((o) => o.service === svc);
      const prevList = activeOrdersPrevMonth.filter((o) => o.service === svc);
      const currOrders = currList.length;
      const currOmzet = currList.reduce((s, o) => s + o.total, 0);
      const prevOrders = prevList.length;
      const prevOmzet = prevList.reduce((s, o) => s + o.total, 0);
      const deltaOrders = currOrders - prevOrders;
      const deltaOmzet = currOmzet - prevOmzet;
      const pctOmzet =
        prevOmzet > 0
          ? Math.round(((currOmzet - prevOmzet) / prevOmzet) * 100)
          : currOmzet > 0
            ? 100
            : 0;

      return {
        service: svc,
        label: SERVICE_LABELS[svc] || svc,
        current: { orders: currOrders, omzet: currOmzet },
        previous: { orders: prevOrders, omzet: prevOmzet },
        deltaOrders,
        deltaOmzet,
        pctOmzet,
      };
    });

    return {
      monthKey,
      prevMonthKey,
      ordersCount,
      prevOrdersCount: activeOrdersPrevMonth.length,
      omzet,
      prevOmzet: activeOrdersPrevMonth.reduce((s, o) => s + o.total, 0),
      cashReceived,
      prevCashReceived,
      unpaidTotal,
      unpaidInvoicesCount: unpaidInvoices.length,
      overdueInvoices,
      unpaidInvoices,
      activeInvoices,
      unifiedOrders,
      serviceBreakdown,
    };
  }

  function computeDashboardSnapshot(raw = {}, options = {}) {
    const now = options.now !== undefined ? options.now : Date.now();
    const todayStr = options.todayStr || toJakartaDateStr(now);
    const monthKey = options.monthKey || toJakartaMonthKey(now);
    const scheduleMonth = options.scheduleMonth || monthKey;

    const projectsList = buildProjectsList(raw.schools || [], raw.projects || [], todayStr);
    const scheduleEvents = options.scheduleMonth
      ? buildScheduleForMonth(raw.events || [], scheduleMonth, todayStr)
      : buildSchedule14Days(raw.events || [], todayStr);
    const leadsPipeline = buildLeadsPipeline(raw.leads || [], todayStr);
    const financials = computeFinancialMetrics(
      {
        orders: raw.orders || [],
        invoices: raw.invoices || [],
        payments: raw.payments || [],
      },
      { todayStr, monthKey }
    );

    const overdueProjects = projectsList.filter((p) => p.isOverdue);
    const dueThisWeekProjects = projectsList.filter((p) => p.isDueThisWeek);
    const completedProjectsThisMonth = projectsList.filter(
      (p) => p.completed && p.completedAtMonthKey === monthKey
    );

    const scheduleConflictsCount = scheduleEvents.filter((e) => e.conflicts.length > 0).length;

    return {
      meta: {
        todayStr,
        monthKey,
        scheduleMonth,
        prevMonthKey: financials.prevMonthKey,
        generatedAt: new Date(parseToMs(now) || Date.now()).toISOString(),
      },
      alerts: {
        overdueProjects,
        dueThisWeekProjects,
        overdueInvoices: financials.overdueInvoices,
        staleLeads: leadsPipeline.staleLeads,
        scheduleConflictsCount,
        urgentTotal:
          overdueProjects.length +
          dueThisWeekProjects.length +
          financials.overdueInvoices.length,
      },
      projects: {
        list: projectsList,
        total: projectsList.length,
        activeCount: projectsList.filter((p) => !p.completed).length,
        completedCount: projectsList.filter((p) => p.completed).length,
        completedThisMonthCount: completedProjectsThisMonth.length,
        stageCounts: [1, 2, 3, 4, 5, 6].reduce((acc, st) => {
          acc[st] = projectsList.filter((p) => p.stage === st && !p.completed).length;
          return acc;
        }, {}),
      },
      schedule: {
        monthKey: scheduleMonth,
        events: scheduleEvents,
        total: scheduleEvents.length,
        conflictsCount: scheduleConflictsCount,
      },
      leads: leadsPipeline,
      financials: {
        ...financials,
        completedProjectsThisMonth: completedProjectsThisMonth.length,
      },
    };
  }

  const api = {
    JAKARTA_OFFSET_MS,
    SERVICE_LABELS,
    STAGE_TITLES,
    LEAD_STATUSES,
    parseToMs,
    toJakartaParts,
    toJakartaDateStr,
    toJakartaMonthKey,
    toJakartaTimeStr,
    addDaysToDateStr,
    diffDaysDateStr,
    getPrevMonthKey,
    getNextMonthKey,
    normalizeService,
    parseTeamMembers,
    buildProjectsList,
    buildSchedule14Days,
    buildScheduleForMonth,
    buildLeadsPipeline,
    resolveInvoiceFinancials,
    computeFinancialMetrics,
    computeDashboardSnapshot,
  };

  root.ZadaOwnerMetrics = api;
})(typeof window !== "undefined" ? window : globalThis);
