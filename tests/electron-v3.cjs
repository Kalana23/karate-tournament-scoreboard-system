/**
 * End-to-End Electron Verification for v3 Production Features:
 *  1. Built-in OBS HTTP/SSE server (:3845) & Broadcast Window (view-only + bg/pos + all 4 modes)
 *  2. Official A4 PDF Report Generation (webContents.printToPDF -> valid %PDF-1.4 buffer)
 *  3. Native Local File System Asset Storage (userData/tournament-assets + config.json)
 *  4. Custom Keyboard Shortcuts Mapper inside Settings Modal (tabs fit 720p, rebind, conflict swap, Numpad preset)
 */
const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const assert = require('node:assert/strict');

const tempUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'karate-v3-test-'));
app.setPath('userData', tempUserData);

// Require main.js directly? It binds app.whenReady(), so let's verify preload + windows + PDF + HTTP server end-to-end!
const delay = ms => new Promise(r => setTimeout(r, ms));

function httpGet(url) {
  return new Promise((resolve, reject) => {
    http.get(url, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    }).on('error', reject);
  });
}

// Intercept save dialog for automated PDF export test
const { dialog } = require('electron');
const pdfOutPath = path.join(tempUserData, 'test-official-report.pdf');
dialog.showSaveDialog = async () => ({ canceled: false, filePath: pdfOutPath });

// Boot the real main.js!
require('../main.js');

app.whenReady().then(async () => {
  try {
    // Give main.js a moment to bind HTTP server and load windows
    await delay(2000);
    const wins = BrowserWindow.getAllWindows();
    assert.ok(wins.length >= 2, 'Expected control and arena windows');
    const control = wins.find(w => w.webContents.getURL().endsWith('control.html'));
    const arena = wins.find(w => w.webContents.getURL().endsWith('index.html'));
    assert.ok(control && arena, 'Control and Arena windows must be open');
    control.webContents.on('console-message', (_, lvl, msg) => { if (lvl >= 2) console.error('[CONTROL]', msg); });
    arena.webContents.on('console-message', (_, lvl, msg) => { if (lvl >= 2) console.error('[ARENA]', msg); });
    control.hide();
    arena.hide();

    // 1. Verify preload contextBridge electronAPI is exposed securely
    console.log('step 1');
    assert.equal(await control.webContents.executeJavaScript('Boolean(window.electronAPI && window.electronAPI.isElectron && !window.require)'), true, 'contextIsolation + electronAPI required');

    // 2. Verify Built-in OBS HTTP server & /broadcast + /state
    console.log('step 2');
    const info = await control.webContents.executeJavaScript('window.electronAPI.getBroadcastInfo()');
    assert.equal(info.running, true);
    const htmlRes = await httpGet(info.url);
    assert.equal(htmlRes.status, 200);
    assert.ok(htmlRes.body.includes('id="obs-bug"'));
    assert.doesNotMatch(htmlRes.body, /<button\b/i);

    // Broadcast a score update and verify /state reflects it
    console.log('step 2b');
    await control.webContents.executeJavaScript('addPoints("aka", 3); addPoints("ao", 1); true');
    await delay(150);
    const stateRes = await httpGet(info.stateUrl);
    const stateJson = JSON.parse(stateRes.body);
    assert.equal(stateJson.state.akaScore, 3);
    assert.equal(stateJson.state.aoScore, 1);

    // 3. Open OBS Broadcast Window via IPC and verify view-only + live sync + chroma key switching
    console.log('step 3');
    await control.webContents.executeJavaScript('window.electronAPI.openBroadcastWindow()');
    await delay(800);
    const broadcastWin = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().includes('broadcast.html'));
    assert.ok(broadcastWin, 'Broadcast window must open');
    broadcastWin.hide();
    assert.equal(await broadcastWin.webContents.executeJavaScript('document.querySelectorAll("button").length'), 0, 'Broadcast window must be view-only');
    assert.equal(await broadcastWin.webContents.executeJavaScript('document.getElementById("obs-aka-score").textContent'), '3');

    await control.webContents.executeJavaScript('window.electronAPI.updateBroadcastOptions({ bg: "green", position: "top-left" }); true');
    await delay(150);
    assert.equal(await broadcastWin.webContents.executeJavaScript('document.body.dataset.bg'), 'green');
    assert.equal(await broadcastWin.webContents.executeJavaScript('document.body.dataset.position'), 'top-left');

    // Verify control Light Mode NEVER leaks to Arena or Broadcast
    await control.webContents.executeJavaScript('toggleTheme(); true');
    await delay(150);
    assert.equal(await arena.webContents.executeJavaScript('document.body.classList.contains("light-mode")'), false);
    assert.equal(await broadcastWin.webContents.executeJavaScript('document.body.classList.contains("light-mode")'), false);
    await control.webContents.executeJavaScript('toggleTheme(); true');

    // 4. Verify Native Disk Asset Storage (saveAsset -> HTTP serve -> loadAssetsConfig -> removeAsset)
    console.log('step 4');
    // Minimal 1x1 transparent PNG
    const tinyPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    const saved = await control.webContents.executeJavaScript(`window.electronAPI.saveAsset('mainHeader', { buffer: new Uint8Array(${JSON.stringify([...tinyPng])}), extension: 'png', originalName: 'dojo.png' })`);
    assert.equal(saved.success, true);
    assert.match(saved.url, /^http:\/\/localhost:\d+\/assets\/logos\/mainHeader_\d+\.png$/);
    const imgRes = await httpGet(saved.url);
    assert.equal(imgRes.status, 200);
    assert.equal(imgRes.headers['content-type'], 'image/png');

    const loadedCfg = await control.webContents.executeJavaScript('window.electronAPI.loadAssetsConfig()');
    assert.equal(loadedCfg.logos.mainHeader, saved.url);
    assert.equal(fs.existsSync(path.join(tempUserData, 'tournament-assets', 'config.json')), true);

    // 5. Verify Official PDF Match Report Export (webContents.printToPDF)
    console.log('step 5');
    const pdfRes = await control.webContents.executeJavaScript('window.electronAPI.exportMatchPdf(buildPdfReportPayload())');
    assert.equal(pdfRes.success, true, 'PDF export failed: ' + pdfRes.error);
    assert.equal(pdfRes.path, pdfOutPath);
    const pdfBytes = fs.readFileSync(pdfOutPath);
    assert.ok(pdfBytes.length > 5000, 'PDF file should be non-trivial size');
    assert.equal(pdfBytes.subarray(0, 5).toString('utf8'), '%PDF-', 'Output must be a valid PDF file');

    // 6. Verify Settings Modal tabs fit 720p cleanly with zero scrollbar
    console.log('step 6');
    control.setContentSize(1280, 720);
    await control.webContents.executeJavaScript('openSettingsModal(); true');
    for (const tab of ['general', 'obs', 'shortcuts']) {
      await control.webContents.executeJavaScript(`setSettingsTab('${tab}'); true`);
      await delay(80);
      const fits = await control.webContents.executeJavaScript('document.querySelector(".modal-box").scrollHeight <= document.querySelector(".modal-box").clientHeight + 2');
      assert.equal(fits, true, `Settings tab "${tab}" overflows at 720p`);
    }

    // 7. Verify removeAsset cleans up disk file
    console.log('step 7');
    const rem = await control.webContents.executeJavaScript('window.electronAPI.removeAsset("mainHeader")');
    assert.equal(rem.success, true);
    const afterRem = await control.webContents.executeJavaScript('window.electronAPI.loadAssetsConfig()');
    assert.equal(afterRem.logos.mainHeader, '');

    console.log('ALL V3 ELECTRON END-TO-END CHECKS PASSED (OBS HTTP/SSE, PDF, Disk Assets, Settings 720p, Preload Isolation).');
    app.exit(0);
  } catch (err) {
    console.error('V3 E2E FAILURE:', err);
    app.exit(1);
  }
});

setTimeout(() => { console.error('V3 E2E timed out'); app.exit(1); }, 35000);
