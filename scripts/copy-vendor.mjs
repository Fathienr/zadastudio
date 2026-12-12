import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

const pdfjsSrc = path.join(rootDir, 'node_modules', 'pdfjs-dist');
const pageFlipSrc = path.join(rootDir, 'node_modules', 'page-flip');
const vendorDir = path.join(rootDir, 'vendor');

function copyFile(src, dest) {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

function copyDir(src, dest) {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dest, { recursive: true });
  fs.cpSync(src, dest, { recursive: true });
}

if (!fs.existsSync(pdfjsSrc) || !fs.existsSync(pageFlipSrc)) {
  console.error('[copy-vendor] Dependencies pdfjs-dist / page-flip not found in node_modules.');
  process.exit(1);
}

fs.rmSync(vendorDir, { recursive: true, force: true });

// PDF.js runtime build files (minified only, skipping large source maps)
const pdfjsBuildFiles = [
  'pdf.min.mjs',
  'pdf.worker.min.mjs',
  'pdf.sandbox.min.mjs',
  'pdf.renderer.min.mjs',
];
for (const file of pdfjsBuildFiles) {
  copyFile(
    path.join(pdfjsSrc, 'build', file),
    path.join(vendorDir, 'pdfjs', 'build', file)
  );
}

// PDF.js auxiliary assets (CMaps, standard fonts, WASM decoders, ICC profiles)
for (const dir of ['cmaps', 'standard_fonts', 'wasm', 'iccs']) {
  copyDir(path.join(pdfjsSrc, dir), path.join(vendorDir, 'pdfjs', dir));
}

// StPageFlip browser bundle & stylesheet
copyFile(
  path.join(pageFlipSrc, 'dist', 'js', 'page-flip.browser.js'),
  path.join(vendorDir, 'pageflip', 'dist', 'js', 'page-flip.browser.js')
);
copyFile(
  path.join(pageFlipSrc, 'src', 'Style', 'stPageFlip.css'),
  path.join(vendorDir, 'pageflip', 'src', 'Style', 'stPageFlip.css')
);

console.log('[copy-vendor] Copied pdfjs-dist and page-flip runtime assets to /vendor.');
