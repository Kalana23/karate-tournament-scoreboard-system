/**
 * ============================================================
 * ELECTRON MAIN PROCESS — PRODUCTION v3
 * WKF Karate Tournament Scoreboard System  |  main.js
 * ============================================================
 * Features:
 *  - Dual-monitor auto-open (Control Console + Arena Display)
 *  - Dedicated OBS Broadcast Overlay Window + Local HTTP/SSE Server (:3845)
 *  - Official A4 PDF Match Report Export & Direct Print (printToPDF)
 *  - Native Local File System Asset Storage (userData/tournament-assets)
 *  - Persistent config.json (logos, audio, keymap, broadcast options, prefs)
 */

'use strict';

const { app, BrowserWindow, screen, ipcMain, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');

const DEFAULT_HTTP_PORT = 3845;
const LOGO_SLOT_ALIASES = {
  mainHeader: 'mainHeader',
  titleSponsor: 'titleSponsor',
  platinumPartner: 'platinumPartner',
  platinum: 'platinumPartner',
  goldPartner: 'goldPartner',
  gold: 'goldPartner',
  silverSponsor: 'silverSponsor',
  silver: 'silverSponsor',
  associationPartner: 'associationPartner',
  association: 'associationPartner',
};

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.webm': 'audio/webm',
};

let controlWindow = null;
let displayWindow = null;
let broadcastWindow = null;
let latestState = null;
let broadcastOptions = { bg: 'transparent', position: 'bottom' };

let httpServer = null;
let serverPort = DEFAULT_HTTP_PORT;
const sseClients = new Set();

/* ============================================================
   NATIVE ASSET DIRECTORY & CONFIG.JSON STORAGE
   ============================================================ */
function getAssetsRoot() {
  const root = path.join(app.getPath('userData'), 'tournament-assets');
  const logosDir = path.join(root, 'logos');
  const audioDir = path.join(root, 'audio');
  fs.mkdirSync(logosDir, { recursive: true });
  fs.mkdirSync(audioDir, { recursive: true });
  return { root, logosDir, audioDir, configPath: path.join(root, 'config.json') };
}

function readConfig() {
  const { configPath } = getAssetsRoot();
  try {
    if (fs.existsSync(configPath)) {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch (e) {
    console.warn('Could not read config.json:', e.message);
  }
  return { logos: {}, customHorn: null, keymap: null, broadcastOptions: { bg: 'transparent', position: 'bottom' }, preferences: {} };
}

function writeConfig(config) {
  const { configPath } = getAssetsRoot();
  const tmpPath = configPath + '.tmp';
  fs.writeFileSync(tmpPath, JSON.stringify(config, null, 2), 'utf8');
  fs.renameSync(tmpPath, configPath);
}

function buildAssetUrl(subdir, filename) {
  const safe = path.basename(filename);
  return `http://localhost:${serverPort}/assets/${subdir}/${encodeURIComponent(safe)}`;
}

function buildAssetsPayload() {
  const { root, logosDir, audioDir } = getAssetsRoot();
  const config = readConfig();
  const logos = {
    mainHeader: '',
    titleSponsor: '',
    platinumPartner: '',
    goldPartner: '',
    silverSponsor: '',
    associationPartner: '',
  };
  const logoNames = {};

  for (const slot of Object.keys(logos)) {
    const entry = config.logos?.[slot];
    if (entry && entry.file) {
      const fullPath = path.join(logosDir, path.basename(entry.file));
      if (fs.existsSync(fullPath)) {
        logos[slot] = buildAssetUrl('logos', entry.file);
        logoNames[slot] = entry.originalName || entry.file;
      }
    }
  }

  let customHorn = null;
  if (config.customHorn?.file) {
    const hornPath = path.join(audioDir, path.basename(config.customHorn.file));
    if (fs.existsSync(hornPath)) {
      customHorn = {
        url: buildAssetUrl('audio', config.customHorn.file),
        filename: config.customHorn.originalName || config.customHorn.file,
      };
    }
  }

  if (config.broadcastOptions && typeof config.broadcastOptions === 'object') {
    broadcastOptions = {
      bg: ['transparent', 'green', 'blue'].includes(config.broadcastOptions.bg) ? config.broadcastOptions.bg : 'transparent',
      position: ['bottom', 'top-left'].includes(config.broadcastOptions.position) ? config.broadcastOptions.position : 'bottom',
    };
  }

  return {
    logos,
    logoNames,
    customHorn,
    keymap: config.keymap || null,
    broadcastOptions,
    preferences: config.preferences || {},
    assetsDir: root,
    serverPort,
  };
}

function normalizeExt(rawExt, isAudio) {
  const clean = String(rawExt || '').toLowerCase().replace(/^\./, '').trim();
  const allowed = isAudio ? ['mp3', 'wav', 'ogg', 'm4a', 'webm'] : ['png', 'jpg', 'jpeg', 'svg'];
  if (allowed.includes(clean)) return '.' + clean;
  return isAudio ? '.mp3' : '.png';
}

function toNodeBuffer(data) {
  if (!data) return null;
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (Array.isArray(data)) return Buffer.from(data);
  if (typeof data === 'string') return Buffer.from(data, 'base64');
  return null;
}

/* ============================================================
   BUILT-IN OBS BROADCAST & ASSETS HTTP SERVER (ZERO DEPS)
   ============================================================ */
function pushSseEvent(eventName, payload) {
  if (!sseClients.size) return;
  const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(frame);
    } catch (_) {
      sseClients.delete(res);
    }
  }
}

function serveStaticFile(res, filePath, contentType) {
  fs.readFile(filePath, (err, content) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
      res.end('Not Found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': 'no-cache',
      'Access-Control-Allow-Origin': '*',
    });
    res.end(content);
  });
}

function startBroadcastHttpServer(port = DEFAULT_HTTP_PORT) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const urlObj = new URL(req.url || '/', `http://localhost:${serverPort}`);
      const pathname = decodeURIComponent(urlObj.pathname);

      // CORS preflight
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type',
        });
        res.end();
        return;
      }

      if (pathname === '/' || pathname === '/broadcast' || pathname === '/broadcast.html') {
        return serveStaticFile(res, path.join(__dirname, 'broadcast.html'), MIME_TYPES['.html']);
      }
      if (pathname === '/js/broadcast.js') {
        return serveStaticFile(res, path.join(__dirname, 'js', 'broadcast.js'), MIME_TYPES['.js']);
      }
      if (pathname === '/js/tournament.js') {
        return serveStaticFile(res, path.join(__dirname, 'js', 'tournament.js'), MIME_TYPES['.js']);
      }
      if (pathname === '/state') {
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'Access-Control-Allow-Origin': '*',
        });
        res.end(JSON.stringify({ state: latestState, options: broadcastOptions, ts: Date.now() }));
        return;
      }
      if (pathname === '/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          'Connection': 'keep-alive',
          'Access-Control-Allow-Origin': '*',
        });
        res.write(': connected\n\n');
        res.write(`event: options\ndata: ${JSON.stringify(broadcastOptions)}\n\n`);
        if (latestState) {
          res.write(`event: state\ndata: ${JSON.stringify(latestState)}\n\n`);
        }
        sseClients.add(res);
        const heartbeat = setInterval(() => {
          try { res.write(': ping\n\n'); } catch (_) { clearInterval(heartbeat); sseClients.delete(res); }
        }, 20000);
        req.on('close', () => {
          clearInterval(heartbeat);
          sseClients.delete(res);
        });
        return;
      }

      // Serve local disk-backed logos & audio for both Electron windows and OBS Browser Source
      const assetMatch = pathname.match(/^\/assets\/(logos|audio)\/([^/]+)$/);
      if (assetMatch) {
        const subdir = assetMatch[1];
        const safeFile = path.basename(assetMatch[2]);
        const { logosDir, audioDir } = getAssetsRoot();
        const targetDir = subdir === 'logos' ? logosDir : audioDir;
        const fullPath = path.join(targetDir, safeFile);
        const ext = path.extname(safeFile).toLowerCase();
        const mime = MIME_TYPES[ext] || 'application/octet-stream';
        return serveStaticFile(res, fullPath, mime);
      }

      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
      res.end('Not Found');
    });

    server.on('error', (err) => {
      if (err.code === 'EADDRINUSE' && port < DEFAULT_HTTP_PORT + 20) {
        resolve(startBroadcastHttpServer(port + 1));
      } else {
        console.warn('Broadcast HTTP server error:', err.message);
        resolve(null);
      }
    });

    server.listen(port, '127.0.0.1', () => {
      serverPort = port;
      httpServer = server;
      resolve(server);
    });
  });
}

/* ============================================================
   WINDOW MANAGEMENT (DUAL-MONITOR + BROADCAST OVERLAY)
   ============================================================ */
function createSharedWebPreferences() {
  return {
    preload: path.join(__dirname, 'preload.js'),
    contextIsolation: true,
    nodeIntegration: false,
    webSecurity: false,
  };
}

function createWindows() {
  const displays = screen.getAllDisplays();
  const primaryDisplay = screen.getPrimaryDisplay();
  const externalDisplay = displays.find(d => d.id !== primaryDisplay.id);

  // --- 1. Control Console Window (Primary Display) ---
  controlWindow = new BrowserWindow({
    x: primaryDisplay.bounds.x,
    y: primaryDisplay.bounds.y,
    width: Math.min(1440, primaryDisplay.workArea.width),
    height: Math.min(900, primaryDisplay.workArea.height),
    title: 'KUMITE DESK — Control Console',
    backgroundColor: '#0c0e14',
    webPreferences: createSharedWebPreferences(),
  });

  controlWindow.maximize();
  controlWindow.loadFile(path.join(__dirname, 'control.html'));

  // --- 2. Arena Display Window (Secondary Display / Projector) ---
  if (externalDisplay) {
    // HDMI / Secondary monitor detected -> auto-fullscreen on external display
    displayWindow = new BrowserWindow({
      x: externalDisplay.bounds.x,
      y: externalDisplay.bounds.y,
      width: externalDisplay.bounds.width,
      height: externalDisplay.bounds.height,
      fullscreen: true,
      frame: false,
      title: 'ARENA DISPLAY — External Screen',
      backgroundColor: '#050507',
      webPreferences: createSharedWebPreferences(),
    });
  } else {
    // Single monitor fallback (laptop testing mode)
    displayWindow = new BrowserWindow({
      x: primaryDisplay.bounds.x + 50,
      y: primaryDisplay.bounds.y + 50,
      width: 1280,
      height: 720,
      title: 'ARENA DISPLAY — Secondary Monitor (Windowed Test Mode)',
      backgroundColor: '#050507',
      webPreferences: createSharedWebPreferences(),
    });
  }

  displayWindow.loadFile(path.join(__dirname, 'index.html'));
  displayWindow.webContents.on('did-finish-load', () => {
    if (latestState) displayWindow.webContents.send('arena-state-update', latestState);
  });

  // Handle window close interlock
  controlWindow.on('closed', () => {
    controlWindow = null;
    if (displayWindow && !displayWindow.isDestroyed()) displayWindow.close();
    if (broadcastWindow && !broadcastWindow.isDestroyed()) broadcastWindow.close();
  });

  displayWindow.on('closed', () => {
    displayWindow = null;
  });
}

function openOrFocusBroadcastWindow() {
  if (broadcastWindow && !broadcastWindow.isDestroyed()) {
    if (broadcastWindow.isMinimized()) broadcastWindow.restore();
    broadcastWindow.focus();
    return { opened: true, focused: true, url: `http://localhost:${serverPort}/broadcast` };
  }

  broadcastWindow = new BrowserWindow({
    width: 1280,
    height: 720,
    useContentSize: true,
    autoHideMenuBar: true,
    title: 'WKF Broadcast Overlay — OBS Window Capture',
    backgroundColor: broadcastOptions.bg === 'blue' ? '#0047bb' : '#00b140',
    webPreferences: createSharedWebPreferences(),
  });

  broadcastWindow.loadFile(path.join(__dirname, 'broadcast.html'), { query: { source: 'electron' } });
  broadcastWindow.webContents.on('did-finish-load', () => {
    broadcastWindow.webContents.send('broadcast-options-update', broadcastOptions);
    if (latestState) broadcastWindow.webContents.send('arena-state-update', latestState);
  });

  broadcastWindow.on('closed', () => {
    broadcastWindow = null;
  });

  return { opened: true, focused: false, url: `http://localhost:${serverPort}/broadcast` };
}

/* ============================================================
   OFFICIAL A4 PDF MATCH REPORT GENERATOR
   ============================================================ */
function escapeHtml(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeFilenamePart(str) {
  return String(str || 'Unknown')
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32) || 'Unknown';
}

function formatClockMs(ms) {
  const safe = Math.max(0, Number(ms) || 0);
  const totalS = Math.floor(safe / 1000);
  const m = Math.floor(totalS / 60);
  const s = totalS % 60;
  const cs = Math.floor((safe % 1000) / 10);
  return `${m}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function readMainLogoDataUri() {
  try {
    const { logosDir } = getAssetsRoot();
    const config = readConfig();
    const entry = config.logos?.mainHeader;
    if (!entry?.file) return '';
    const fullPath = path.join(logosDir, path.basename(entry.file));
    if (!fs.existsSync(fullPath)) return '';
    const ext = path.extname(fullPath).toLowerCase();
    const mime = MIME_TYPES[ext] || 'image/png';
    return `data:${mime};base64,${fs.readFileSync(fullPath).toString('base64')}`;
  } catch (_) {
    return '';
  }
}

function formatPenaltiesList(pen = {}) {
  const keys = [
    ['ch1', 'CH1'],
    ['ch2', 'CH2'],
    ['ch3', 'CH3'],
    ['hc', 'HC'],
    ['h', 'H'],
  ];
  const active = keys.filter(([k]) => !!pen[k]).map(([, label]) => `<span class="pen-badge ${label === 'HC' || label === 'H' ? 'pen-danger' : 'pen-warn'}">${label}</span>`);
  return active.length ? active.join(' ') : '<span class="muted">None</span>';
}

function buildMatchReportHtml(report) {
  const mode = report.mode || 'kumite';
  const modeLabel = mode.replace(/_/g, ' ').toUpperCase();
  const isKata = mode === 'kata' || mode === 'team_kata';
  const logoSrc = readMainLogoDataUri() || (typeof report.logos?.mainHeader === 'string' && report.logos.mainHeader.startsWith('data:image/') ? report.logos.mainHeader : '');
  const nowStr = report.timestamp ? new Date(report.timestamp).toLocaleString() : new Date().toLocaleString();

  const akaDisplayName = mode === 'team_kata' ? (report.teamNames?.aka || 'AKA TEAM') : (report.akaName || 'AKA');
  const aoDisplayName = mode === 'team_kata' ? (report.teamNames?.ao || 'AO TEAM') : (report.aoName || 'AO');

  const winnerCorner = report.winner ? String(report.winner).toUpperCase() : null;
  const winnerName = winnerCorner === 'AKA' ? akaDisplayName : winnerCorner === 'AO' ? aoDisplayName : 'NO WINNER DECLARED / DRAW';
  const winReason = report.winReason || (winnerCorner ? (isKata ? `${modeLabel} (${(report.kataScoring || 'flags').toUpperCase()})` : 'OFFICIAL DECISION') : 'BOUT IN PROGRESS / TIED');

  let mainSectionHtml = '';

  if (isKata) {
    const scoringType = report.kataScoring === 'points' ? 'POINT SYSTEM' : 'FLAG SYSTEM (HANTEI)';
    const akaKata = report.kataNames?.aka || 'Not specified';
    const aoKata = report.kataNames?.ao || 'Not specified';
    const akaRoster = (report.rosters?.aka || []).filter(Boolean).join(', ');
    const aoRoster = (report.rosters?.ao || []).filter(Boolean).join(', ');

    let judgeDetailHtml = '';
    if (report.kataScoring === 'points' && report.kataResults) {
      const renderJudgeRow = (label, res) => {
        if (!res) return `<tr><td>${label}</td><td colspan="8" class="muted">Scores not published</td></tr>`;
        const cells = res.values.map((v, idx) => {
          const dropped = res.dropped?.includes(idx);
          return `<td class="${dropped ? 'dropped-mark' : ''}">J${idx + 1}: ${Number(v).toFixed(1)}</td>`;
        }).join('');
        return `<tr><td><strong>${label}</strong></td>${cells}<td class="total-cell"><strong>${Number(res.total).toFixed(1)}</strong></td></tr>`;
      };
      judgeDetailHtml = `
        <h3>Judge Panel Breakdown (${report.judgeCount || 5} Judges — Highest &amp; Lowest Dropped)</h3>
        <table class="data-table">
          <thead><tr><th>Corner</th><th colspan="${report.judgeCount || 5}">Individual Judge Marks</th><th>Final Total</th></tr></thead>
          <tbody>
            ${renderJudgeRow('AKA (RED)', report.kataResults.aka)}
            ${renderJudgeRow('AO (BLUE)', report.kataResults.ao)}
          </tbody>
        </table>`;
    } else {
      const flags = Array.isArray(report.judgeFlags) ? report.judgeFlags : Array(5).fill(null);
      const flagCells = flags.map((f, i) => `<td>J${i + 1}: <strong>${f ? f.toUpperCase() : '—'}</strong></td>`).join('');
      judgeDetailHtml = `
        <h3>5-Judge Flag Decision Breakdown</h3>
        <table class="data-table">
          <tbody><tr>${flagCells}</tr></tbody>
        </table>`;
    }

    mainSectionHtml = `
      <table class="data-table">
        <thead>
          <tr>
            <th>Corner</th>
            <th>${mode === 'team_kata' ? 'Team / Dojo' : 'Competitor'}</th>
            <th>Country</th>
            <th>Performed Kata</th>
            <th>Final Score</th>
          </tr>
        </thead>
        <tbody>
          <tr class="row-aka">
            <td><span class="corner-pill aka-pill">AKA</span></td>
            <td><strong>${escapeHtml(akaDisplayName)}</strong>${akaRoster ? `<div class="subtext">Athletes: ${escapeHtml(akaRoster)}</div>` : ''}</td>
            <td>${escapeHtml(report.akaCountry || '—')}</td>
            <td>${escapeHtml(akaKata)}</td>
            <td class="score-cell">${escapeHtml(report.displayAkaScore ?? report.akaScore ?? 0)}</td>
          </tr>
          <tr class="row-ao">
            <td><span class="corner-pill ao-pill">AO</span></td>
            <td><strong>${escapeHtml(aoDisplayName)}</strong>${aoRoster ? `<div class="subtext">Athletes: ${escapeHtml(aoRoster)}</div>` : ''}</td>
            <td>${escapeHtml(report.aoCountry || '—')}</td>
            <td>${escapeHtml(aoKata)}</td>
            <td class="score-cell">${escapeHtml(report.displayAoScore ?? report.aoScore ?? 0)}</td>
          </tr>
        </tbody>
      </table>
      <p class="meta-inline"><strong>Scoring Format:</strong> ${escapeHtml(scoringType)}${mode === 'team_kata' ? ` &nbsp;|&nbsp; <strong>Bunkai Clock Remaining:</strong> ${formatClockMs(report.bunkaiMs)}` : ''}</p>
      ${judgeDetailHtml}
    `;
  } else {
    let teamBreakdownHtml = '';
    if (mode === 'team_kumite') {
      const bouts = Array.isArray(report.teamBouts) ? report.teamBouts : [];
      const rows = bouts.length
        ? bouts.map((b, i) => `
            <tr>
              <td>Bout ${i + 1}</td>
              <td>${escapeHtml(b.akaName || 'AKA Fighter')}</td>
              <td class="center"><strong>${escapeHtml(b.akaScore)} – ${escapeHtml(b.aoScore)}</strong></td>
              <td>${escapeHtml(b.aoName || 'AO Fighter')}</td>
              <td class="center"><strong>${escapeHtml(b.winner ? b.winner.toUpperCase() : 'DRAW')}</strong></td>
              <td>${escapeHtml(b.reason || '—')}</td>
            </tr>`).join('')
        : '<tr><td colspan="6" class="center muted">No completed team bouts recorded yet.</td></tr>';
      teamBreakdownHtml = `
        <h3>Team Kumite Series Breakdown (${report.teamFormat === 5 ? '5+2' : '3+1'} Format) — Team Wins: AKA ${escapeHtml(report.akaTeamWins ?? 0)} vs AO ${escapeHtml(report.aoTeamWins ?? 0)}</h3>
        <table class="data-table">
          <thead><tr><th>#</th><th>AKA Fighter</th><th>Score</th><th>AO Fighter</th><th>Winner</th><th>Condition</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>`;
    }

    mainSectionHtml = `
      <table class="data-table">
        <thead>
          <tr>
            <th>Corner</th>
            <th>Competitor Name</th>
            <th>Country</th>
            <th>Final Score</th>
            <th>Senshu</th>
            <th>Warnings &amp; Penalties</th>
          </tr>
        </thead>
        <tbody>
          <tr class="row-aka">
            <td><span class="corner-pill aka-pill">AKA</span></td>
            <td><strong>${escapeHtml(akaDisplayName)}</strong></td>
            <td>${escapeHtml(report.akaCountry || '—')}</td>
            <td class="score-cell">${escapeHtml(report.akaScore ?? 0)}</td>
            <td class="center">${report.akaSenshu ? '<span class="senshu-pill">★ SENSHU</span>' : '<span class="muted">—</span>'}</td>
            <td>${formatPenaltiesList(report.akaPenalties)}</td>
          </tr>
          <tr class="row-ao">
            <td><span class="corner-pill ao-pill">AO</span></td>
            <td><strong>${escapeHtml(aoDisplayName)}</strong></td>
            <td>${escapeHtml(report.aoCountry || '—')}</td>
            <td class="score-cell">${escapeHtml(report.aoScore ?? 0)}</td>
            <td class="center">${report.aoSenshu ? '<span class="senshu-pill">★ SENSHU</span>' : '<span class="muted">—</span>'}</td>
            <td>${formatPenaltiesList(report.aoPenalties)}</td>
          </tr>
        </tbody>
      </table>
      <p class="meta-inline"><strong>Clock Remaining:</strong> ${formatClockMs(report.timerMs)} &nbsp;|&nbsp; <strong>Mercy Point Gap Limit:</strong> ${escapeHtml(report.pointGapLimit ?? 8)} pts</p>
      ${teamBreakdownHtml}
    `;
  }

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Official Match Report — Bout #${escapeHtml(report.boutNumber || '')}</title>
<style>
  @page { size: A4; margin: 12mm; }
  * { box-sizing: border-box; }
  body { font-family: 'Segoe UI', Arial, Helvetica, sans-serif; color: #0f172a; margin: 0; padding: 0; font-size: 11px; line-height: 1.4; }
  .report-header { display: flex; align-items: center; gap: 14px; border-bottom: 3px solid #0f172a; padding-bottom: 10px; margin-bottom: 14px; }
  .report-logo { max-height: 58px; max-width: 110px; object-fit: contain; }
  .header-text { flex: 1; }
  .tournament-title { font-size: 15px; font-weight: 900; text-transform: uppercase; letter-spacing: 0.03em; margin: 0 0 3px 0; }
  .doc-subtitle { font-size: 11px; font-weight: 700; color: #475569; letter-spacing: 0.14em; text-transform: uppercase; margin: 0; }
  .meta-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; margin-bottom: 14px; background: #f8fafc; border: 1px solid #cbd5e1; border-radius: 6px; padding: 10px; }
  .meta-item small { display: block; font-size: 9px; text-transform: uppercase; letter-spacing: 0.08em; color: #64748b; font-weight: 700; }
  .meta-item strong { font-size: 11.5px; color: #0f172a; }
  h3 { font-size: 11px; text-transform: uppercase; letter-spacing: 0.08em; color: #334155; margin: 14px 0 6px 0; border-left: 3px solid #0f172a; padding-left: 7px; }
  .data-table { width: 100%; border-collapse: collapse; margin-bottom: 8px; }
  .data-table th { background: #0f172a; color: #ffffff; text-align: left; padding: 6px 8px; font-size: 10px; text-transform: uppercase; letter-spacing: 0.06em; }
  .data-table td { border: 1px solid #cbd5e1; padding: 7px 8px; vertical-align: middle; }
  .row-aka td { background: #fef2f2; }
  .row-ao td { background: #eff6ff; }
  .corner-pill { display: inline-block; padding: 2px 8px; border-radius: 999px; font-weight: 900; font-size: 10px; color: #fff; letter-spacing: 0.08em; }
  .aka-pill { background: #dc2626; }
  .ao-pill { background: #1d4ed8; }
  .score-cell { font-size: 20px; font-weight: 900; text-align: center; font-variant-numeric: tabular-nums; }
  .total-cell { text-align: center; font-size: 13px; background: #f8fafc; }
  .dropped-mark { color: #94a3b8; text-decoration: line-through; }
  .senshu-pill { display: inline-block; background: #fef08a; color: #854d0e; border: 1px solid #ca8a04; padding: 2px 7px; border-radius: 999px; font-weight: 800; font-size: 9.5px; }
  .pen-badge { display: inline-block; padding: 1px 6px; border-radius: 4px; font-weight: 800; font-size: 9.5px; margin-right: 3px; }
  .pen-warn { background: #fef08a; color: #854d0e; border: 1px solid #eab308; }
  .pen-danger { background: #fecaca; color: #991b1b; border: 1px solid #ef4444; }
  .center { text-align: center; }
  .muted { color: #94a3b8; }
  .subtext { font-size: 9.5px; color: #475569; margin-top: 2px; }
  .meta-inline { font-size: 10.5px; color: #334155; margin: 4px 0 10px 0; }
  .result-box { margin-top: 16px; border: 2px solid #0f172a; border-radius: 8px; padding: 12px 16px; background: linear-gradient(135deg, #f8fafc, #fefce8); display: flex; justify-content: space-between; align-items: center; }
  .result-label { font-size: 9.5px; text-transform: uppercase; letter-spacing: 0.12em; color: #64748b; font-weight: 800; }
  .result-winner { font-size: 18px; font-weight: 900; color: #0f172a; margin-top: 2px; }
  .result-reason { font-size: 11px; font-weight: 700; color: #854d0e; text-transform: uppercase; letter-spacing: 0.05em; }
  .result-badge { font-size: 14px; font-weight: 900; padding: 6px 16px; border-radius: 6px; color: #ffffff; letter-spacing: 0.1em; }
  .badge-aka { background: #dc2626; }
  .badge-ao { background: #1d4ed8; }
  .badge-draw { background: #475569; }
  .signatures { margin-top: 38px; display: grid; grid-template-columns: repeat(3, 1fr); gap: 22px; }
  .sig-block { text-align: center; }
  .sig-line { border-bottom: 1.5px solid #334155; height: 34px; margin-bottom: 6px; }
  .sig-title { font-size: 10px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.08em; color: #334155; }
  .sig-sub { font-size: 9px; color: #64748b; }
  .footer-stamp { margin-top: 24px; padding-top: 8px; border-top: 1px solid #e2e8f0; display: flex; justify-content: space-between; font-size: 9px; color: #64748b; }
</style>
</head>
<body>
  <div class="report-header">
    ${logoSrc ? `<img class="report-logo" src="${logoSrc}" alt="Tournament Logo">` : ''}
    <div class="header-text">
      <div class="tournament-title">${escapeHtml(report.tournamentName || 'WKF KARATE TOURNAMENT')}</div>
      <p class="doc-subtitle">Official Match Result Report</p>
    </div>
  </div>

  <div class="meta-grid">
    <div class="meta-item"><small>Date &amp; Time</small><strong>${escapeHtml(nowStr)}</strong></div>
    <div class="meta-item"><small>Tatami / Ring</small><strong>${escapeHtml(report.tatamiName || 'TATAMI 1')}</strong></div>
    <div class="meta-item"><small>Bout Number</small><strong>#${escapeHtml(report.boutNumber || '—')}</strong></div>
    <div class="meta-item"><small>Discipline / Mode</small><strong>${escapeHtml(modeLabel)}</strong></div>
    <div class="meta-item"><small>Category</small><strong>${escapeHtml(String(report.categoryText || '').replace(/^Category:\s*/i, '') || '—')}</strong></div>
    <div class="meta-item"><small>Pool / Division</small><strong>${escapeHtml(report.poolText || '—')}</strong></div>
    <div class="meta-item"><small>Round</small><strong>${escapeHtml(report.roundLabel || '—')}</strong></div>
    <div class="meta-item"><small>Ruleset</small><strong>${escapeHtml(report.rulesetText || 'WKF')}</strong></div>
  </div>

  <h3>Match Summary</h3>
  ${mainSectionHtml}

  <div class="result-box">
    <div>
      <div class="result-label">Official Verdict</div>
      <div class="result-winner">${escapeHtml(winnerName)}</div>
      <div class="result-reason">${escapeHtml(winReason)}</div>
    </div>
    <div class="result-badge ${winnerCorner === 'AKA' ? 'badge-aka' : winnerCorner === 'AO' ? 'badge-ao' : 'badge-draw'}">
      ${winnerCorner ? `${winnerCorner} WINS` : 'UNDECIDED'}
    </div>
  </div>

  <div class="signatures">
    <div class="sig-block">
      <div class="sig-line"></div>
      <div class="sig-title">Tatami Chief Referee</div>
      <div class="sig-sub">Name &amp; Signature</div>
    </div>
    <div class="sig-block">
      <div class="sig-line"></div>
      <div class="sig-title">Match Table Official</div>
      <div class="sig-sub">Name &amp; Signature</div>
    </div>
    <div class="sig-block">
      <div class="sig-line"></div>
      <div class="sig-title">Scoreboard Operator</div>
      <div class="sig-sub">Name &amp; Signature</div>
    </div>
  </div>

  <div class="footer-stamp">
    <span>WKF Karate Tournament Scoreboard System</span>
    <span>Generated: ${escapeHtml(nowStr)}</span>
  </div>
</body>
</html>`;
}

async function createHiddenReportWindow(reportData) {
  const html = buildMatchReportHtml(reportData || {});
  const tempFile = path.join(os.tmpdir(), `wkf-report-${Date.now()}-${Math.random().toString(36).slice(2)}.html`);
  fs.writeFileSync(tempFile, html, 'utf8');

  const hiddenWin = new BrowserWindow({
    show: false,
    width: 794,
    height: 1123,
    webPreferences: {
      offscreen: true,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  await hiddenWin.loadFile(tempFile);
  return { hiddenWin, tempFile };
}

function cleanupTempReport(hiddenWin, tempFile) {
  try { if (hiddenWin && !hiddenWin.isDestroyed()) hiddenWin.destroy(); } catch (_) {}
  try { if (tempFile && fs.existsSync(tempFile)) fs.unlinkSync(tempFile); } catch (_) {}
}

/* ============================================================
   IPC COMMUNICATION & HARDWARE BRIDGES
   ============================================================ */

// 1. Zero-lag direct state broadcast to Arena Display, Broadcast Window & OBS SSE clients
ipcMain.on('broadcast-state-instant', (event, state) => {
  if (controlWindow && event.sender !== controlWindow.webContents) return;
  latestState = state;
  if (displayWindow && !displayWindow.isDestroyed()) {
    displayWindow.webContents.send('arena-state-update', state);
  }
  if (broadcastWindow && !broadcastWindow.isDestroyed()) {
    broadcastWindow.webContents.send('arena-state-update', state);
  }
  pushSseEvent('state', state);
});

// 2. Arena Bunkai action routing
ipcMain.on('bunkai-action', (event, action) => {
  if (event.sender !== displayWindow?.webContents || !['start', 'stop', 'reset'].includes(action)) return;
  if (controlWindow && !controlWindow.isDestroyed()) controlWindow.webContents.send('bunkai-action', action);
});

// 3. Direct buzzer audio event forwarding
ipcMain.on('broadcast-buzzer-instant', (_event, buzzerData) => {
  if (displayWindow && !displayWindow.isDestroyed()) {
    displayWindow.webContents.send('arena-buzzer-trigger', buzzerData);
  }
});

// 4. Feature 1: OBS Broadcast Window & Options
ipcMain.handle('open-broadcast-window', () => openOrFocusBroadcastWindow());

ipcMain.handle('get-broadcast-info', () => ({
  url: `http://localhost:${serverPort}/broadcast`,
  stateUrl: `http://localhost:${serverPort}/state`,
  port: serverPort,
  running: Boolean(httpServer && httpServer.listening),
  overlayOpen: Boolean(broadcastWindow && !broadcastWindow.isDestroyed()),
  options: broadcastOptions,
}));

ipcMain.on('broadcast-options-update', (_event, opts) => {
  if (!opts || typeof opts !== 'object') return;
  broadcastOptions = {
    bg: ['transparent', 'green', 'blue'].includes(opts.bg) ? opts.bg : broadcastOptions.bg,
    position: ['bottom', 'top-left'].includes(opts.position) ? opts.position : broadcastOptions.position,
  };
  try {
    const config = readConfig();
    config.broadcastOptions = broadcastOptions;
    writeConfig(config);
  } catch (_) {}
  if (broadcastWindow && !broadcastWindow.isDestroyed()) {
    broadcastWindow.webContents.send('broadcast-options-update', broadcastOptions);
  }
  pushSseEvent('options', broadcastOptions);
});

// 5. Feature 2: Official PDF Match Report Export & Direct Print
ipcMain.handle('export-match-pdf', async (_event, reportData) => {
  let hiddenWin = null;
  let tempFile = null;
  try {
    const akaPart = sanitizeFilenamePart(reportData?.mode === 'team_kata' ? reportData?.teamNames?.aka : reportData?.akaName);
    const aoPart = sanitizeFilenamePart(reportData?.mode === 'team_kata' ? reportData?.teamNames?.ao : reportData?.aoName);
    const boutPart = sanitizeFilenamePart(reportData?.boutNumber || 'Match');
    const defaultFilename = `Bout_${boutPart}_${akaPart}_vs_${aoPart}_Report.pdf`;

    const saveRes = await dialog.showSaveDialog(controlWindow || undefined, {
      title: 'Export Official Match Report (PDF)',
      defaultPath: path.join(app.getPath('documents'), defaultFilename),
      filters: [{ name: 'PDF Document', extensions: ['pdf'] }],
    });

    if (saveRes.canceled || !saveRes.filePath) {
      return { success: false, canceled: true };
    }

    ({ hiddenWin, tempFile } = await createHiddenReportWindow(reportData));
    const pdfBuffer = await hiddenWin.webContents.printToPDF({
      pageSize: 'A4',
      printBackground: true,
      margins: { top: 0.4, bottom: 0.4, left: 0.4, right: 0.4 },
    });

    fs.writeFileSync(saveRes.filePath, pdfBuffer);
    return { success: true, path: saveRes.filePath };
  } catch (e) {
    return { success: false, error: e.message };
  } finally {
    cleanupTempReport(hiddenWin, tempFile);
  }
});

ipcMain.handle('print-match-report', async (_event, reportData) => {
  let hiddenWin = null;
  let tempFile = null;
  try {
    ({ hiddenWin, tempFile } = await createHiddenReportWindow(reportData));
    const result = await new Promise((resolve) => {
      hiddenWin.webContents.print({ silent: false, printBackground: true }, (success, failureReason) => {
        resolve({ success, error: failureReason || null });
      });
    });
    return result;
  } catch (e) {
    return { success: false, error: e.message };
  } finally {
    cleanupTempReport(hiddenWin, tempFile);
  }
});

// 6. Feature 3: Native Local File System Asset & Config Storage
ipcMain.handle('save-asset', async (_event, { slotName, filePath, buffer, extension, originalName } = {}) => {
  try {
    const isAudio = slotName === 'customHorn';
    const canonicalSlot = isAudio ? 'customHorn' : LOGO_SLOT_ALIASES[slotName];
    if (!canonicalSlot) return { success: false, error: `Unknown asset slot: ${slotName}` };

    const { logosDir, audioDir } = getAssetsRoot();
    const targetDir = isAudio ? audioDir : logosDir;
    const subdir = isAudio ? 'audio' : 'logos';
    const inferredExt = extension || (filePath ? path.extname(filePath) : (originalName ? path.extname(originalName) : ''));
    const ext = normalizeExt(inferredExt, isAudio);
    const filename = `${canonicalSlot}_${Date.now()}${ext}`;
    const destPath = path.join(targetDir, filename);

    if (filePath && typeof filePath === 'string' && fs.existsSync(filePath)) {
      fs.copyFileSync(filePath, destPath);
    } else {
      const nodeBuf = toNodeBuffer(buffer);
      if (!nodeBuf || !nodeBuf.length) return { success: false, error: 'Empty asset payload.' };
      fs.writeFileSync(destPath, nodeBuf);
    }

    const config = readConfig();
    if (isAudio) {
      if (config.customHorn?.file) {
        const oldPath = path.join(audioDir, path.basename(config.customHorn.file));
        if (fs.existsSync(oldPath)) try { fs.unlinkSync(oldPath); } catch (_) {}
      }
      config.customHorn = { file: filename, originalName: originalName || filename };
    } else {
      config.logos = config.logos || {};
      const prev = config.logos[canonicalSlot];
      if (prev?.file) {
        const oldPath = path.join(logosDir, path.basename(prev.file));
        if (fs.existsSync(oldPath)) try { fs.unlinkSync(oldPath); } catch (_) {}
      }
      config.logos[canonicalSlot] = { file: filename, originalName: originalName || filename };
    }

    writeConfig(config);
    return {
      success: true,
      slotName: canonicalSlot,
      filename,
      originalName: originalName || filename,
      url: buildAssetUrl(subdir, filename),
    };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('remove-asset', async (_event, slotName) => {
  try {
    const isAudio = slotName === 'customHorn';
    const canonicalSlot = isAudio ? 'customHorn' : LOGO_SLOT_ALIASES[slotName];
    if (!canonicalSlot) return { success: false, error: `Unknown asset slot: ${slotName}` };

    const { logosDir, audioDir } = getAssetsRoot();
    const config = readConfig();

    if (isAudio) {
      if (config.customHorn?.file) {
        const oldPath = path.join(audioDir, path.basename(config.customHorn.file));
        if (fs.existsSync(oldPath)) try { fs.unlinkSync(oldPath); } catch (_) {}
      }
      config.customHorn = null;
    } else if (config.logos?.[canonicalSlot]) {
      const prev = config.logos[canonicalSlot];
      if (prev?.file) {
        const oldPath = path.join(logosDir, path.basename(prev.file));
        if (fs.existsSync(oldPath)) try { fs.unlinkSync(oldPath); } catch (_) {}
      }
      delete config.logos[canonicalSlot];
    }

    writeConfig(config);
    return { success: true, slotName: canonicalSlot };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('load-assets-config', async () => buildAssetsPayload());

ipcMain.handle('save-config', async (_event, partial) => {
  try {
    const config = readConfig();
    if (partial && typeof partial === 'object') {
      if (partial.keymap && typeof partial.keymap === 'object') config.keymap = partial.keymap;
      if (partial.broadcastOptions && typeof partial.broadcastOptions === 'object') {
        config.broadcastOptions = partial.broadcastOptions;
        broadcastOptions = {
          bg: ['transparent', 'green', 'blue'].includes(partial.broadcastOptions.bg) ? partial.broadcastOptions.bg : broadcastOptions.bg,
          position: ['bottom', 'top-left'].includes(partial.broadcastOptions.position) ? partial.broadcastOptions.position : broadcastOptions.position,
        };
      }
      if (partial.preferences && typeof partial.preferences === 'object') {
        config.preferences = { ...(config.preferences || {}), ...partial.preferences };
      }
    }
    writeConfig(config);
    return { success: true };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

// 7. Existing CSV match result exporter
ipcMain.handle('export-result', async (_event, rowData) => {
  try {
    const localDir = process.cwd();
    let targetPath = path.join(localDir, 'results.csv');
    const header = 'Bout,AKA Name,AKA Country,AO Name,AO Country,AKA Score,AO Score,Winner,Win Reason,Timestamp\n';

    if (!fs.existsSync(targetPath)) {
      try {
        fs.writeFileSync(targetPath, header, 'utf8');
      } catch (_err) {
        targetPath = path.join(app.getPath('userData'), 'results.csv');
        if (!fs.existsSync(targetPath)) {
          fs.writeFileSync(targetPath, header, 'utf8');
        }
      }
    }

    fs.appendFileSync(targetPath, rowData + '\n', 'utf8');
    return { success: true, path: targetPath };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

// Legacy buzzer IPC handlers kept for backward compatibility
ipcMain.handle('save-buzzer', async (_event, { name, buffer }) => {
  try {
    const { audioDir } = getAssetsRoot();
    const ext = normalizeExt(path.extname(name || '.mp3'), true);
    const filename = `customHorn_${Date.now()}${ext}`;
    const filePath = path.join(audioDir, filename);
    fs.writeFileSync(filePath, toNodeBuffer(buffer));
    const config = readConfig();
    if (config.customHorn?.file) {
      const oldPath = path.join(audioDir, path.basename(config.customHorn.file));
      if (fs.existsSync(oldPath)) try { fs.unlinkSync(oldPath); } catch (_) {}
    }
    config.customHorn = { file: filename, originalName: name || filename };
    writeConfig(config);
    return { success: true, path: filePath, url: buildAssetUrl('audio', filename) };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('load-buzzer', async () => {
  try {
    const { audioDir } = getAssetsRoot();
    const config = readConfig();
    if (config.customHorn?.file) {
      const fullPath = path.join(audioDir, path.basename(config.customHorn.file));
      if (fs.existsSync(fullPath)) return fs.readFileSync(fullPath).toString('base64');
    }
    return null;
  } catch (_) {
    return null;
  }
});

// Native CSV File Selection Dialog
ipcMain.handle('open-csv-dialog', async () => {
  try {
    const result = await dialog.showOpenDialog(controlWindow || undefined, {
      title: 'Select Tournament Bouts CSV',
      filters: [{ name: 'CSV Files', extensions: ['csv', 'txt'] }],
      properties: ['openFile'],
    });

    if (result.canceled || result.filePaths.length === 0) {
      return { canceled: true };
    }

    const filePath = result.filePaths[0];
    const content = fs.readFileSync(filePath, 'utf8');
    return { canceled: false, path: filePath, content };
  } catch (e) {
    return { canceled: true, error: e.message };
  }
});

/* ============================================================
   APP LIFECYCLE
   ============================================================ */
app.whenReady().then(async () => {
  getAssetsRoot();
  await startBroadcastHttpServer(DEFAULT_HTTP_PORT);
  buildAssetsPayload(); // hydrate saved broadcastOptions
  createWindows();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindows();
  });
});

app.on('before-quit', () => {
  for (const res of sseClients) {
    try { res.end(); } catch (_) {}
  }
  sseClients.clear();
  if (httpServer) {
    try { httpServer.close(); } catch (_) {}
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
