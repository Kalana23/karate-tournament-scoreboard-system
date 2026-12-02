/**
 * ============================================================
 * PRELOAD BRIDGE — SECURE CONTEXT ISOLATION API
 * WKF Karate Tournament Scoreboard System  |  preload.js
 * ============================================================
 */

'use strict';

const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel, callback) {
  if (typeof callback !== 'function') return () => {};
  const handler = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
}

contextBridge.exposeInMainWorld('electronAPI', {
  isElectron: true,

  // --- Match State & Buzzer Real-Time Sync ---
  broadcastState: (state) => ipcRenderer.send('broadcast-state-instant', state),
  onArenaStateUpdate: (callback) => subscribe('arena-state-update', callback),

  broadcastBuzzer: (buzzerData) => ipcRenderer.send('broadcast-buzzer-instant', buzzerData),
  onArenaBuzzerTrigger: (callback) => subscribe('arena-buzzer-trigger', callback),

  sendBunkaiAction: (action) => ipcRenderer.send('bunkai-action', action),
  onBunkaiAction: (callback) => subscribe('bunkai-action', callback),

  // --- Feature 1: OBS Broadcast Overlay ---
  openBroadcastWindow: () => ipcRenderer.invoke('open-broadcast-window'),
  getBroadcastInfo: () => ipcRenderer.invoke('get-broadcast-info'),
  updateBroadcastOptions: (options) => ipcRenderer.send('broadcast-options-update', options),
  onBroadcastOptionsUpdate: (callback) => subscribe('broadcast-options-update', callback),

  // --- Feature 2: Official PDF Match Report & Direct Print ---
  exportMatchPdf: (reportData) => ipcRenderer.invoke('export-match-pdf', reportData),
  printMatchReport: (reportData) => ipcRenderer.invoke('print-match-report', reportData),

  // --- Feature 3: Native Local File System Asset & Config Storage ---
  saveAsset: (slotName, payload) => ipcRenderer.invoke('save-asset', { slotName, ...(payload || {}) }),
  removeAsset: (slotName) => ipcRenderer.invoke('remove-asset', slotName),
  loadAssetsConfig: () => ipcRenderer.invoke('load-assets-config'),
  saveConfig: (partial) => ipcRenderer.invoke('save-config', partial),

  // --- Existing CSV & Legacy Audio Handlers ---
  exportResult: (rowData) => ipcRenderer.invoke('export-result', rowData),
  openCsvDialog: () => ipcRenderer.invoke('open-csv-dialog'),
  saveBuzzer: (data) => ipcRenderer.invoke('save-buzzer', data),
  loadBuzzer: () => ipcRenderer.invoke('load-buzzer'),
});
