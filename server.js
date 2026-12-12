import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { handlePdfProxy, handlePdfVerify, handleDriveFolder } from './api/_pdf-shared.js';
import { handleGcalEvents } from './api/gcal-events.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = Number(process.env.PORT) || 3000;

app.use('/api', express.json({ limit: '64kb' }));

// Health check endpoint for container probes and warmups
app.get('/health', (req, res) => {
  res.status(200).json({ status: 'healthy', timestamp: new Date().toISOString() });
});

/* ==========================================================================
   PDF Streaming & Admin Verification API Routes
   ========================================================================== */

app.all('/api/pdf-proxy', handlePdfProxy);
app.post('/api/pdf-verify', handlePdfVerify);
app.all('/api/drive-folder', handleDriveFolder);
app.all('/api/gcal-events', handleGcalEvents);

/* ==========================================================================
   Vendor Assets & Static Site Serving
   ========================================================================== */

app.use('/vendor/pdfjs', express.static(path.join(__dirname, 'node_modules/pdfjs-dist'), { maxAge: '7d' }));
app.use('/vendor/pageflip', express.static(path.join(__dirname, 'node_modules/page-flip'), { maxAge: '7d' }));

// Disable caching for development environment HTML/JS/CSS
app.use((req, res, next) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.set('Pragma', 'no-cache');
  res.set('Expires', '0');
  next();
});

// Serve static assets with automatic .html extension resolution
app.use(express.static(__dirname, {
  extensions: ['html', 'htm'],
  maxAge: 0,
  etag: false,
  lastModified: false
}));

// Explicit HTML page routes
const pages = [
  'index',
  'studio',
  'photobooth',
  'yearbook',
  'school',
  'progress',
  'admin-login',
  'admin-dashboard',
  'admin-invoice',
  'owner-login',
  'owner'
];

pages.forEach((page) => {
  app.get(`/${page}`, (req, res) => {
    res.sendFile(path.join(__dirname, `${page}.html`));
  });
});

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

// Fallback for client-side navigation
app.use((req, res, next) => {
  if (req.method === 'GET' && req.accepts('html')) {
    res.sendFile(path.join(__dirname, 'index.html'));
  } else {
    next();
  }
});

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server listening on http://0.0.0.0:${PORT}`);
  console.log(`➜  Local:   http://localhost:${PORT}/`);
});

process.on('SIGTERM', () => {
  server.close(() => {
    process.exit(0);
  });
});
