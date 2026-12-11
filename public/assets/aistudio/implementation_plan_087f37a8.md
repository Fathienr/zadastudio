# Standalone Project Blueprint: School Yearbook PDF Flipbook Platform (150MB Edition)

A standalone architectural and implementation plan for a separate school yearbook agency platform—transforming ~150MB print-ready PDFs hosted on Google Drive or a CDN into an instant-open `turn.js` 3D flipbook with crisp zoom, original PDF download, and Google-authenticated agency management.

---

## User Review & Critical Decisions

> [!IMPORTANT]
> **Scope Confirmation — Standalone Plan Only**: Per your clarification, this document is strictly a **standalone project blueprint** for your separate yearbook agency initiative. **No changes will be made to the current greeting-card and diary web app in this workspace.**

- **PDF Source & Distribution**: Agency admins paste a public Google Drive or direct CDN PDF link rather than storing 150MB files inside an app database.
- **Direct Reader Entry**: Shared student links open straight into the flipbook reader—with no intro splash, no envelope stage, and no background music popup.
- **Reader Controls**: Includes high-DPI zoom controls, direct page-number jump, and a one-click Original PDF download button.
- **Agency Admin Access**: Only authenticated agency administrators (Google Sign-In) can create, verify, publish, and manage school yearbook projects.
- **150MB Performance & Launch-Day Reality Check**:
  - **Linearized PDF ("Fast Web View")**: When exporting the ~150MB PDF from InDesign, Illustrator, or Canva, export with **"Optimize for Fast Web View" (Linearization)** enabled so the page index sits at the start of the file and page 1 renders in under a second.
  - **Google Drive Bandwidth Warning**: Google Drive links over 100MB trigger a virus-scan confirmation screen and can hit Google's daily download quota if hundreds of students open the yearbook on graduation day at once. A lightweight streaming proxy handles the confirmation token for small launches, while **Cloudflare R2 / BunnyCDN / S3** is strongly recommended for high-traffic school-wide releases.

---

## 1. Overview & Core Concept

- **What It Does**: Lets a school yearbook agency turn thick, photo-heavy (~150MB, 80–200+ pages) client PDFs into shareable digital flipbooks (`?yearbook=<id>`). Students flip pages immediately with 3D `turn.js` physics, zoom sharply into class photos and captions, jump to any page number, or download the original PDF file.
- **Target Audience / Persona**:
  - **Agency Admins**: Yearbook agency staff who publish client school editions, verify PDF links, and send QR codes/links to school committees.
  - **Students, Teachers & Parents**: Mobile and desktop readers who need instant access without installing apps, logging in, or waiting for a full 150MB download before reading page 1.
- **Key Value**: Prevents browser memory crashes and mobile freezes on large PDFs by streaming small byte chunks on demand and caching only visible page canvases.

---

## 2. User Experience & Visual Design

### Key User Flows

1. **Student Reader Flow (Direct Link `?yearbook=<id>`)**:
   - Opens straight into the interactive flipbook reader showing the school yearbook cover and opening spread immediately.
   - Only the active spread and ±2 neighboring pages are rendered via `pdf.js`; distant pages stay as lightweight placeholders until turned to.
   - Clean monochrome control bar provides: `Previous / Next` spread buttons, `Page __ / Total` jump input, `Zoom` (`-`, `100% / 140% / 180%`, `+`), `Fullscreen`, and `Download PDF`.
   - Zooming re-renders the active spread at higher DPI and enables smooth pan/scroll so small student names remain crisp.

2. **Agency Admin Console (Google Sign-In)**:
   - Agency staff sign in via Google Auth to manage all client school projects in one catalog (School Name, Cohort/Year, Page Count, File Size, Publish Status, Share Link).
   - Creating an edition requires pasting the Google Drive or CDN link and running a **Verify PDF Link** check, which confirms HTTP Range support, detects total page count and file size, and previews page 1 before publishing.

### Visual Identity & Theme

- **Aesthetic Direction**: Minimalist monochrome editorial viewer (`Obsidian Ink` `#09090B` & `Archival Paper` `#FAFAFA`) so vibrant student photography inside the yearbook pages stays the focal point without competing UI colors.
- **Typography & Layout**:
  - *Display*: `Playfair Display` for school names and edition titles (`text-wrap: balance`).
  - *Controls*: `Plus Jakarta Sans` single-line actions (`whitespace-nowrap shrink-0`), soft-rounded corners (`12px–16px`), and a centered floating pill glassmorphism navigation bar.
  - *Metrics*: `JetBrains Mono` / `tabular-nums` for page counters, file sizes, and zoom percentages rendered as clean unboxed text.
- **Responsive Posture**: Double-page spread (`turn.js` `double` mode) on desktop and single-page curl (`single` mode) on mobile phones, with graceful loading skeletons and clear error guidance if a Drive link is still private.

---

## 3. Key Product Decisions & Trade-Offs

- **Decision 1: HTTP Range Streaming (`pdf.js`) + `turn.js` vs. Converting PDF to 150+ Static Images**
  - *Chosen Approach*: Keep the original PDF on Google Drive/CDN and stream 64KB byte ranges via `pdf.js` into `turn.js` with a bounded LRU canvas cache (~12 pages in memory).
  - *Why*: Zero manual batch image conversion for the agency, instant publishing just by pasting a link, low browser RAM usage, and effortless `"Download Original PDF"` support from the same source URL.
  - *Trade-Off*: Requires a small server proxy when sourcing from Google Drive (due to CORS and >100MB virus-scan prompts), whereas direct CDN URLs (Cloudflare R2 / BunnyCDN) with CORS headers work even faster and handle unlimited concurrent students.

- **Decision 2: Bounded Canvas Eviction (~12 Pages) vs. Full Document Pre-Rendering**
  - *Chosen Approach*: Render only `[currentPage - 2 ... currentPage + 2]` at active display DPI, re-render the active spread at high DPI on zoom, and release older canvases beyond a 12-page LRU window.
  - *Why*: Prevents mobile Safari/Chrome tab crashes when flipping through 150-page photo-heavy yearbooks.
  - *Alternatives Considered*: Keeping every rendered page in memory (exceeds mobile GPU/RAM limits around 25–30 pages).

- **Decision 3: Google-Authenticated Agency Admin + Public Published Reads**
  - *Chosen Approach*: Store project metadata (`schoolName`, `editionTitle`, `pdfSourceUrl`, `detectedPageCount`, `detectedFileSizeBytes`, `isPublished`, `ownerId`) in Cloud Firestore with owner-only writes and `isPublished == true` public document reads.
  - *Why*: Students scan a QR code and read immediately without logging in, while only authorized agency admins can publish or modify links.

---

## 4. Technical Architecture & Data Strategy *(Technical Reference)*

### Architecture & Component Flow

```
┌────────────────────────────────────────────────────────────────────────┐
│                    Agency Production Workflow                          │
│  Export Linearized PDF (~150MB) ─► Upload to CDN / Google Drive        │
│  ─► Login Agency Console (Google Auth) ─► Verify & Publish Metadata    │
└───────────────────────────────────┬────────────────────────────────────┘
                                    │
                                    ▼
┌────────────────────────────────────────────────────────────────────────┐
│               Cloud Firestore (/yearbooks/{yearbookId})                │
│   Public get when isPublished == true  │  Admin-only list/write/delete │
└───────────────────────────────────┬────────────────────────────────────┘
                                    │
                                    ▼
┌────────────────────────────────────────────────────────────────────────┐
│                  Streaming Proxy (Node / Express)                      │
│  /api/pdf-proxy: HTTPS-only allowlist, SSRF IP block, Drive >100MB     │
│  confirm-token bypass, 206 Partial Content byte-range forwarding       │
└───────────────────────────────────┬────────────────────────────────────┘
                                    │ 64KB Range Chunks
                                    ▼
┌────────────────────────────────────────────────────────────────────────┐
│                 Direct Yearbook Reader (Student View)                  │
│  ┌──────────────────────┐    ┌──────────────────────────────────────┐  │
│  │  pdf.js Range Loader │───►│   Bounded Canvas LRU Cache (~12)     │  │
│  │  (disableAutoFetch)  │    └──────────────────┬───────────────────┘  │
│  └──────────────────────┘                       ▼                      │
│                              ┌──────────────────────────────────────┐  │
│                              │    turn.js 3D Book Flip Stage        │  │
│                              │    • Responsive Double / Single      │  │
│                              │    • High-DPI Zoom & Drag Pan        │  │
│                              │    • Page Jump + Download Original   │  │
│                              └──────────────────────────────────────┘  │
└────────────────────────────────────────────────────────────────────────┘
```

### Data Model & State

- **Yearbook Project Record (`/yearbooks/{yearbookId}`)**:
  - `id`: URL-safe slug (`^[a-zA-Z0-9_-]{3,128}$`)
  - `ownerId`: Agency admin UID
  - `isPublished`: Public visibility toggle
  - `schoolName`, `editionTitle`, `subtitle`: Editorial cover metadata
  - `pdfSourceUrl`: Verified `https://` Drive or CDN PDF link
  - `detectedPageCount`, `detectedFileSizeBytes`: Auto-verified metadata for page jump bounds and download size display
  - `createdAt`, `updatedAt`: Server timestamps
- **Reader Runtime State**:
  - `pdfDocProxy`: `pdf.js` instance configured with `disableAutoFetch: true` and `rangeChunkSize: 65536`
  - `currentPage`, `totalPages`: Synced across `turn.js` `turning`/`turned` events and the page jump control
  - `zoomLevel`: Preset scales (`1`, `1.4`, `1.8`) triggering sharp spread re-rendering

### Key Integration Notes for Future Implementation

- **Google Drive URL Normalization**: Automatically extracts `<FILE_ID>` from `/file/d/<ID>/view` or `?id=<ID>` links and resolves confirmation tokens server-side for files exceeding 100MB.
- **Launch-Day Scaling Recommendation**: Use a CORS-enabled object storage CDN (such as Cloudflare R2 or BunnyCDN) if 500+ students will open the same 150MB yearbook simultaneously during a school graduation event, keeping Google Drive as a convenient secondary or low-traffic option.
