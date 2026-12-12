/* ZADA Yearbook — Self-Hosted 3D PDF Flipbook Engine
   Uses local pdfjs-dist (byte-range streaming, disableAutoFetch: true, 64KB chunks)
   and StPageFlip for 3D page-curl physics with bounded LRU canvas cache (~12 pages),
   high-DPI zoom + drag-pan, page jump, fullscreen stage, and Original PDF download. */

(function () {
  const MAX_CACHED_PAGES = 12;
  const ZOOM_LEVELS = [1, 1.4, 1.8];
  const RANGE_CHUNK_SIZE = 131072; // 128 KB chunks match initial probe to avoid duplicate chunk-0 fetch

  const PDFJS_LOCAL_BASE = '/vendor/pdfjs';
  const PDFJS_CDN_BASES = [
    'https://cdn.jsdelivr.net/npm/pdfjs-dist@6.5.438',
    'https://unpkg.com/pdfjs-dist@6.5.438',
  ];
  const PAGEFLIP_CSS_CDNS = [
    'https://cdn.jsdelivr.net/npm/page-flip@2.0.7/src/Style/stPageFlip.css',
    'https://unpkg.com/page-flip@2.0.7/src/Style/stPageFlip.css',
  ];
  const PAGEFLIP_JS_CDNS = [
    'https://cdn.jsdelivr.net/npm/page-flip@2.0.7/dist/js/page-flip.browser.js',
    'https://unpkg.com/page-flip@2.0.7/dist/js/page-flip.browser.js',
  ];

  let pdfjsPromise = null;
  async function loadPdfJs() {
    if (!pdfjsPromise) {
      pdfjsPromise = (async () => {
        try {
          const lib = await import(`${PDFJS_LOCAL_BASE}/build/pdf.min.mjs`);
          lib.GlobalWorkerOptions.workerSrc = `${PDFJS_LOCAL_BASE}/build/pdf.worker.min.mjs`;
          return { lib, assetBase: PDFJS_LOCAL_BASE };
        } catch (localErr) {
          console.warn('[ZadaFlipbook] /vendor/pdfjs tidak tersedia, beralih ke CDN:', localErr?.message || localErr);
        }

        let lastErr = null;
        for (const base of PDFJS_CDN_BASES) {
          try {
            const lib = await import(`${base}/build/pdf.min.mjs`);
            const workerUrl = `${base}/build/pdf.worker.min.mjs`;
            const workerBlob = new Blob([`import ${JSON.stringify(workerUrl)};`], {
              type: 'text/javascript',
            });
            lib.GlobalWorkerOptions.workerSrc = URL.createObjectURL(workerBlob);
            return { lib, assetBase: base };
          } catch (cdnErr) {
            lastErr = cdnErr;
          }
        }
        throw lastErr || new Error('Gagal memuat modul PDF.js dari server maupun CDN.');
      })();
    }
    return pdfjsPromise;
  }

  function injectStylesheetOnce(href) {
    if (document.querySelector(`link[href="${href}"]`)) return;
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = href;
    document.head.appendChild(link);
  }

  function loadClassicScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.async = true;
      s.crossOrigin = 'anonymous';
      s.onload = () => resolve();
      s.onerror = () => reject(new Error(`Gagal memuat skrip: ${src}`));
      document.head.appendChild(s);
    });
  }

  let pageFlipPromise = null;
  async function ensurePageFlipLoaded() {
    if (window.St && window.St.PageFlip) return;
    if (!pageFlipPromise) {
      pageFlipPromise = (async () => {
        // Wait briefly in case deferred <script> tag on the page is still executing
        if (document.readyState === 'loading') {
          await new Promise((r) => document.addEventListener('DOMContentLoaded', r, { once: true }));
        }
        if (window.St && window.St.PageFlip) return;

        injectStylesheetOnce(PAGEFLIP_CSS_CDNS[0]);
        for (const src of PAGEFLIP_JS_CDNS) {
          try {
            await loadClassicScript(src);
            if (window.St && window.St.PageFlip) return;
          } catch {}
        }
        throw new Error('Library StPageFlip gagal dimuat.');
      })();
    }
    return pageFlipPromise;
  }

  function isGoogleDriveFolderUrl(url) {
    if (!url || typeof url !== 'string') return false;
    try {
      const parsed = new URL(url.trim());
      const host = parsed.hostname.toLowerCase();
      if (host !== 'drive.google.com' && host !== 'docs.google.com') return false;
      if (/\/folders\/[a-zA-Z0-9_-]{10,}/.test(parsed.pathname)) return true;
      if (/^\/(embeddedfolderview|folderview)\/?$/i.test(parsed.pathname)) {
        return /^[a-zA-Z0-9_-]{10,}$/.test(parsed.searchParams.get('id') || '');
      }
      return false;
    } catch {
      return false;
    }
  }

  function detectSourceType(url) {
    if (!url || typeof url !== 'string') return 'empty';
    const trimmed = url.trim();
    if (!trimmed || trimmed.includes('/example/')) return 'empty';
    try {
      const parsed = new URL(trimmed);
      const host = parsed.hostname.toLowerCase();
      if (host === 'anyflip.com' || host.endsWith('.anyflip.com')) {
        return 'anyflip';
      }
      if (isGoogleDriveFolderUrl(trimmed)) {
        return 'gdrive-folder';
      }
      return 'pdf';
    } catch {
      return 'empty';
    }
  }

  function buildProxyUrl(rawUrl, { download = false, fileName = 'ZADA-Yearbook' } = {}) {
    const params = new URLSearchParams();
    params.set('url', rawUrl);
    if (download) {
      params.set('download', '1');
      params.set('name', fileName);
    }
    return `/api/pdf-proxy?${params.toString()}`;
  }

  function formatBytes(bytes) {
    if (!bytes || !Number.isFinite(bytes)) return '';
    if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  class ZadaFlipbookInstance {
    constructor(container, options) {
      this.container = container;
      this.pdfUrl = options.pdfUrl;
      this.hdPdfUrl = options.pdfUrl;
      this.sourceType = detectSourceType(this.hdPdfUrl);
      this.isFolderMode = this.sourceType === 'gdrive-folder';

      const optionalPdfUrl =
        options.litePdfUrl && detectSourceType(options.litePdfUrl) === 'pdf'
          ? options.litePdfUrl
          : '';

      this.litePdfUrl = this.isFolderMode ? '' : optionalPdfUrl;
      this.downloadPdfUrl = this.isFolderMode ? optionalPdfUrl : this.hdPdfUrl;
      this.hasDualSources = Boolean(!this.isFolderMode && this.litePdfUrl && this.litePdfUrl !== this.hdPdfUrl);
      this.title = options.title || 'Buku Tahunan ZADA';
      this.fileName = options.fileName || 'ZADA-Yearbook';
      this.expectedPages = Number(options.expectedPages) || 0;
      this.expectedSizeBytes = Number(options.expectedSizeBytes) || 0;
      this.expectedLiteSizeBytes = Number(options.expectedLiteSizeBytes) || 0;

      this.qualityMode = 'hemat'; // Default: Hemat Kuota on open
      this.isSwitchingQuality = false;

      this.pdfDoc = null;
      this.pdfLoadingTask = null;
      this.folderPages = [];
      this.totalPages = 0;
      this.currentPage = 1; // 1-indexed
      this.zoomIdx = 0;
      this.isFullscreen = false;
      this.pageAspect = 0.707; // default A4 portrait ratio (w/h), updated from page 1
      this.pageFlip = null;
      this.pageElements = [];
      this.lruCache = new Map(); // pageNum -> { pixelWidth, canvas?, img? }
      this.inFlightRenders = new Map(); // pageNum -> { task, pixelWidth }
      this.destroyed = false;

      this._buildSkeletonUI();
      this._bindControls();
    }

    _isReady() {
      return this.isFolderMode ? this.folderPages.length > 0 : Boolean(this.pdfDoc);
    }

    _getActivePdfUrl() {
      return this.qualityMode === 'hemat' && this.litePdfUrl ? this.litePdfUrl : this.hdPdfUrl;
    }

    _getActiveSizeBytes() {
      if (this.isFolderMode) return 0;
      if (this.qualityMode === 'hemat' && this.litePdfUrl && this.expectedLiteSizeBytes) {
        return this.expectedLiteSizeBytes;
      }
      return this.expectedSizeBytes;
    }

    _formatMetaText() {
      const pageLabel = this.totalPages > 0
        ? `${this.totalPages} Halaman`
        : (this.expectedPages ? `${this.expectedPages} Halaman` : (this.isFolderMode ? 'Memuat galeri' : 'Memuat dokumen'));
      const activeSize = this._getActiveSizeBytes();
      const sizeLabel = activeSize ? ` · ${formatBytes(activeSize)}` : '';
      const modeLabel = this.qualityMode === 'hemat' ? 'Mode Hemat' : 'Mode HD';
      return `${pageLabel}${sizeLabel} · ${modeLabel}`;
    }

    _updateMetaDisplay() {
      if (this.metaEl) {
        this.metaEl.textContent = this._formatMetaText();
      }
    }

    _buildSkeletonUI() {
      const downloadBtnHtml = this.downloadPdfUrl
        ? `<a class="zada-flip-tool-btn" href="${buildProxyUrl(this.downloadPdfUrl, {
            download: true,
            fileName: this.fileName,
          })}" download="${escapeHtml(this.fileName)}.pdf" title="Unduh file PDF asli resolusi penuh">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
                <span>Unduh PDF</span>
              </a>`
        : '';

      this.container.innerHTML = `
        <div class="zada-flip-shell" tabindex="0">
          <div class="frame-bar zada-flip-topbar">
            <div class="zada-flip-topbar-left">
              <span class="zada-flip-brand">ZADA Flipbook</span>
              <span class="zada-flip-sep" aria-hidden="true">&middot;</span>
              <span class="zada-flip-meta" data-role="meta-info">${escapeHtml(this._formatMetaText())}</span>
            </div>
            <div class="zada-flip-topbar-actions">
              ${downloadBtnHtml}
              <button type="button" class="zada-flip-tool-btn" data-action="fullscreen" title="Mode Layar Penuh">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg>
                <span data-role="fs-label">Layar Penuh</span>
              </button>
            </div>
          </div>

          <div class="zada-flip-viewport" data-role="viewport">
            <div class="zada-flip-loading" data-role="loading">
              <div class="zada-flip-spinner"></div>
              <p data-role="loading-text">Membuka buku tahunan (Mode Hemat)&hellip;</p>
            </div>

            <div class="zada-flip-error" data-role="error" style="display:none;">
              <p class="zada-flip-error-title">Gagal memuat buku tahunan</p>
              <p class="zada-flip-error-msg" data-role="error-msg"></p>
              <div class="zada-flip-error-actions">
                <button type="button" class="btn btn-primary btn-sm" data-action="retry">Coba Lagi</button>
                <a class="btn btn-outline btn-sm" href="${escapeHtml(this.hdPdfUrl)}" target="_blank" rel="noopener">Buka Tautan Sumber</a>
              </div>
            </div>

            <div class="zada-flip-zoom-frame" data-role="zoom-frame" style="display:none;">
              <div class="zada-flip-book" data-role="book"></div>
              <div class="zada-flip-pan-shield" data-role="pan-shield" style="display:none;" title="Seret untuk menggeser tampilan zoom"></div>
            </div>
          </div>

          <div class="zada-flip-controls" data-role="controls">
            <div class="zada-flip-nav-group">
              <button type="button" class="zada-flip-ctrl-btn" data-action="prev" disabled aria-label="Halaman sebelumnya">
                <span aria-hidden="true">&lsaquo;</span>
                <span>Sebelumnya</span>
              </button>

              <form class="zada-flip-jump-form" data-role="jump-form">
                <label class="zada-flip-jump-label">
                  <span>Hal</span>
                  <input type="number" min="1" value="1" class="zada-flip-jump-input" data-role="page-input" aria-label="Nomor halaman" />
                  <span class="zada-flip-total" data-role="page-total">/ &mdash;</span>
                </label>
              </form>

              <button type="button" class="zada-flip-ctrl-btn" data-action="next" disabled aria-label="Halaman berikutnya">
                <span>Berikutnya</span>
                <span aria-hidden="true">&rsaquo;</span>
              </button>
            </div>

            <div class="zada-flip-tools-right">
              <div class="zada-flip-quality-group" role="group" aria-label="Pilih kualitas resolusi flipbook">
                <button type="button" class="zada-flip-quality-btn is-active" data-action="quality-hemat" aria-pressed="true" disabled title="Mode Hemat Kuota — muat halaman aktif saja">Hemat</button>
                <button type="button" class="zada-flip-quality-btn" data-action="quality-hd" aria-pressed="false" disabled title="Mode HD — ketajaman penuh dan pramuatan halaman">HD</button>
              </div>

              <div class="zada-flip-zoom-group">
                <button type="button" class="zada-flip-icon-btn" data-action="zoom-out" disabled aria-label="Perkecil">&minus;</button>
                <button type="button" class="zada-flip-zoom-readout" data-action="zoom-cycle" title="Klik untuk ubah perbesaran">100%</button>
                <button type="button" class="zada-flip-icon-btn" data-action="zoom-in" disabled aria-label="Perbesar">+</button>
              </div>
            </div>
          </div>
        </div>
      `;

      this.shellEl = this.container.querySelector('.zada-flip-shell');
      this.metaEl = this.container.querySelector('[data-role="meta-info"]');
      this.viewportEl = this.container.querySelector('[data-role="viewport"]');
      this.loadingEl = this.container.querySelector('[data-role="loading"]');
      this.loadingTextEl = this.container.querySelector('[data-role="loading-text"]');
      this.errorEl = this.container.querySelector('[data-role="error"]');
      this.errorMsgEl = this.container.querySelector('[data-role="error-msg"]');
      this.zoomFrameEl = this.container.querySelector('[data-role="zoom-frame"]');
      this.bookEl = this.container.querySelector('[data-role="book"]');
      this.panShieldEl = this.container.querySelector('[data-role="pan-shield"]');
      this.prevBtn = this.container.querySelector('[data-action="prev"]');
      this.nextBtn = this.container.querySelector('[data-action="next"]');
      this.pageInputEl = this.container.querySelector('[data-role="page-input"]');
      this.pageTotalEl = this.container.querySelector('[data-role="page-total"]');
      this.qualityHematBtn = this.container.querySelector('[data-action="quality-hemat"]');
      this.qualityHdBtn = this.container.querySelector('[data-action="quality-hd"]');
      this.zoomOutBtn = this.container.querySelector('[data-action="zoom-out"]');
      this.zoomReadoutBtn = this.container.querySelector('[data-action="zoom-cycle"]');
      this.zoomInBtn = this.container.querySelector('[data-action="zoom-in"]');
      this.fsBtn = this.container.querySelector('[data-action="fullscreen"]');
      this.fsLabelEl = this.container.querySelector('[data-role="fs-label"]');
      this.jumpFormEl = this.container.querySelector('[data-role="jump-form"]');
    }

    _bindControls() {
      this.prevBtn.addEventListener('click', () => this.prevPage());
      this.nextBtn.addEventListener('click', () => this.nextPage());

      this.jumpFormEl.addEventListener('submit', (e) => {
        e.preventDefault();
        const target = parseInt(this.pageInputEl.value, 10);
        if (!Number.isNaN(target)) {
          this.goToPage(target);
        }
      });

      this.pageInputEl.addEventListener('change', () => {
        const target = parseInt(this.pageInputEl.value, 10);
        if (!Number.isNaN(target)) {
          this.goToPage(target);
        }
      });

      if (this.qualityHematBtn) {
        this.qualityHematBtn.addEventListener('click', () => this.setQualityMode('hemat'));
      }
      if (this.qualityHdBtn) {
        this.qualityHdBtn.addEventListener('click', () => this.setQualityMode('hd'));
      }

      this.zoomOutBtn.addEventListener('click', () => this.setZoomIndex(this.zoomIdx - 1));
      this.zoomInBtn.addEventListener('click', () => this.setZoomIndex(this.zoomIdx + 1));
      this.zoomReadoutBtn.addEventListener('click', () => {
        const nextIdx = (this.zoomIdx + 1) % ZOOM_LEVELS.length;
        this.setZoomIndex(nextIdx);
      });

      this.fsBtn.addEventListener('click', () => this.toggleFullscreen());

      const retryBtn = this.container.querySelector('[data-action="retry"]');
      if (retryBtn) {
        retryBtn.addEventListener('click', () => this.init());
      }

      // Keyboard navigation when focused or fullscreen
      this._onKeyDown = (e) => {
        if (this.destroyed) return;
        const activeInside = this.shellEl.contains(document.activeElement);
        if (!activeInside && !this.isFullscreen) return;
        if (document.activeElement === this.pageInputEl) return;

        if (e.key === 'ArrowLeft') {
          e.preventDefault();
          this.prevPage();
        } else if (e.key === 'ArrowRight') {
          e.preventDefault();
          this.nextPage();
        } else if (e.key === 'Escape' && this.isFullscreen) {
          e.preventDefault();
          this.toggleFullscreen(false);
        }
      };
      document.addEventListener('keydown', this._onKeyDown);

      // Native fullscreenchange sync
      this._onFsChange = () => {
        const fsActive = document.fullscreenElement === this.shellEl;
        if (!fsActive && this.isFullscreen && !this._usingCssFullscreen) {
          this._applyFullscreenState(false);
        }
      };
      document.addEventListener('fullscreenchange', this._onFsChange);

      // Drag-to-pan on zoomed view
      let isPanning = false;
      let startX = 0;
      let startY = 0;
      let startScrollLeft = 0;
      let startScrollTop = 0;

      this.panShieldEl.addEventListener('pointerdown', (e) => {
        if (this.zoomIdx === 0) return;
        isPanning = true;
        startX = e.clientX;
        startY = e.clientY;
        startScrollLeft = this.viewportEl.scrollLeft;
        startScrollTop = this.viewportEl.scrollTop;
        this.panShieldEl.classList.add('is-grabbing');
        this.panShieldEl.setPointerCapture(e.pointerId);
      });

      this.panShieldEl.addEventListener('pointermove', (e) => {
        if (!isPanning) return;
        const dx = e.clientX - startX;
        const dy = e.clientY - startY;
        this.viewportEl.scrollLeft = startScrollLeft - dx;
        this.viewportEl.scrollTop = startScrollTop - dy;
      });

      const endPan = () => {
        if (!isPanning) return;
        isPanning = false;
        this.panShieldEl.classList.remove('is-grabbing');
      };
      this.panShieldEl.addEventListener('pointerup', endPan);
      this.panShieldEl.addEventListener('pointercancel', endPan);

      // Resize handling
      let resizeTimer = null;
      this._resizeObserver = new ResizeObserver(() => {
        if (this.destroyed || !this.pageFlip) return;
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => this._recalibrateStage(), 180);
      });
      this._resizeObserver.observe(this.viewportEl);
    }

    async _openPdfDocument(rawTargetUrl) {
      const [{ lib: pdfjsLib, assetBase }] = await Promise.all([
        loadPdfJs(),
        ensurePageFlipLoaded(),
      ]);
      const proxyUrl = buildProxyUrl(rawTargetUrl);

      // Quick preflight probe: validates access, resolves upstream URL, AND preloads first 128KB chunk
      const probe = await fetch(proxyUrl, {
        method: 'GET',
        headers: { Range: `bytes=0-${RANGE_CHUNK_SIZE - 1}` },
      });
      if (!probe.ok && probe.status !== 206) {
        let errMsg = `Gagal mengakses PDF (HTTP ${probe.status}).`;
        try {
          const j = await probe.json();
          if (j && j.error) errMsg = j.error;
        } catch {}
        throw new Error(errMsg);
      }
      const probeCt = (probe.headers.get('content-type') || '').toLowerCase();
      if (probeCt.includes('text/html')) {
        try {
          await probe.body?.cancel();
        } catch {}
        throw new Error('Endpoint /api/pdf-proxy tidak aktif atau tautan mengembalikan halaman HTML.');
      }

      const contentRange = probe.headers.get('content-range') || '';
      const rangeTotalMatch = contentRange.match(/\/(\d+)$/);
      const totalLength = rangeTotalMatch ? Number(rangeTotalMatch[1]) : 0;
      const supportsByteRange =
        probe.status === 206 &&
        Number.isFinite(totalLength) &&
        totalLength > 0 &&
        typeof pdfjsLib.PDFDataRangeTransport === 'function';

      let initialData = null;
      if (supportsByteRange) {
        const buf = await probe.arrayBuffer();
        initialData = new Uint8Array(buf);
      } else {
        try {
          await probe.body?.cancel();
        } catch {}
      }

      this.loadingTextEl.textContent =
        this.qualityMode === 'hd' ? 'Memuat indeks halaman (HD)…' : 'Memuat indeks halaman (Hemat)…';

      const docOptions = {
        rangeChunkSize: RANGE_CHUNK_SIZE,
        disableAutoFetch: true,
        disableStream: true,
        cMapUrl: `${assetBase}/cmaps/`,
        cMapPacked: true,
        standardFontDataUrl: `${assetBase}/standard_fonts/`,
        wasmUrl: `${assetBase}/wasm/`,
      };

      if (supportsByteRange && initialData && initialData.byteLength > 0) {
        const MAX_SUBRANGE_BYTES = 2621440; // 2.5 MB max per serverless/proxy HTTP call (<4.5MB Vercel cap)
        const MAX_CONCURRENT_SUBRANGES = 4;

        class ZadaRangeTransport extends pdfjsLib.PDFDataRangeTransport {
          constructor(length, firstChunk) {
            super(length, firstChunk, false);
            this._aborted = false;
            this._controllers = new Set();
            this._headChunk = firstChunk;

            // Speculatively prefetch the tail xref/trailer block while PDF.js boots its worker
            this._tailBegin = Math.max(firstChunk.byteLength, length - RANGE_CHUNK_SIZE);
            this._tailPromise =
              length > firstChunk.byteLength
                ? this._fetchSubRange(this._tailBegin, length)
                : Promise.resolve(null);
          }

          async _fetchSubRange(offset, subEnd) {
            for (let attempt = 0; attempt < 2; attempt++) {
              if (this._aborted) return null;
              const controller = new AbortController();
              this._controllers.add(controller);
              try {
                const res = await fetch(proxyUrl, {
                  method: 'GET',
                  headers: { Range: `bytes=${offset}-${subEnd - 1}` },
                  signal: controller.signal,
                });
                if (res.status >= 500 && attempt === 0) {
                  try {
                    await res.body?.cancel();
                  } catch {}
                  await new Promise((r) => setTimeout(r, 250));
                  continue;
                }
                if (!res.ok && res.status !== 206) {
                  throw new Error(`Gagal memuat bagian PDF (HTTP ${res.status}).`);
                }
                const ab = await res.arrayBuffer();
                return new Uint8Array(ab);
              } catch (err) {
                if (this._aborted || err?.name === 'AbortError') return null;
                if (attempt === 0) {
                  await new Promise((r) => setTimeout(r, 250));
                  continue;
                }
                console.warn(`[ZadaFlipbook] range fetch error ${offset}-${subEnd - 1}:`, err);
                return null;
              } finally {
                this._controllers.delete(controller);
              }
            }
            return null;
          }

          requestDataRange(begin, end) {
            if (this._aborted || begin >= end) return;
            const cappedEnd = Math.min(end, this.length);

            // Instant in-memory hit for preloaded header bytes
            if (begin >= 0 && cappedEnd <= this._headChunk.byteLength) {
              const slice = this._headChunk.slice(begin, cappedEnd);
              queueMicrotask(() => {
                if (!this._aborted) this.onDataRange(begin, slice);
              });
              return;
            }

            const fetchRangeAndEmit = async () => {
              // Reuse speculative tail prefetch if request falls inside tail window
              if (this._tailPromise && begin >= this._tailBegin && cappedEnd <= this.length) {
                const tailBuf = await this._tailPromise;
                if (this._aborted) return;
                if (tailBuf && tailBuf.byteLength >= cappedEnd - this._tailBegin) {
                  const startInTail = begin - this._tailBegin;
                  this.onDataRange(begin, tailBuf.slice(startInTail, startInTail + (cappedEnd - begin)));
                  return;
                }
              }

              const slices = [];
              for (let offset = begin; offset < cappedEnd; offset += MAX_SUBRANGE_BYTES) {
                slices.push({
                  offset,
                  subEnd: Math.min(offset + MAX_SUBRANGE_BYTES, cappedEnd),
                });
              }

              // Fast path: single <=2.5MB range
              if (slices.length === 1) {
                const chunk = await this._fetchSubRange(slices[0].offset, slices[0].subEnd);
                if (!this._aborted && chunk) {
                  this.onDataRange(begin, chunk);
                }
                return;
              }

              // PDF.js matches rangeReader by exact `begin` and closes it on the first onDataRange() call.
              // Fetch bounded <=2.5MB subranges in parallel, then assemble into one contiguous buffer for `begin`.
              const parts = new Array(slices.length);
              let cursor = 0;
              const workerCount = Math.min(MAX_CONCURRENT_SUBRANGES, slices.length);

              const runWorker = async () => {
                while (!this._aborted) {
                  const idx = cursor++;
                  if (idx >= slices.length) break;
                  const { offset, subEnd } = slices[idx];
                  const chunk = await this._fetchSubRange(offset, subEnd);
                  if (!chunk) return;
                  parts[idx] = chunk;
                }
              };

              await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
              if (this._aborted || parts.some((p) => !p)) return;

              const totalBytes = parts.reduce((sum, p) => sum + p.byteLength, 0);
              const combined = new Uint8Array(totalBytes);
              let writeOffset = 0;
              for (const part of parts) {
                combined.set(part, writeOffset);
                writeOffset += part.byteLength;
              }
              if (!this._aborted) {
                this.onDataRange(begin, combined);
              }
            };

            fetchRangeAndEmit();
          }

          abort() {
            this._aborted = true;
            for (const c of this._controllers) {
              try {
                c.abort();
              } catch {}
            }
            this._controllers.clear();
          }
        }

        docOptions.length = totalLength;
        docOptions.range = new ZadaRangeTransport(totalLength, initialData);
      } else {
        docOptions.url = proxyUrl;
      }

      const loadingTask = pdfjsLib.getDocument(docOptions);
      const doc = await loadingTask.promise;
      return { doc, loadingTask };
    }

    _loadImageCandidate(src, signal) {
      return new Promise((resolve, reject) => {
        if (signal && signal.aborted) {
          return reject(Object.assign(new Error('Aborted'), { name: 'RenderingCancelledException' }));
        }
        const img = new Image();
        img.decoding = 'async';
        img.referrerPolicy = 'no-referrer';
        img.draggable = false;

        let settled = false;
        const cleanup = () => {
          img.onload = null;
          img.onerror = null;
          if (signal) signal.removeEventListener('abort', onAbort);
        };
        const onAbort = () => {
          if (settled) return;
          settled = true;
          cleanup();
          img.src = '';
          reject(Object.assign(new Error('Aborted'), { name: 'RenderingCancelledException' }));
        };
        if (signal) signal.addEventListener('abort', onAbort, { once: true });

        img.onload = async () => {
          if (settled) return;
          try {
            if (typeof img.decode === 'function') {
              await img.decode();
            }
          } catch {}
          if (settled || (signal && signal.aborted)) {
            img.src = '';
            return;
          }
          settled = true;
          cleanup();
          resolve(img);
        };
        img.onerror = () => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new Error(`Gagal memuat gambar: ${src}`));
        };
        img.src = src;
      });
    }

    async _loadDrivePageImage(fileId, targetWidth, signal) {
      const candidates = [
        `https://lh3.googleusercontent.com/d/${encodeURIComponent(fileId)}=w${targetWidth}`,
        `https://drive.google.com/thumbnail?id=${encodeURIComponent(fileId)}&sz=w${targetWidth}`,
        `/api/drive-folder?fileId=${encodeURIComponent(fileId)}`,
      ];

      let lastErr = null;
      for (const src of candidates) {
        if (signal && signal.aborted) {
          throw Object.assign(new Error('Aborted'), { name: 'RenderingCancelledException' });
        }
        try {
          return await this._loadImageCandidate(src, signal);
        } catch (err) {
          if (err && err.name === 'RenderingCancelledException') throw err;
          lastErr = err;
        }
      }
      throw lastErr || new Error('Gambar halaman gagal dimuat.');
    }

    async _initFolderMode() {
      this.loadingTextEl.textContent = 'Membaca daftar halaman dari Google Drive…';
      const [res] = await Promise.all([
        fetch(`/api/drive-folder?url=${encodeURIComponent(this.hdPdfUrl)}`),
        ensurePageFlipLoaded(),
      ]);
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok || !Array.isArray(data.pages) || !data.pages.length) {
        throw new Error(data.error || 'Gagal membaca daftar gambar dari folder Google Drive.');
      }
      if (this.destroyed) return;

      this.folderPages = data.pages;
      this.totalPages = this.folderPages.length;
      this.pageInputEl.max = String(this.totalPages);
      this.pageTotalEl.textContent = `/ ${this.totalPages}`;
      this._updateMetaDisplay();

      const firstPage = this.folderPages[0];
      if (firstPage.width > 0 && firstPage.height > 0) {
        this.pageAspect = firstPage.width / firstPage.height;
      } else if (firstPage.id) {
        try {
          const probeImg = await this._loadDrivePageImage(firstPage.id, 1200, null);
          if (probeImg.naturalWidth > 0 && probeImg.naturalHeight > 0) {
            this.pageAspect = probeImg.naturalWidth / probeImg.naturalHeight;
          }
        } catch {}
      }
    }

    async init() {
      if (this.destroyed) return;
      this.errorEl.style.display = 'none';
      this.loadingEl.style.display = 'flex';
      this.loadingTextEl.textContent = this.isFolderMode
        ? 'Membuka galeri buku tahunan…'
        : (this.qualityMode === 'hd'
            ? 'Menghubungkan ke dokumen PDF (HD)…'
            : 'Menghubungkan ke dokumen PDF (Mode Hemat)…');

      try {
        if (this.isFolderMode) {
          await this._initFolderMode();
          if (this.destroyed) return;
        } else {
          const opened = await this._openPdfDocument(this._getActivePdfUrl());
          if (this.destroyed) {
            try {
              await opened.loadingTask.destroy();
            } catch {}
            return;
          }
          this.pdfLoadingTask = opened.loadingTask;
          this.pdfDoc = opened.doc;

          this.totalPages = this.pdfDoc.numPages;
          this.pageInputEl.max = String(this.totalPages);
          this.pageTotalEl.textContent = `/ ${this.totalPages}`;
          this._updateMetaDisplay();

          // Detect real aspect ratio from cover page 1
          const page1 = await this.pdfDoc.getPage(1);
          const vp1 = page1.getViewport({ scale: 1 });
          if (vp1.width > 0 && vp1.height > 0) {
            this.pageAspect = vp1.width / vp1.height;
          }
        }

        this._initFlipStage();
        this.loadingEl.style.display = 'none';
        this.zoomFrameEl.style.display = 'flex';
        this._updateControlStates();

        // Render initial visible spread immediately
        await this._renderWindowAround(this.currentPage);
      } catch (err) {
        console.error('[ZadaFlipbook] init error:', err);
        this.loadingEl.style.display = 'none';
        this.zoomFrameEl.style.display = 'none';
        this.errorMsgEl.textContent =
          err && err.message
            ? err.message
            : 'Buku tahunan tidak dapat dimuat saat ini. Periksa tautan sumber.';
        this.errorEl.style.display = 'flex';
      }
    }

    async setQualityMode(nextMode) {
      if (
        (nextMode !== 'hemat' && nextMode !== 'hd') ||
        this.destroyed ||
        this.isSwitchingQuality ||
        !this._isReady() ||
        nextMode === this.qualityMode
      ) {
        return;
      }

      // Folder-of-images or single-PDF edition: instant rescale & prefetch policy update
      if (this.isFolderMode || !this.hasDualSources) {
        this.qualityMode = nextMode;
        if (nextMode === 'hemat') {
          const spreadSet = new Set(this._getVisibleSpreadPages(this.currentPage));
          for (const [pNum, entry] of this.inFlightRenders.entries()) {
            if (!spreadSet.has(pNum)) {
              try {
                entry.task.cancel();
              } catch {}
              this.inFlightRenders.delete(pNum);
            }
          }
        }
        this._updateMetaDisplay();
        this._updateControlStates();
        await this._renderWindowAround(this.currentPage, true);
        return;
      }

      // Dual-source edition: seamlessly swap Lite <-> HD PDF at the exact current page
      const prevMode = this.qualityMode;
      const prevTask = this.pdfLoadingTask;
      const savedPage = this.currentPage;

      this.isSwitchingQuality = true;
      this.qualityMode = nextMode;
      this._updateControlStates();

      for (const entry of this.inFlightRenders.values()) {
        try {
          entry.task.cancel();
        } catch {}
      }
      this.inFlightRenders.clear();

      this.zoomFrameEl.style.display = 'none';
      this.loadingEl.style.display = 'flex';
      this.loadingTextEl.textContent =
        nextMode === 'hd' ? 'Beralih ke versi HD…' : 'Beralih ke versi Hemat Kuota…';

      try {
        const opened = await this._openPdfDocument(this._getActivePdfUrl());
        if (this.destroyed) {
          try {
            await opened.loadingTask.destroy();
          } catch {}
          return;
        }

        this.pdfLoadingTask = opened.loadingTask;
        this.pdfDoc = opened.doc;
        if (prevTask) {
          try {
            await prevTask.destroy();
          } catch {}
        }

        this.totalPages = this.pdfDoc.numPages;
        this.currentPage = Math.min(Math.max(1, savedPage), this.totalPages);
        this.pageInputEl.max = String(this.totalPages);
        this.pageTotalEl.textContent = `/ ${this.totalPages}`;

        const page1 = await this.pdfDoc.getPage(1);
        const vp1 = page1.getViewport({ scale: 1 });
        if (vp1.width > 0 && vp1.height > 0) {
          this.pageAspect = vp1.width / vp1.height;
        }

        this._initFlipStage();
        this.loadingEl.style.display = 'none';
        this.zoomFrameEl.style.display = 'flex';
        this._updateMetaDisplay();
        this._updateControlStates();
        await this._renderWindowAround(this.currentPage, true);
      } catch (err) {
        console.warn('[ZadaFlipbook] gagal mengganti resolusi:', err);
        this.qualityMode = prevMode;
        this.loadingEl.style.display = 'none';
        this.zoomFrameEl.style.display = 'flex';
        this._updateMetaDisplay();
        await this._renderWindowAround(this.currentPage);
      } finally {
        this.isSwitchingQuality = false;
        this._updateControlStates();
      }
    }

    _computePageDimensions() {
      const vpW = Math.max(this.viewportEl.clientWidth - 40, 280);
      const vpH = Math.max(this.viewportEl.clientHeight - 36, 260);
      const zoom = ZOOM_LEVELS[this.zoomIdx];

      // Always fit 2 pages side-by-side inside the viewport for inner spreads
      const maxSingleW = Math.floor(vpW / 2);
      let pageH = vpH;
      let pageW = Math.round(pageH * this.pageAspect);
      if (pageW > maxSingleW) {
        pageW = maxSingleW;
        pageH = Math.round(pageW / this.pageAspect);
      }

      pageW = Math.max(135, Math.round(pageW * zoom));
      pageH = Math.max(185, Math.round(pageH * zoom));
      return { pageW, pageH };
    }

    _initFlipStage() {
      if (this.pageFlip) {
        try {
          this.pageFlip.destroy();
        } catch {}
        this.pageFlip = null;
      }

      // StPageFlip.destroy() removes the target block element from DOM, so recreate it cleanly
      if (!this.bookEl || !this.bookEl.parentNode) {
        const freshBook = document.createElement('div');
        freshBook.className = 'zada-flip-book';
        freshBook.setAttribute('data-role', 'book');
        this.zoomFrameEl.insertBefore(freshBook, this.panShieldEl);
        this.bookEl = freshBook;
      }

      this.bookEl.innerHTML = '';
      this.pageElements = [];
      this.lruCache.clear();

      for (let p = 1; p <= this.totalPages; p++) {
        const pageDiv = document.createElement('div');
        pageDiv.className = 'zada-flip-page';
        pageDiv.dataset.page = String(p);
        if (p === 1 || p === this.totalPages) {
          pageDiv.dataset.density = 'hard';
        }
        pageDiv.innerHTML = `
          <div class="zada-flip-page-placeholder">
            <span class="zada-flip-page-num">${p}</span>
            <span class="zada-flip-page-hint">Memuat halaman&hellip;</span>
          </div>
        `;
        this.bookEl.appendChild(pageDiv);
        this.pageElements.push(pageDiv);
      }

      const { pageW, pageH } = this._computePageDimensions();

      if (!window.St || !window.St.PageFlip) {
        throw new Error('Library StPageFlip belum termuat.');
      }

      this.pageFlip = new window.St.PageFlip(this.bookEl, {
        width: pageW,
        height: pageH,
        size: 'fixed',
        minWidth: 135,
        maxWidth: 1600,
        minHeight: 185,
        maxHeight: 2000,
        maxShadowOpacity: 0.72,
        showCover: true,
        mobileScrollSupport: true,
        usePortrait: false,
        flippingTime: 520,
        swipeDistance: 10,
        showPageCorners: false,
        disableFlipByClick: false,
        drawShadow: true,
        startZIndex: 2,
        startPage: Math.max(0, this.currentPage - 1),
      });

      this.pageFlip.loadFromHTML(this.pageElements);
      this._patchFlipSensitivity();

      const zoom = ZOOM_LEVELS[this.zoomIdx];
      this.zoomFrameEl.style.minWidth = zoom > 1 ? `${pageW * 2 + 40}px` : '';
      this.zoomFrameEl.style.minHeight = zoom > 1 ? `${pageH + 36}px` : '';
      this._syncBookSpreadClasses(this.currentPage);

      this.pageFlip.on('flip', (e) => {
        const newPage = (Number(e.data) || 0) + 1;
        this.currentPage = Math.min(Math.max(1, newPage), this.totalPages);
        this._syncBookSpreadClasses(this.currentPage);
        this._updateControlStates();
        this._renderWindowAround(this.currentPage);
      });

      this.pageFlip.on('changeState', (e) => {
        // When user starts folding or flipping off the cover, glide into full 2-page spread position immediately
        if (this.currentPage === 1 && (e.data === 'flipping' || e.data === 'user_fold')) {
          this.bookEl.classList.remove('is-cover-front', 'is-cover-back');
          this.bookEl.classList.add('is-spread');
        } else if (e.data === 'read') {
          this._syncBookSpreadClasses(this.currentPage);
        }
      });
    }

    _patchFlipSensitivity() {
      const ctrl = this.pageFlip && typeof this.pageFlip.getFlipController === 'function'
        ? this.pageFlip.getFlipController()
        : null;
      if (!ctrl || ctrl._zadaPatched) return;
      ctrl._zadaPatched = true;

      const origStart = ctrl.start.bind(ctrl);
      ctrl.start = function (point) {
        const ok = origStart(point);
        if (ok && this.render && typeof this.render.convertToPage === 'function') {
          this._zadaStartPageX = this.render.convertToPage(point).x;
        } else {
          this._zadaStartPageX = null;
        }
        return ok;
      };

      ctrl.stopMove = function () {
        if (this.calc === null) return;
        const pos = this.calc.getPosition();
        const bounds = this.getBoundsRect();
        const cornerY = this.calc.getCorner() === 'bottom' ? bounds.height : 0;
        const startX = typeof this._zadaStartPageX === 'number' ? this._zadaStartPageX : bounds.pageWidth;
        const movedInward = startX - pos.x;

        // Complete the page turn if dragged inward by >= 16px or past 86% of outer edge
        if (pos.x <= bounds.pageWidth * 0.86 || movedInward >= 16) {
          this.animateFlippingTo(pos, { x: -bounds.pageWidth, y: cornerY }, true);
        } else {
          this.animateFlippingTo(pos, { x: bounds.pageWidth, y: cornerY }, false);
        }
      };
    }

    _syncBookSpreadClasses(pageNum) {
      if (!this.bookEl) return;
      const isZoomed = this.zoomIdx > 0;
      const isFrontCover = pageNum === 1;
      const isBackCover = this.totalPages > 1 && pageNum === this.totalPages && this.totalPages % 2 === 0;

      this.bookEl.classList.toggle('is-cover-front', isFrontCover && !isZoomed);
      this.bookEl.classList.toggle('is-cover-back', isBackCover && !isZoomed);
      this.bookEl.classList.toggle('is-spread', !isFrontCover && !isBackCover);
    }

    _recalibrateStage() {
      if (!this._isReady() || !this.totalPages) return;
      const savedPage = this.currentPage;
      this._initFlipStage();
      this.currentPage = savedPage;
      this._syncBookSpreadClasses(savedPage);
      this._updateControlStates();
      this._renderWindowAround(savedPage, true);
    }

    _getVisibleSpreadPages(centerPage) {
      const pages = new Set([centerPage]);
      if (centerPage > 1 && centerPage % 2 === 1) {
        pages.add(centerPage - 1);
      } else if (centerPage > 1 && centerPage < this.totalPages) {
        pages.add(centerPage + 1);
      }
      return Array.from(pages);
    }

    async _renderWindowAround(centerPage, forceHighRes = false) {
      if (!this._isReady() || this.destroyed) return;

      const isHemat = this.qualityMode === 'hemat';
      const spread = this._getVisibleSpreadPages(centerPage);
      const priorityQueue = [...spread];

      // Only prefetch ±2 unseen neighbor pages in HD mode; Hemat mode fetches visible spread only
      if (!isHemat) {
        for (let offset = 1; offset <= 2; offset++) {
          if (centerPage + offset <= this.totalPages && !priorityQueue.includes(centerPage + offset)) {
            priorityQueue.push(centerPage + offset);
          }
          if (centerPage - offset >= 1 && !priorityQueue.includes(centerPage - offset)) {
            priorityQueue.push(centerPage - offset);
          }
        }
      }

      const activeWindowSet = new Set(priorityQueue);

      // Cancel stale background renders outside the active window
      for (const [pNum, entry] of this.inFlightRenders.entries()) {
        if (!activeWindowSet.has(pNum)) {
          try {
            entry.task.cancel();
          } catch {}
          this.inFlightRenders.delete(pNum);
        }
      }

      // Render visible spread pages concurrently first, then neighbors (HD mode only)
      await Promise.all(spread.map((pNum) => this._ensurePageRendered(pNum, forceHighRes)));
      if (!isHemat) {
        for (const pNum of priorityQueue) {
          if (!spread.includes(pNum) && !this.destroyed) {
            this._ensurePageRendered(pNum, false);
          }
        }
      }

      this._evictOutsideLimit(activeWindowSet);
    }

    async _ensureFolderPageRendered(pageNum, pageEl, forceRescale) {
      const meta = this.folderPages[pageNum - 1];
      if (!meta || !meta.id) return;

      const isHemat = this.qualityMode === 'hemat';
      const zoom = ZOOM_LEVELS[this.zoomIdx];
      const targetWidth = isHemat
        ? (zoom > 1 ? 1800 : 1200)
        : (zoom > 1 ? 2800 : 2000);

      const cached = this.lruCache.get(pageNum);
      if (cached && !forceRescale && cached.pixelWidth >= targetWidth) {
        this.lruCache.delete(pageNum);
        this.lruCache.set(pageNum, cached);
        return;
      }
      if (cached && forceRescale && cached.pixelWidth >= targetWidth) {
        this.lruCache.delete(pageNum);
        this.lruCache.set(pageNum, cached);
        return;
      }

      const inflight = this.inFlightRenders.get(pageNum);
      if (inflight) {
        if (inflight.pixelWidth >= targetWidth) return;
        try {
          inflight.task.cancel();
        } catch {}
        this.inFlightRenders.delete(pageNum);
      }

      const controller = new AbortController();
      this.inFlightRenders.set(pageNum, {
        task: { cancel: () => controller.abort() },
        pixelWidth: targetWidth,
      });

      try {
        const img = await this._loadDrivePageImage(meta.id, targetWidth, controller.signal);
        this.inFlightRenders.delete(pageNum);
        if (this.destroyed) return;

        img.className = 'zada-flip-page-canvas zada-flip-page-img';
        img.alt = `Halaman ${pageNum}`;

        const oldMedia = pageEl.querySelector('canvas, img.zada-flip-page-img');
        if (oldMedia) {
          if (oldMedia.tagName === 'CANVAS') {
            oldMedia.width = 0;
            oldMedia.height = 0;
          } else {
            oldMedia.src = '';
          }
          oldMedia.remove();
        }
        const placeholder = pageEl.querySelector('.zada-flip-page-placeholder');
        if (placeholder) placeholder.style.display = 'none';

        pageEl.appendChild(img);

        this.lruCache.delete(pageNum);
        this.lruCache.set(pageNum, {
          pixelWidth: targetWidth,
          img,
        });
      } catch (err) {
        this.inFlightRenders.delete(pageNum);
        if (err && err.name === 'RenderingCancelledException') return;
        console.warn(`[ZadaFlipbook] gagal muat halaman gambar ${pageNum}:`, err);
      }
    }

    async _ensurePageRendered(pageNum, forceRescale = false) {
      if (this.destroyed || !this._isReady()) return;
      const pageEl = this.pageElements[pageNum - 1];
      if (!pageEl) return;

      if (this.isFolderMode) {
        return this._ensureFolderPageRendered(pageNum, pageEl, forceRescale);
      }

      const isHemat = this.qualityMode === 'hemat';
      const nativeDpr = Math.min(window.devicePixelRatio || 1, 2);
      const zoom = ZOOM_LEVELS[this.zoomIdx];
      const dpr = isHemat ? (zoom > 1 ? Math.min(nativeDpr, 1.5) : 1) : nativeDpr;
      const targetWidthCss = pageEl.clientWidth || this._computePageDimensions().pageW;

      const cached = this.lruCache.get(pageNum);
      const desiredPixelWidth = Math.round(targetWidthCss * dpr);

      if (
        cached &&
        !forceRescale &&
        Math.abs(cached.pixelWidth - desiredPixelWidth) < 40
      ) {
        // Touch LRU entry
        this.lruCache.delete(pageNum);
        this.lruCache.set(pageNum, cached);
        return;
      }

      const inflight = this.inFlightRenders.get(pageNum);
      if (inflight) {
        if (Math.abs(inflight.pixelWidth - desiredPixelWidth) < 40) return;
        try {
          inflight.task.cancel();
        } catch {}
        this.inFlightRenders.delete(pageNum);
      }

      try {
        const pdfPage = await this.pdfDoc.getPage(pageNum);
        if (this.destroyed) return;

        const baseVp = pdfPage.getViewport({ scale: 1 });
        const renderScale = Math.max(0.5, (targetWidthCss / baseVp.width) * dpr * (zoom > 1 ? 1.08 : 1));
        const viewport = pdfPage.getViewport({ scale: renderScale });

        const canvas = document.createElement('canvas');
        canvas.className = 'zada-flip-page-canvas';
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);

        const ctx = canvas.getContext('2d', { alpha: false });
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        const renderTask = pdfPage.render({
          canvasContext: ctx,
          viewport,
        });

        this.inFlightRenders.set(pageNum, {
          task: renderTask,
          pixelWidth: desiredPixelWidth,
        });

        await renderTask.promise;
        this.inFlightRenders.delete(pageNum);
        if (this.destroyed) return;

        // Clear any older canvas on this page slot
        const oldCanvas = pageEl.querySelector('canvas');
        if (oldCanvas) {
          oldCanvas.width = 0;
          oldCanvas.height = 0;
          oldCanvas.remove();
        }
        const placeholder = pageEl.querySelector('.zada-flip-page-placeholder');
        if (placeholder) placeholder.style.display = 'none';

        pageEl.appendChild(canvas);

        this.lruCache.delete(pageNum);
        this.lruCache.set(pageNum, {
          pixelWidth: desiredPixelWidth,
          canvas,
        });
      } catch (err) {
        this.inFlightRenders.delete(pageNum);
        if (err && err.name === 'RenderingCancelledException') return;
        console.warn(`[ZadaFlipbook] gagal render halaman ${pageNum}:`, err);
      }
    }

    _evictOutsideLimit(protectedSet) {
      if (this.lruCache.size <= MAX_CACHED_PAGES) return;
      for (const [pNum, entry] of this.lruCache.entries()) {
        if (this.lruCache.size <= MAX_CACHED_PAGES) break;
        if (protectedSet.has(pNum)) continue;

        if (entry && entry.canvas) {
          entry.canvas.width = 0;
          entry.canvas.height = 0;
          entry.canvas.remove();
        }
        if (entry && entry.img) {
          entry.img.src = '';
          entry.img.remove();
        }
        const pageEl = this.pageElements[pNum - 1];
        if (pageEl) {
          const placeholder = pageEl.querySelector('.zada-flip-page-placeholder');
          if (placeholder) placeholder.style.display = 'flex';
        }
        this.lruCache.delete(pNum);
      }
    }

    prevPage() {
      if (!this.pageFlip) return;
      this.pageFlip.flipPrev();
    }

    nextPage() {
      if (!this.pageFlip) return;
      this.pageFlip.flipNext();
    }

    goToPage(pageNum) {
      if (!this.pageFlip || !this.totalPages) return;
      const clamped = Math.min(Math.max(1, Math.round(pageNum)), this.totalPages);
      this.currentPage = clamped;
      this.pageFlip.turnToPage(clamped - 1);
      this._syncBookSpreadClasses(clamped);
      this._updateControlStates();
      this._renderWindowAround(clamped);
    }

    setZoomIndex(nextIdx) {
      const clamped = Math.min(Math.max(0, nextIdx), ZOOM_LEVELS.length - 1);
      if (clamped === this.zoomIdx) return;
      this.zoomIdx = clamped;
      const zoom = ZOOM_LEVELS[this.zoomIdx];

      this.panShieldEl.style.display = zoom > 1 ? 'block' : 'none';
      this.viewportEl.classList.toggle('is-zoomed', zoom > 1);
      this._updateControlStates();
      this._recalibrateStage();

      if (zoom > 1) {
        requestAnimationFrame(() => {
          if (this.currentPage === 1) {
            this.viewportEl.scrollLeft = Math.max(0, (this.viewportEl.scrollWidth - this.viewportEl.clientWidth) * 0.72);
          } else {
            this.viewportEl.scrollLeft = Math.max(0, (this.viewportEl.scrollWidth - this.viewportEl.clientWidth) * 0.5);
          }
          this.viewportEl.scrollTop = 0;
        });
      }
    }

    async toggleFullscreen(forceState) {
      const targetState = typeof forceState === 'boolean' ? forceState : !this.isFullscreen;
      if (targetState) {
        if (this.shellEl.requestFullscreen) {
          try {
            await this.shellEl.requestFullscreen();
            this._usingCssFullscreen = false;
            this._applyFullscreenState(true);
            return;
          } catch {
            // Fallback to CSS fixed fullscreen modal if browser/iframe blocks native Fullscreen API
          }
        }
        this._usingCssFullscreen = true;
        this._applyFullscreenState(true);
      } else {
        if (document.fullscreenElement === this.shellEl && document.exitFullscreen) {
          try {
            await document.exitFullscreen();
          } catch {}
        }
        this._usingCssFullscreen = false;
        this._applyFullscreenState(false);
      }
    }

    _applyFullscreenState(active) {
      this.isFullscreen = active;
      this.shellEl.classList.toggle('is-fullscreen', active);
      document.body.classList.toggle('zada-flip-fs-open', active);
      this.fsLabelEl.textContent = active ? 'Keluar Layar Penuh' : 'Layar Penuh';
      setTimeout(() => this._recalibrateStage(), 80);
    }

    _updateControlStates() {
      const hasPages = this.totalPages > 0;
      const busy = !hasPages || this.isSwitchingQuality;
      this.prevBtn.disabled = busy || this.currentPage <= 1;
      this.nextBtn.disabled = busy || this.currentPage >= this.totalPages;
      this.pageInputEl.disabled = busy;
      this.pageInputEl.value = String(this.currentPage);
      this.zoomOutBtn.disabled = busy || this.zoomIdx <= 0;
      this.zoomInBtn.disabled = busy || this.zoomIdx >= ZOOM_LEVELS.length - 1;
      this.zoomReadoutBtn.textContent = `${Math.round(ZOOM_LEVELS[this.zoomIdx] * 100)}%`;

      if (this.qualityHematBtn && this.qualityHdBtn) {
        const isHemat = this.qualityMode === 'hemat';
        this.qualityHematBtn.disabled = busy;
        this.qualityHdBtn.disabled = busy;
        this.qualityHematBtn.classList.toggle('is-active', isHemat);
        this.qualityHdBtn.classList.toggle('is-active', !isHemat);
        this.qualityHematBtn.setAttribute('aria-pressed', isHemat ? 'true' : 'false');
        this.qualityHdBtn.setAttribute('aria-pressed', !isHemat ? 'true' : 'false');

        const liteNote = this.expectedLiteSizeBytes ? ` (${formatBytes(this.expectedLiteSizeBytes)})` : '';
        const hdNote = this.expectedSizeBytes ? ` (${formatBytes(this.expectedSizeBytes)})` : '';
        this.qualityHematBtn.title = this.hasDualSources
          ? `Mode Hemat Kuota${liteNote} — muat halaman aktif tanpa pramuatan berlebih`
          : 'Mode Hemat Kuota — muat halaman aktif saja tanpa pramuatan berlebih';
        this.qualityHdBtn.title = this.hasDualSources
          ? `Mode HD${hdNote} — ketajaman penuh & pramuatan halaman sekitar`
          : 'Mode HD — ketajaman penuh (2x HiDPI) & pramuatan halaman sekitar';
      }
    }

    destroy() {
      this.destroyed = true;
      document.removeEventListener('keydown', this._onKeyDown);
      document.removeEventListener('fullscreenchange', this._onFsChange);
      if (this._resizeObserver) this._resizeObserver.disconnect();
      for (const entry of this.inFlightRenders.values()) {
        try {
          entry.task.cancel();
        } catch {}
      }
      this.inFlightRenders.clear();
      for (const entry of this.lruCache.values()) {
        if (entry && entry.canvas) {
          entry.canvas.width = 0;
          entry.canvas.height = 0;
        }
        if (entry && entry.img) {
          entry.img.src = '';
        }
      }
      this.lruCache.clear();
      if (this.pageFlip) {
        try {
          this.pageFlip.destroy();
        } catch {}
      }
      if (this.pdfLoadingTask) {
        try {
          this.pdfLoadingTask.destroy();
        } catch {}
        this.pdfLoadingTask = null;
      }
      this.pdfDoc = null;
    }
  }

  function mount(container, options) {
    const instance = new ZadaFlipbookInstance(container, options);
    instance.init();
    return instance;
  }

  window.ZadaFlipbook = {
    detectSourceType,
    buildProxyUrl,
    formatBytes,
    mount,
  };
})();
