/* ==========================================================================
   ZADA Studio Owner Dashboard — Unified Firestore Data Layer
   Bridges existing schools/protected + invoices with projects, orders,
   payments (transactional), events, and leads.
   ========================================================================== */
(function initOwnerData(root) {
  "use strict";

  function requireDb() {
    if (typeof db === "undefined" || !db) {
      throw new Error("Koneksi Firestore belum tersedia.");
    }
    return db;
  }

  function makeId(prefix) {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  }

  async function fetchCollection(name) {
    const database = requireDb();
    const snap = await database.collection(name).get();
    return snap.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
  }

  async function fetchSchoolsWithAdminProgress() {
    const database = requireDb();
    const snap = await database.collection("schools").get();
    const schools = snap.docs.map((doc) => ({ id: doc.id, ...doc.data() }));

    // For password-protected schools, resolve real editions + progress from admin_meta -> protected
    await Promise.all(
      schools
        .filter((s) => s.hasPassword)
        .map(async (s) => {
          try {
            if (typeof ZadaData !== "undefined" && typeof ZadaData._loadPortalForAdmin === "function") {
              const portal = await ZadaData._loadPortalForAdmin(s.id);
              if (portal) {
                if (Array.isArray(portal.editions) && portal.editions.length) {
                  s.editions = portal.editions;
                }
                if (portal.progress) {
                  s.progress = portal.progress;
                }
              }
            } else {
              const metaDoc = await database.collection("admin_meta").doc(s.id).get();
              const hash = metaDoc.exists ? metaDoc.data().hash : null;
              if (hash) {
                const protDoc = await database.collection("protected").doc(`${s.id}__${hash}`).get();
                if (protDoc.exists) {
                  const data = protDoc.data() || {};
                  if (Array.isArray(data.editions)) s.editions = data.editions;
                  if (data.progress) s.progress = data.progress;
                }
              }
            }
          } catch (err) {
            console.warn(`[OwnerData] Gagal baca progres terproteksi (${s.id}):`, err?.message || err);
          }
        })
    );

    return schools;
  }

  async function fetchAllOwnerData() {
    const names = ["schools", "projects", "orders", "invoices", "payments", "events", "leads"];
    const loaders = [
      fetchSchoolsWithAdminProgress,
      () => fetchCollection("projects"),
      () => fetchCollection("orders"),
      () => fetchCollection("invoices"),
      () => fetchCollection("payments"),
      () => fetchCollection("events"),
      () => fetchCollection("leads"),
    ];

    const data = {};
    const errors = [];

    // Jalankan dalam kelompok kecil (maks 2-3 koleksi sekaligus) untuk mencegah
    // lonjakan target WebChannel bersamaan pada SDK Firestore.
    const batchSize = 2;
    for (let i = 0; i < names.length; i += batchSize) {
      const sliceNames = names.slice(i, i + batchSize);
      const sliceResults = await Promise.allSettled(loaders.slice(i, i + batchSize).map((fn) => fn()));
      sliceResults.forEach((res, idx) => {
        const col = sliceNames[idx];
        if (res.status === "fulfilled") {
          data[col] = res.value;
        } else {
          data[col] = [];
          errors.push({
            collection: col,
            code: res.reason?.code || "unknown",
            message: res.reason?.message || String(res.reason || "Gagal memuat data"),
          });
        }
      });
    }

    return { data, errors };
  }

  /**
   * Save or update project targetDate (for Yearbook school) or full non-yearbook project.
   * Yearbook stage & completed stay in schools/protected as single source of truth.
   */
  async function saveProjectTarget(payload) {
    const database = requireDb();
    const nowIso = new Date().toISOString();

    if (payload.schoolId) {
      const docId = payload.id && String(payload.id).startsWith("school_")
        ? String(payload.id)
        : `school_${String(payload.schoolId)}`;

      const docData = {
        service: "yearbook",
        schoolId: String(payload.schoolId),
        clientName: String(payload.clientName || "").trim(),
        targetDate: payload.targetDate ? String(payload.targetDate).trim() : null,
        updatedAt: nowIso,
      };
      if (payload.pic !== undefined) docData.pic = String(payload.pic || "").trim();
      if (!payload.id) docData.createdAt = nowIso;

      await database.collection("projects").doc(docId).set(docData, { merge: true });
      return { id: docId, ...docData };
    }

    const docId = payload.id || makeId("PRJ");
    const completed = Boolean(payload.completed);
    const docData = {
      service: String(payload.service || "studio").trim().toLowerCase(),
      clientName: String(payload.clientName || "").trim(),
      schoolId: null,
      targetDate: payload.targetDate ? String(payload.targetDate).trim() : null,
      pic: String(payload.pic || "").trim(),
      statusBadge: completed ? "Selesai" : (payload.statusBadge || "Lancar"),
      completed,
      completedAt: completed ? (payload.completedAt || nowIso) : null,
      updatedAt: nowIso,
    };
    if (!payload.id) {
      docData.createdAt = nowIso;
    }

    await database.collection("projects").doc(docId).set(docData, { merge: true });
    return { id: docId, ...docData };
  }

  async function toggleProjectCompletion(projectId, completed) {
    const database = requireDb();
    const nowIso = new Date().toISOString();
    await database.collection("projects").doc(String(projectId)).set(
      {
        completed: Boolean(completed),
        completedAt: completed ? nowIso : null,
        statusBadge: completed ? "Selesai" : "Lancar",
        updatedAt: nowIso,
      },
      { merge: true }
    );
    return true;
  }

  async function deleteProject(projectId) {
    const database = requireDb();
    await database.collection("projects").doc(String(projectId)).delete();
    return true;
  }

  async function saveEvent(payload) {
    const database = requireDb();
    const nowIso = new Date().toISOString();
    const docId = payload.id || makeId("EVT");
    const teamList = typeof root.ZadaOwnerMetrics?.parseTeamMembers === "function"
      ? root.ZadaOwnerMetrics.parseTeamMembers(payload.team)
      : String(payload.team || "")
          .split(/[,;/+&]+/)
          .map((x) => x.trim())
          .filter(Boolean);

    const docData = {
      title: String(payload.title || "").trim(),
      projectId: payload.projectId ? String(payload.projectId).trim() : null,
      service: String(payload.service || "studio").trim().toLowerCase(),
      type: payload.type === "acara" ? "acara" : "pemotretan",
      startAt: String(payload.startAt || "").trim(),
      durationMinutes: Math.max(30, Number(payload.durationMinutes) || 120),
      location: String(payload.location || "").trim(),
      team: teamList,
      notes: String(payload.notes || "").trim(),
      updatedAt: nowIso,
    };
    if (!payload.id) docData.createdAt = nowIso;

    await database.collection("events").doc(docId).set(docData, { merge: true });
    return { id: docId, ...docData };
  }

  async function deleteEvent(eventId) {
    const database = requireDb();
    await database.collection("events").doc(String(eventId)).delete();
    return true;
  }

  async function saveLead(payload) {
    const database = requireDb();
    const nowIso = new Date().toISOString();
    const docId = payload.id || makeId("LEAD");
    const docData = {
      name: String(payload.name || "").trim(),
      service: String(payload.service || "yearbook").trim().toLowerCase(),
      contact: String(payload.contact || "").trim(),
      status: String(payload.status || "tanya").trim().toLowerCase(),
      notes: String(payload.notes || "").trim(),
      updatedAt: nowIso,
    };
    if (!payload.id) docData.createdAt = nowIso;

    await database.collection("leads").doc(docId).set(docData, { merge: true });
    return { id: docId, ...docData };
  }

  async function updateLeadStatus(leadId, status) {
    const database = requireDb();
    const nowIso = new Date().toISOString();
    await database.collection("leads").doc(String(leadId)).set(
      {
        status: String(status || "tanya").trim().toLowerCase(),
        updatedAt: nowIso,
      },
      { merge: true }
    );
    return true;
  }

  async function deleteLead(leadId) {
    const database = requireDb();
    await database.collection("leads").doc(String(leadId)).delete();
    return true;
  }

  async function saveOrderAndInvoice(payload) {
    const database = requireDb();
    const nowIso = new Date().toISOString();
    const orderId = makeId("ORD");
    const total = Math.max(0, Number(payload.total) || 0);
    const initialPaid = Math.min(total, Math.max(0, Number(payload.initialPaid) || 0));
    const service = String(payload.service || "studio").trim().toLowerCase();
    const orderDate = String(payload.orderDate || "").trim();
    const dueDate = payload.dueDate ? String(payload.dueDate).trim() : null;
    const createInvoice = payload.createInvoice !== false;

    const invoiceId = createInvoice ? `INV-${Date.now().toString(36).toUpperCase()}` : null;

    const orderDoc = {
      projectId: payload.projectId ? String(payload.projectId).trim() : null,
      invoiceId,
      service,
      clientName: String(payload.clientName || "").trim(),
      serviceTitle: String(payload.serviceTitle || "").trim(),
      orderDate,
      total,
      status: "aktif",
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const batch = database.batch();
    batch.set(database.collection("orders").doc(orderId), orderDoc);

    if (createInvoice && invoiceId) {
      const remaining = Math.max(0, total - initialPaid);
      const paymentStatus = remaining === 0 && total > 0 ? "lunas" : initialPaid > 0 ? "dp" : "pending";
      const invNum =
        payload.invoiceNumber ||
        `INV/ZD/${orderDate.slice(0, 4) || "2026"}/${orderDate.slice(5, 7) || "01"}/${Math.floor(100 + Math.random() * 900)}`;

      const invoiceDoc = {
        id: invoiceId,
        orderId,
        invoiceNumber: invNum,
        date: orderDate,
        dueDate,
        servedBy: payload.servedBy || "Owner",
        adminName: payload.servedBy || "Owner",
        clientName: String(payload.clientName || "").trim().toUpperCase(),
        clientPhone: String(payload.clientPhone || "").trim(),
        serviceType: service,
        serviceTitle: String(payload.serviceTitle || "").trim() || `Paket ${service.toUpperCase()}`,
        items: [
          {
            description: String(payload.serviceTitle || "").trim() || `Layanan ${service}`,
            qty: 1,
            price: total,
            total,
          },
        ],
        subtotal: total,
        discount: 0,
        totalAmount: total,
        amount: total,
        downPayment: initialPaid,
        paidAmount: initialPaid,
        remainingBalance: remaining,
        paymentMethod: payload.paymentMethod || "TRANSFER BCA",
        paymentStatus,
        notes: String(payload.notes || "").trim(),
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      batch.set(database.collection("invoices").doc(invoiceId), invoiceDoc);

      if (initialPaid > 0) {
        const payId = makeId("PAY");
        batch.set(database.collection("payments").doc(payId), {
          invoiceId,
          invoiceNumber: invNum,
          orderId,
          clientName: invoiceDoc.clientName,
          amount: initialPaid,
          paidAt: orderDate,
          method: payload.paymentMethod || "TRANSFER BCA",
          note: remaining === 0 ? "Pembayaran lunas awal" : "Uang muka (DP)",
          recordedBy: payload.servedBy || "Owner",
          createdAt: nowIso,
        });
      }
    }

    await batch.commit();
    return { orderId, invoiceId };
  }

  /**
   * Atomically create a payment document AND update paidAmount / downPayment /
   * remainingBalance / paymentStatus on the parent invoice via Firestore transaction.
   */
  async function recordPaymentTransaction({ invoiceId, amount, paidAt, method, note, recordedBy }) {
    const database = requireDb();
    const payAmount = Math.max(0, Math.round(Number(amount) || 0));
    if (!invoiceId || payAmount <= 0) {
      throw new Error("Nominal pembayaran harus lebih dari Rp 0.");
    }

    const invRef = database.collection("invoices").doc(String(invoiceId));
    const payId = makeId("PAY");
    const payRef = database.collection("payments").doc(payId);
    const nowIso = new Date().toISOString();

    const result = await database.runTransaction(async (tx) => {
      const invSnap = await tx.get(invRef);
      if (!invSnap.exists) {
        throw new Error("Dokumen tagihan/struk tidak ditemukan.");
      }
      const inv = invSnap.data() || {};
      const totalAmount = Math.max(0, Number(inv.amount ?? inv.totalAmount ?? 0) || 0);
      let currentPaid;
      if (inv.paidAmount !== undefined && inv.paidAmount !== null && inv.paidAmount !== "") {
        currentPaid = Math.max(0, Number(inv.paidAmount) || 0);
      } else if (inv.paymentStatus === "lunas") {
        currentPaid = totalAmount;
      } else {
        currentPaid = Math.max(0, Number(inv.downPayment) || 0);
      }

      const newPaid = currentPaid + payAmount;
      const remaining = Math.max(0, totalAmount - newPaid);
      const newStatus = remaining === 0 && totalAmount > 0 ? "lunas" : newPaid > 0 ? "dp" : "pending";

      tx.set(payRef, {
        invoiceId: String(invoiceId),
        invoiceNumber: inv.invoiceNumber || String(invoiceId),
        orderId: inv.orderId || null,
        clientName: inv.clientName || "",
        amount: payAmount,
        paidAt: String(paidAt || nowIso.slice(0, 10)),
        method: String(method || "TRANSFER BCA"),
        note: String(note || "").trim(),
        recordedBy: String(recordedBy || "Owner"),
        createdAt: nowIso,
      });

      tx.set(
        invRef,
        {
          paidAmount: newPaid,
          downPayment: newPaid,
          remainingBalance: remaining,
          paymentStatus: newStatus,
          updatedAt: nowIso,
        },
        { merge: true }
      );

      return { paymentId: payId, newPaid, remaining, newStatus };
    });

    return result;
  }

  async function cancelInvoiceOrOrder({ invoiceId, orderId }) {
    const database = requireDb();
    const nowIso = new Date().toISOString();
    const batch = database.batch();
    if (invoiceId) {
      batch.set(
        database.collection("invoices").doc(String(invoiceId)),
        { cancelled: true, status: "batal", updatedAt: nowIso },
        { merge: true }
      );
    }
    if (orderId) {
      batch.set(
        database.collection("orders").doc(String(orderId)),
        { status: "batal", updatedAt: nowIso },
        { merge: true }
      );
    }
    await batch.commit();
    return true;
  }

  root.ZadaOwnerData = {
    fetchAllOwnerData,
    saveProjectTarget,
    toggleProjectCompletion,
    deleteProject,
    saveEvent,
    deleteEvent,
    saveLead,
    updateLeadStatus,
    deleteLead,
    saveOrderAndInvoice,
    recordPaymentTransaction,
    cancelInvoiceOrOrder,
  };
})(typeof window !== "undefined" ? window : globalThis);
