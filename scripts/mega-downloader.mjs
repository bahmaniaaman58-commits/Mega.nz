// MEGA folder downloader — GitHub Actions runner
// Fixed: no handleRetries callback (megajs 1.3.10 signature mismatch)

import { createWriteStream, existsSync, mkdirSync, statSync, writeFileSync, unlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { mkdir } from "node:fs/promises";
import { File } from "megajs";

const MEGA_LINK = process.env.MEGA_LINK;
const CONCURRENCY = Math.max(1, parseInt(process.env.CONCURRENCY || "64", 10));
const MAX_CONN_PER_FILE = Math.max(1, parseInt(process.env.MAX_CONN_PER_FILE || "4", 10));
const MAX_FILES = parseInt(process.env.MAX_FILES || "0", 10);
const FILTER = (process.env.FILTER || "").split(",").map(s => s.trim().toLowerCase()).filter(Boolean);
const OUTPUT_DIR = resolve("downloads");
const REPORT_PATH = resolve("download-report.json");

if (!MEGA_LINK) { console.error("MEGA_LINK is required"); process.exit(2); }

const VIDEO_EXTS = new Set("mp4 mkv avi mov wmv flv webm m4v ts 3gp mpg mpeg m2ts vob".split(" "));
const PIC_EXTS = new Set("jpg jpeg png gif webp bmp tiff tif heic heif raw cr2 nef arw dng avif".split(" "));

function classify(name) {
  const m = /\.([a-z0-9]+)$/i.exec(name || "");
  if (!m) return "other";
  const e = m[1].toLowerCase();
  if (VIDEO_EXTS.has(e)) return "video";
  if (PIC_EXTS.has(e)) return "pic";
  return "other";
}
function safeSegment(name) {
  return String(name || "file").replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, "_").replace(/[ .]+$/g, "").slice(0, 200) || "file";
}
function human(n) {
  if (n < 1024) return `${n} B`;
  const u = ["KB","MB","GB","TB"]; let i = -1, x = n;
  do { x /= 1024; i++; } while (x >= 1024 && i < u.length - 1);
  return `${x.toFixed(2)} ${u[i]}`;
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();

function validateMegaLink(link) {
  const raw = String(link || "").trim();
  if (!raw) throw new Error("MEGA_LINK is empty");
  if (!/^https?:\/\/(www\.)?mega\.(nz|co\.nz)\/(folder|file)\//i.test(raw))
    throw new Error("Not a valid MEGA folder/file URL: " + raw.slice(0, 80));
  if (raw.indexOf("#") < 0) throw new Error("Link missing #key part");
  return raw;
}

function flatten(root, basePath = "") {
  const out = [];
  const walk = (node, prefix) => {
    for (const child of node.children || []) {
      const seg = safeSegment(child.name);
      const p = prefix ? `${prefix}/${seg}` : seg;
      if (child.directory) walk(child, p);
      else out.push({ file: child, path: p, size: child.size || 0, type: classify(child.name || seg), name: child.name || seg });
    }
  };
  walk(root, basePath);
  return out;
}

async function downloadOne(entry, stats) {
  const dest = join(OUTPUT_DIR, entry.path);
  await mkdir(dirname(dest), { recursive: true });

  if (existsSync(dest)) {
    try {
      const sz = statSync(dest).size;
      if (sz === entry.size) { stats.skipped += 1; return { ...entry, status: "skipped", bytes: sz }; }
    } catch {}
  }

  const maxAttempts = 8;
  let lastErr = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const started = Date.now();
    let written = 0;

    try {
      const ws = createWriteStream(dest, { flags: "w" });

      await new Promise((resolvePromise, rejectPromise) => {
        let stream;
        try {
          stream = entry.file.download({
            maxConnections: MAX_CONN_PER_FILE,
            initialChunkSize: 1024 * 1024,
            maxChunkSize: 4 * 1024 * 1024
          });
        } catch (e) { rejectPromise(e); return; }

        stream.on("data", chunk => { written += chunk.length; });
        stream.on("error", err => { try { ws.destroy(); } catch {} rejectPromise(err); });
        stream.on("end", () => ws.end());
        stream.pipe(ws);
        ws.on("finish", () => resolvePromise());
        ws.on("error", err => rejectPromise(err));
      });

      if (entry.size > 0 && written !== entry.size)
        throw new Error(`size mismatch: wrote ${written}, expected ${entry.size}`);

      stats.downloaded += 1;
      stats.bytesDownloaded += written;
      const speed = written / ((Date.now() - started) / 1000 || 1);
      console.log(`OK   [${stats.downloaded + stats.skipped}/${stats.total}] ${entry.path} (${human(written)}, ${human(speed)}/s)`);
      return { ...entry, status: "ok", bytes: written, attempts: attempt };
    } catch (err) {
      lastErr = err;
      const msg = String(err && err.message ? err.message : err);
      const isQuota = /509|overquota|quota|bandwidth|ratelimit|429/i.test(msg);
      console.log(`FAIL ${entry.path} attempt ${attempt}/${maxAttempts}: ${msg}`);
      try { if (existsSync(dest)) unlinkSync(dest); } catch {}
      if (attempt < maxAttempts) await sleep(isQuota ? 15000 * attempt : 1500 * attempt);
    }
  }

  stats.failed += 1;
  console.log(`GAVE UP ${entry.path}: ${lastErr && lastErr.message ? lastErr.message : lastErr}`);
  return { ...entry, status: "failed", error: String(lastErr && lastErr.message ? lastErr.message : lastErr) };
}

async function main() {
  console.log(`[${nowIso()}] Starting MEGA folder test`);
  const link = validateMegaLink(MEGA_LINK);
  console.log(`Link: ${link.replace(/#.*/, "#<redacted>")}`);
  console.log(`Concurrency: ${CONCURRENCY}, maxConnections/file: ${MAX_CONN_PER_FILE}`);

  mkdirSync(OUTPUT_DIR, { recursive: true });
  console.log("Loading link attributes...");
  const root = await File.fromURL(link).loadAttributes();
  console.log(`Root: ${root.name} (directory=${root.directory})`);

  let entries = root.directory ? flatten(root) : [{ file: root, path: safeSegment(root.name), size: root.size || 0, type: classify(root.name), name: root.name }];
  if (FILTER.length) entries = entries.filter(e => { const m = /\.([a-z0-9]+)$/i.exec(e.name || ""); return m && FILTER.includes(m[1].toLowerCase()); });
  if (MAX_FILES > 0) entries = entries.slice(0, MAX_FILES);

  const totalBytes = entries.reduce((s, e) => s + e.size, 0);
  console.log(`Files: ${entries.length}, total: ${human(totalBytes)}`);

  const stats = { total: entries.length, downloaded: 0, skipped: 0, failed: 0, bytesDownloaded: 0, startedAt: nowIso(), concurrency: CONCURRENCY };
  const queue = entries.slice();
  const results = [];
  const workers = [];
  for (let i = 0; i < Math.min(CONCURRENCY, queue.length || 1); i++) {
    workers.push((async () => {
      while (queue.length) {
        const entry = queue.shift();
        if (!entry) break;
        const res = await downloadOne(entry, stats);
        results.push({ path: res.path, size: res.size, type: res.type, status: res.status, bytes: res.bytes ?? 0, attempts: res.attempts ?? 0, error: res.error || null });
      }
    })());
  }
  await Promise.all(workers);

  const report = { link: link.replace(/#.*/, "#<redacted>"), startedAt: stats.startedAt, finishedAt: nowIso(), concurrency: CONCURRENCY, maxConnectionsPerFile: MAX_CONN_PER_FILE, totalFiles: entries.length, downloaded: stats.downloaded, skipped: stats.skipped, failed: stats.failed, bytesDownloaded: stats.bytesDownloaded, totalBytes, results };
  writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2));
  console.log(`SUMMARY: ${stats.downloaded} downloaded, ${stats.skipped} skipped, ${stats.failed} failed, ${human(stats.bytesDownloaded)}`);
  if (stats.failed > 0) process.exitCode = 1;
}

main().catch(err => {
  console.error("FATAL ERROR:");
  console.error(err && err.stack ? err.stack : String(err));
  try { writeFileSync(REPORT_PATH, JSON.stringify({ fatal: String(err && err.message ? err.message : err), stack: err && err.stack ? err.stack : null, at: nowIso() }, null, 2)); } catch {}
  process.exitCode = 1;
});
