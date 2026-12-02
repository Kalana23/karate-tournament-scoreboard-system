/**
 * ============================================================
 * CONTROL CONSOLE — PRODUCTION LOGIC v2
 * WKF Karate Kumite Scoreboard System  |  js/control.js
 * ============================================================
 */

'use strict';

// Detect Electron Preload API (contextIsolation) with legacy ipcRenderer fallback
const nativeAPI = (typeof window !== 'undefined' && window.electronAPI) ? window.electronAPI : null;
let ipc = null;
if (!nativeAPI) {
  try {
    if (typeof window !== 'undefined' && window.require) {
      const electron = window.require('electron');
      ipc = electron.ipcRenderer;
    }
  } catch (e) {
    ipc = null;
  }
}

/* ============================================================
   SECTION 1: STATE
   ============================================================ */
const STATE = {
  ...Tournament.defaults(),
  logos: { mainHeader: '', titleSponsor: '', platinumPartner: '', goldPartner: '', silverSponsor: '', associationPartner: '' },
  akaScore:          0,
  aoScore:           0,
  akaSenshu:         false,
  aoSenshu:          false,
  akaPenalties:      { ch1: false, ch2: false, ch3: false, hc: false, h: false },
  aoPenalties:       { ch1: false, ch2: false, ch3: false, hc: false, h: false },
  akaTeamWins:       0,
  aoTeamWins:        0,
  winner:            null,         // null | 'aka' | 'ao'
  winReason:         null,         // e.g. "8-POINT GAP", "HANTEI DECISION", "AKA KIKEN", etc.
  hanteiMode:        false,
  hanteiWinner:      null,
  medicalActive:     false,
  medicalMs:         10000,
  timerMs:           120000,       // remaining match time in milliseconds
  isRunning:         false,
  matchDurationMs:   120000,       // default 2:00
  tatamiName:        'TATAMI 1',
  categoryText:      'Cadet | -52kg',
  tournamentName:    '2028 10TH JAPAN KARATE-DO HAYASHI HA SHITORYU KAI WORLD KARATE TOURNAMENT — SRI LANKA',
  boutNumber:        '14',
  roundLabel:        'R1 ELIM',
  pointGapLimit:     8,
  customTimeS:       120,
  strictScoreLock:   true,
  streamLive:        true,
  audioMuted:        false,
  atoshiBarakuFired: false,
  poolText: 'Semi-Finals',
  rulesetText: 'WKF',
};
// One authoritative state for every mode and both renderers.
window.state = STATE;
const settings = {
  get strictScoreLock() { return Boolean(STATE.strictScoreLock); },
  set strictScoreLock(v) { STATE.strictScoreLock = Boolean(v); },
};
window.settings = settings;

/* ============================================================
   STRICT CLOCK-STOP SCORING INTERLOCK
   ============================================================ */
const CLOCK_LOCKED_CONTROL_IDS = [
  'btn-aka-yuko', 'btn-aka-wazaari', 'btn-aka-ippon', 'btn-aka-undo', 'btn-aka-senshu',
  'btn-aka-ch1', 'btn-aka-ch2', 'btn-aka-ch3', 'btn-aka-hc', 'btn-aka-h',
  'btn-aka-clear-penalties', 'btn-aka-kiken', 'btn-aka-shikkaku',
  'btn-ao-yuko', 'btn-ao-wazaari', 'btn-ao-ippon', 'btn-ao-undo', 'btn-ao-senshu',
  'btn-ao-ch1', 'btn-ao-ch2', 'btn-ao-ch3', 'btn-ao-hc', 'btn-ao-h',
  'btn-ao-clear-penalties', 'btn-ao-kiken', 'btn-ao-shikkaku',
  'btn-time-minus-10', 'btn-time-minus-1', 'btn-time-plus-1', 'btn-time-plus-10',
  'btn-timer-reset-icon', 'btn-reset-match',
];

function isScoringLocked() {
  return Boolean(
    STATE.isRunning &&
    settings.strictScoreLock &&
    (STATE.mode === 'kumite' || STATE.mode === 'team_kumite')
  );
}

let stopPulseTimer = null;
function notifyClockLock() {
  const stopBtn = document.getElementById('btn-timer-stop');
  if (stopBtn) {
    stopBtn.classList.remove('stop-pulse-warn');
    void stopBtn.offsetWidth;
    stopBtn.classList.add('stop-pulse-warn');
    if (stopPulseTimer) clearTimeout(stopPulseTimer);
    stopPulseTimer = setTimeout(() => {
      stopBtn.classList.remove('stop-pulse-warn');
    }, 750);
  }
  addAudit(nowHHMMSS(), 'Blocked: Stop timer before modifying scores', 'LOCK');
}

function updateClockLockUI() {
  const locked = isScoringLocked();
  for (const id of CLOCK_LOCKED_CONTROL_IDS) {
    const el = document.getElementById(id);
    if (!el) continue;
    el.disabled = locked;
    el.classList.toggle('score-locked', locked);
  }
  const badge = document.getElementById('clock-lock-badge');
  if (badge) badge.classList.toggle('hidden', !locked);
  const recordBtn = document.getElementById('record-team-bout');
  if (recordBtn && STATE.mode === 'team_kumite') {
    const status = Tournament.teamStatus(STATE);
    recordBtn.disabled = status.complete || locked;
    recordBtn.classList.toggle('score-locked', locked);
  }
}

// Independent action history stacks for undo
const akaHistory = [];
const aoHistory  = [];
let actionSequence = 0;

// Loaded CSV bouts directory: { [boutNumber]: { akaName, akaCountry, aoName, aoCountry, category } }
let loadedBouts = Object.create(null);

// Audit log
const auditEntries = [];

/* ============================================================
   SECTION 2: DURATION PRESETS & CYCLER
   ============================================================ */
const DURATION_CYCLE = [60, 90, 120, 180]; // seconds
let durationCycleIdx = 2; // 120s

const PRESETS = {
  u21:    { label: 'Under 21', timeS: 180 },
  senior: { label: '21 & Over', timeS: 180 },
  ages67: { label: 'Ages 6-7 | -22kg', timeS: 90  },
  cadet:  { label: 'Cadet | -52kg',    timeS: 120 },
  junior: { label: 'Junior | -61kg',   timeS: 120 },
  snrF:   { label: 'Senior Female | -61kg', timeS: 180 },
  snrM:   { label: 'Senior Male | -75kg',   timeS: 180 },
  custom: { label: null,                timeS: null },
};

/* ============================================================
   SECTION 3: TIMER (HIGH-PRECISION, performance.now())
   ============================================================ */
let rafId = null;
let lastTimestamp = null;

function timerTick(ts) {
  if (!STATE.isRunning) return;

  if (lastTimestamp === null) {
    lastTimestamp = ts;
    rafId = requestAnimationFrame(timerTick);
    return;
  }

  const delta = ts - lastTimestamp;
  lastTimestamp = ts;

  STATE.timerMs -= delta;
  if (STATE.timerMs < 0) STATE.timerMs = 0;

  // Atoshi Baraku — 15s warning (fire once per bout)
  if (!STATE.atoshiBarakuFired && STATE.timerMs <= 15000 && STATE.timerMs > 0) {
    STATE.atoshiBarakuFired = true;
    playAtoshiBeep();
  }

  updateTimerDisplay();
  broadcastState();

  if (STATE.timerMs <= 0) {
    stopTimer(false);
    onMatchTimeExpired();
    return;
  }

  rafId = requestAnimationFrame(timerTick);
}

function startTimer() {
  if (Tournament.isKata(STATE.mode)) return;
  if (STATE.isRunning || STATE.timerMs <= 0 || STATE.winner || STATE.medicalActive || STATE.hanteiMode) return;
  STATE.isRunning = true;
  lastTimestamp = null;
  rafId = requestAnimationFrame(timerTick);
  updateStatusRibbon();
  updateClockLockUI();
  broadcastState();
}

function stopTimer(manual = true) {
  if (rafId) {
    cancelAnimationFrame(rafId);
    rafId = null;
  }
  STATE.isRunning = false;
  lastTimestamp = null;
  if (manual) updateStatusRibbon();
  updateClockLockUI();
  broadcastState();
}

function resetTimerOnly() {
  if (isScoringLocked()) { notifyClockLock(); return; }
  stopTimer(false);
  STATE.timerMs = STATE.matchDurationMs;
  STATE.atoshiBarakuFired = false;
  updateTimerDisplay();
  updateStatusRibbon();
  updateClockLockUI();
  broadcastState();
  addAudit(nowHHMMSS(), 'Clock reset to preset duration', 'RST');
}

/** Handles time up logic including Hantei check */
function onMatchTimeExpired() {
  updateTimerDisplay();

  // WKF Rule: Check for tie without Senshu
  if (STATE.akaScore === STATE.aoScore && !STATE.akaSenshu && !STATE.aoSenshu) {
    playVictoryBuzzer();
    // Tied without Senshu -> trigger Hantei Mode
    STATE.hanteiMode = true;
    STATE.winner = null;
    STATE.winReason = 'HANTEI REQUIRED';
    showHanteiBanner(true);
    addAudit(nowHHMMSS(), 'TIED MATCH (0-0 or equal, no Senshu) — HANTEI TRIGGERED', '⚖️');
  } else if (STATE.akaScore !== STATE.aoScore) {
    // Normal score decision
    const winCorner = STATE.akaScore > STATE.aoScore ? 'aka' : 'ao';
    declareWinner(winCorner, 'POINTS DECISION');
  } else if (STATE.akaSenshu || STATE.aoSenshu) {
    // Tie on score, but one player has Senshu
    const winCorner = STATE.akaSenshu ? 'aka' : 'ao';
    declareWinner(winCorner, 'SENSHU ADVANTAGE');
  }

  updateStatusRibbon();
  broadcastState();
}

function adjustTime(deltaS) {
  if (isScoringLocked()) { notifyClockLock(); return; }
  if (STATE.isRunning) return;
  STATE.timerMs = Math.max(0, Math.min(STATE.timerMs + deltaS * 1000, 3600000));
  updateTimerDisplay();
  broadcastState();
}

/* ============================================================
   SECTION 4: 10-SECOND MEDICAL TIMER
   ============================================================ */
let medicalRafId = null;
let medicalLastTs = null;

function startMedicalTimer() {
  if (Tournament.isKata(STATE.mode) || STATE.winner) return;
  // 1. Immediately halt match timer
  stopTimer();

  // 2. Set medical active state
  STATE.medicalActive = true;
  STATE.medicalMs = 10000;
  medicalLastTs = null;
  updateStatusRibbon();

  // 3. Show overlay on control console
  const overlayCtrl = document.getElementById('medical-overlay-ctrl');
  if (overlayCtrl) {
    overlayCtrl.classList.remove('urgent');
    overlayCtrl.classList.add('open');
  }

  renderMedicalCountdownCtrl();
  broadcastState();
  addAudit(nowHHMMSS(), '10s Medical Stoppage Initiated', '⚕️');

  // 4. Start RAF loop
  if (medicalRafId) cancelAnimationFrame(medicalRafId);
  medicalRafId = requestAnimationFrame(medicalTick);
}

function stopMedicalTimer() {
  if (medicalRafId) {
    cancelAnimationFrame(medicalRafId);
    medicalRafId = null;
  }
  STATE.medicalActive = false;
  STATE.medicalMs = 10000;

  const overlayCtrl = document.getElementById('medical-overlay-ctrl');
  if (overlayCtrl) {
    overlayCtrl.classList.remove('open', 'urgent');
  }

  broadcastState();
  updateStatusRibbon();
  addAudit(nowHHMMSS(), 'Medical Stoppage Concluded', 'OK');
}

function medicalTick(ts) {
  if (!STATE.medicalActive) return;

  if (!medicalLastTs) {
    medicalLastTs = ts;
    medicalRafId = requestAnimationFrame(medicalTick);
    return;
  }

  const delta = ts - medicalLastTs;
  medicalLastTs = ts;
  STATE.medicalMs -= delta;

  if (STATE.medicalMs < 0) STATE.medicalMs = 0;

  renderMedicalCountdownCtrl();
  broadcastState();

  if (STATE.medicalMs <= 0) {
    // Medical time expired: play beep and dismiss
    playMedicalBeep();
    stopMedicalTimer();
    return;
  }

  const overlayCtrl = document.getElementById('medical-overlay-ctrl');
  if (STATE.medicalMs <= 3000 && overlayCtrl) {
    overlayCtrl.classList.add('urgent');
  }

  medicalRafId = requestAnimationFrame(medicalTick);
}

function renderMedicalCountdownCtrl() {
  const cd = document.getElementById('medical-countdown-ctrl');
  if (cd) {
    cd.textContent = Math.ceil(STATE.medicalMs / 1000);
  }
}

/* ============================================================
   SECTION 5: HANTEI (DECISION) ENGINE
   ============================================================ */
function showHanteiBanner(show) {
  const banner = document.getElementById('hantei-banner');
  if (!banner) return;
  if (show) banner.classList.add('open');
  else banner.classList.remove('open');
}

function awardHantei(corner) {
  if (Tournament.isKata(STATE.mode)) return;
  STATE.hanteiMode = false;
  STATE.hanteiWinner = corner;
  showHanteiBanner(false);
  declareWinner(corner, `HANTEI (${corner.toUpperCase()} REFEREE DECISION)`);
  addAudit(nowHHMMSS(), `HANTEI DECISION AWARDED TO ${corner.toUpperCase()}`, '🏆');
}

/* ============================================================
   SECTION 6: SCORING & UNDO
   ============================================================ */
function addPoints(corner, points) {
  if (Tournament.isKata(STATE.mode)) return;
  if (isScoringLocked()) { notifyClockLock(); return; }
  if (STATE.winner || STATE.hanteiMode || STATE.medicalActive) return;
  if (!['aka', 'ao'].includes(corner) || !Number.isFinite(points) || points <= 0) return;

  if (corner === 'aka') {
    STATE.akaScore += points;
    akaHistory.push({ corner, points, order: ++actionSequence });
    addAudit(nowHHMMSS(), `AKA: +${points} ${pointsLabel(points)}`, 'OK');
  } else {
    STATE.aoScore += points;
    aoHistory.push({ corner, points, order: ++actionSequence });
    addAudit(nowHHMMSS(), `AO: +${points} ${pointsLabel(points)}`, 'OK');
  }

  checkGapRule();
  updateScoreDisplay();
  broadcastState();
}

function pointsLabel(p) {
  return p === 1 ? 'YUKO (+1)' : p === 2 ? 'WAZA-ARI (+2)' : 'IPPON (+3)';
}

function undoAka() {
  if (Tournament.isKata(STATE.mode)) return;
  if (isScoringLocked()) { notifyClockLock(); return; }
  if (!akaHistory.length) return;
  if (STATE.winner) {
    STATE.winner = null;
    STATE.winReason = null;
    lockScoringButtons(false);
  }
  if (!akaHistory.length) return;
  const last = akaHistory.pop();
  STATE.akaScore = Math.max(0, STATE.akaScore - last.points);
  addAudit(nowHHMMSS(), `AKA UNDO: -${last.points} ${pointsLabel(last.points)}`, 'UND');
  updateScoreDisplay();
  checkGapRule();
  updateStatusRibbon();
  broadcastState();
}

function undoAo() {
  if (Tournament.isKata(STATE.mode)) return;
  if (isScoringLocked()) { notifyClockLock(); return; }
  if (!aoHistory.length) return;
  if (STATE.winner) {
    STATE.winner = null;
    STATE.winReason = null;
    lockScoringButtons(false);
  }
  if (!aoHistory.length) return;
  const last = aoHistory.pop();
  STATE.aoScore = Math.max(0, STATE.aoScore - last.points);
  addAudit(nowHHMMSS(), `AO UNDO: -${last.points} ${pointsLabel(last.points)}`, 'UND');
  updateScoreDisplay();
  checkGapRule();
  updateStatusRibbon();
  broadcastState();
}

function undoLast() {
  if (isScoringLocked()) { notifyClockLock(); return; }
  if (akaHistory.length === 0 && aoHistory.length === 0) return;
  if (akaHistory.length > 0 && aoHistory.length === 0) { undoAka(); return; }
  if (aoHistory.length > 0 && akaHistory.length === 0) { undoAo(); return; }
  akaHistory.at(-1).order > aoHistory.at(-1).order ? undoAka() : undoAo();
}

function undoScore(corner) {
  if (isScoringLocked()) { notifyClockLock(); return; }
  if (corner === 'aka') undoAka();
  else if (corner === 'ao') undoAo();
  else undoLast();
}

/* ============================================================
   SECTION 7: 8-POINT GAP & VICTORY LOGIC
   ============================================================ */
function checkGapRule() {
  const gap = Math.abs(STATE.akaScore - STATE.aoScore);
  if (gap >= STATE.pointGapLimit && !STATE.winner) {
    const winCorner = STATE.akaScore > STATE.aoScore ? 'aka' : 'ao';
    declareWinner(winCorner, `${STATE.pointGapLimit}-POINT GAP (MERCY RULE)`);
  }
}

function declareWinner(corner, reason) {
  STATE.winner = corner;
  STATE.winReason = reason;
  STATE.hanteiMode = false;
  showHanteiBanner(false);
  stopTimer();
  playVictoryBuzzer();
  lockScoringButtons(true);
  updateScoreDisplay();
  updateStatusRibbon();
  broadcastState();
  addAudit(nowHHMMSS(), `WINNER DECLARED: ${corner.toUpperCase()} — ${reason}`, '🏆');
}

function lockScoringButtons(lock) {
  ['aka-score-btns', 'ao-score-btns'].forEach(id => {
    const el = document.getElementById(id);
    if (el) {
      if (lock) el.classList.add('scoring-locked');
      else el.classList.remove('scoring-locked');
    }
  });
}

/* ============================================================
   SECTION 8: WKF PENALTIES, KIKEN & SHIKKAKU
   ============================================================ */
function togglePenalty(corner, type) {
  if (Tournament.isKata(STATE.mode) || STATE.winner) return;
  if (isScoringLocked()) { notifyClockLock(); return; }
  const penObj = corner === 'aka' ? STATE.akaPenalties : STATE.aoPenalties;
  penObj[type] = !penObj[type];

  // Hansoku (H) = disqualification from bout -> opponent wins
  if (type === 'h' && penObj[type]) {
    const winCorner = corner === 'aka' ? 'ao' : 'aka';
    declareWinner(winCorner, `${corner.toUpperCase()} HANSOKU (DISQUALIFIED)`);
  }

  renderPenalties();
  broadcastState();
}

function clearPenalties(corner) {
  if (Tournament.isKata(STATE.mode)) return;
  if (isScoringLocked()) { notifyClockLock(); return; }
  const penObj = corner === 'aka' ? STATE.akaPenalties : STATE.aoPenalties;
  Object.keys(penObj).forEach(k => penObj[k] = false);
  renderPenalties();
  broadcastState();
  addAudit(nowHHMMSS(), `${corner.toUpperCase()} Penalties Cleared`, 'CLR');
}

function handleKiken(corner) {
  if (Tournament.isKata(STATE.mode) || STATE.winner) return;
  if (isScoringLocked()) { notifyClockLock(); return; }
  const winCorner = corner === 'aka' ? 'ao' : 'aka';
  if (!confirm(`CONFIRM KIKEN (Withdrawal) for ${corner.toUpperCase()}?\n${winCorner.toUpperCase()} will be declared the winner.`)) return;
  declareWinner(winCorner, `${corner.toUpperCase()} KIKEN (WITHDRAWAL) — ${winCorner.toUpperCase()} WINS`);
  addAudit(nowHHMMSS(), `${corner.toUpperCase()} KIKEN — ${winCorner.toUpperCase()} WINS`, '⛔');
}

function handleShikkaku(corner) {
  if (Tournament.isKata(STATE.mode) || STATE.winner) return;
  if (isScoringLocked()) { notifyClockLock(); return; }
  const winCorner = corner === 'aka' ? 'ao' : 'aka';
  if (!confirm(`CONFIRM SHIKKAKU (Disqualification from Tournament) for ${corner.toUpperCase()}?\n${winCorner.toUpperCase()} will be declared the winner.`)) return;
  if (corner === 'aka') STATE.akaPenalties.h = true;
  else STATE.aoPenalties.h = true;
  declareWinner(winCorner, `${corner.toUpperCase()} SHIKKAKU (DISQUALIFIED) — ${winCorner.toUpperCase()} WINS`);
  renderPenalties();
  addAudit(nowHHMMSS(), `${corner.toUpperCase()} SHIKKAKU — ${winCorner.toUpperCase()} WINS`, '⛔');
}

function toggleSenshu(corner) {
  if (Tournament.isKata(STATE.mode) || STATE.winner) return;
  if (isScoringLocked()) { notifyClockLock(); return; }
  if (corner === 'aka') {
    STATE.akaSenshu = !STATE.akaSenshu;
    if (STATE.akaSenshu) STATE.aoSenshu = false;
  } else {
    STATE.aoSenshu = !STATE.aoSenshu;
    if (STATE.aoSenshu) STATE.akaSenshu = false;
  }
  renderSenshu();
  broadcastState();
}

/* ============================================================
   SECTION 9: TEAM KUMITE MODE COUNTERS
   ============================================================ */
function adjustTeamWins(corner, delta) {
  if (corner === 'aka') {
    STATE.akaTeamWins = Math.max(0, STATE.akaTeamWins + delta);
    const label = document.getElementById('aka-team-wins-label');
    if (label) label.textContent = STATE.akaTeamWins;
  } else {
    STATE.aoTeamWins = Math.max(0, STATE.aoTeamWins + delta);
    const label = document.getElementById('ao-team-wins-label');
    if (label) label.textContent = STATE.aoTeamWins;
  }
  broadcastState();
  addAudit(nowHHMMSS(), `Team Kumite Score: AKA ${STATE.akaTeamWins} - ${STATE.aoTeamWins} AO`, 'TEAM');
}

/* ============================================================
   SECTION 10: RESET MATCH
   ============================================================ */
function resetMatch() {
  if (isScoringLocked()) { notifyClockLock(); return; }
  if (!confirm('RESET MATCH?\nScores, match clock, and penalties will be reset to zero.')) return;

  stopTimer(false);
  if (STATE.medicalActive) stopMedicalTimer();

  STATE.akaScore          = 0;
  STATE.aoScore           = 0;
  STATE.akaSenshu         = false;
  STATE.aoSenshu          = false;
  STATE.winner            = null;
  STATE.winReason         = null;
  STATE.hanteiMode        = false;
  STATE.hanteiWinner      = null;
  STATE.isRunning         = false;
  STATE.timerMs           = STATE.matchDurationMs;
  STATE.atoshiBarakuFired = false;
  STATE.medicalActive     = false;

  Object.keys(STATE.akaPenalties).forEach(k => STATE.akaPenalties[k] = false);
  Object.keys(STATE.aoPenalties).forEach(k  => STATE.aoPenalties[k]  = false);

  akaHistory.length = 0;
  aoHistory.length  = 0;

  showHanteiBanner(false);
  lockScoringButtons(false);
  updateScoreDisplay();
  updateTimerDisplay();
  renderPenalties();
  renderSenshu();
  updateStatusRibbon();
  broadcastState();
  addAudit(nowHHMMSS(), 'Match scores & timer reset', 'RST');
}

/* ============================================================
   SECTION 11: AUDIO ENGINE (Custom Audio + Web Audio Synth)
   ============================================================ */
let audioCtx = null;
let customAudioBuffer = null;

function initAudio() {
  if (!audioCtx) {
    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  }
  if (audioCtx.state === 'suspended') audioCtx.resume();
}

document.addEventListener('click',   () => initAudio(), { once: true });
document.addEventListener('keydown', () => initAudio(), { once: true });

function playTone(freq, type, duration, startGain, endGain, delay = 0) {
  if (STATE.audioMuted || !audioCtx) return;
  const t = audioCtx.currentTime + delay;
  const osc = audioCtx.createOscillator();
  const g = audioCtx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, t);
  g.gain.setValueAtTime(startGain, t);
  g.gain.exponentialRampToValueAtTime(Math.max(endGain, 0.0001), t + duration);
  osc.connect(g);
  g.connect(audioCtx.destination);
  osc.start(t);
  osc.stop(t + duration);
}

function playCustomBuzzerSound() {
  if (STATE.audioMuted || !audioCtx || !customAudioBuffer) return false;
  try {
    const src = audioCtx.createBufferSource();
    src.buffer = customAudioBuffer;
    src.connect(audioCtx.destination);
    src.start();
    return true;
  } catch (e) {
    return false;
  }
}

function playVictoryBuzzer() {
  initAudio();
  if (!playCustomBuzzerSound()) {
    playTone(220, 'sawtooth', 0.6, 1.0, 0.01, 0.0);
    playTone(260, 'square',   0.6, 0.8, 0.01, 0.0);
    playTone(220, 'sawtooth', 0.6, 1.0, 0.01, 0.8);
    playTone(260, 'square',   0.6, 0.8, 0.01, 0.8);
    playTone(220, 'sawtooth', 0.9, 1.0, 0.01, 1.6);
  }
  broadcastBuzzer('victory');
}

function playManualHorn() {
  initAudio();
  if (!playCustomBuzzerSound()) {
    playTone(300, 'sawtooth', 0.5, 1.0, 0.01, 0.0);
    playTone(400, 'square',   0.5, 0.8, 0.01, 0.0);
  }
  broadcastBuzzer('manual');
}

function playAtoshiBeep() {
  initAudio();
  playTone(880, 'sine', 0.18, 0.7, 0.01, 0.00);
  playTone(880, 'sine', 0.18, 0.7, 0.01, 0.25);
  broadcastBuzzer('atoshi');
}

function playMedicalBeep() {
  initAudio();
  playTone(1000, 'sine', 0.15, 0.8, 0.01, 0.0);
  playTone(1200, 'sine', 0.25, 0.6, 0.01, 0.2);
  broadcastBuzzer('medical');
}

function playEmergencyAlarm() {
  initAudio();
  stopTimer();
  for (let i = 0; i < 6; i++) {
    const f = i % 2 === 0 ? 440 : 660;
    playTone(f, 'square', 0.25, 1.0, 0.1, i * 0.3);
  }
  broadcastBuzzer('emergency');
  addAudit(nowHHMMSS(), 'EMERGENCY ALARM ACTIVATED', '⚠️');
}

function broadcastBuzzer(type) {
  const ev = { ts: Date.now(), type };
  // 1. Direct Electron IPC (Preload API or legacy ipcRenderer)
  if (nativeAPI) nativeAPI.broadcastBuzzer(ev);
  else if (ipc) ipc.send('broadcast-buzzer-instant', ev);
  // 2. localStorage fallback
  try {
    localStorage.setItem('karateBuzzerEvent', JSON.stringify(ev));
  } catch (e) {}
}

function sendAudioConfig(audioOrObj) {
  const ev = (audioOrObj && typeof audioOrObj === 'object')
    ? { type: 'audio-config', ...audioOrObj, ts: Date.now() }
    : { type: 'audio-config', audio: audioOrObj, ts: Date.now() };
  if (nativeAPI) nativeAPI.broadcastBuzzer(ev);
  else if (ipc) ipc.send('broadcast-buzzer-instant', ev);
}

async function decodeAudioFromUrl(url) {
  try {
    if (!url) { customAudioBuffer = null; return false; }
    initAudio();
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) return false;
    const arrayBuf = await res.arrayBuffer();
    customAudioBuffer = await audioCtx.decodeAudioData(arrayBuf);
    return true;
  } catch (e) {
    console.warn('Could not decode disk buzzer URL:', e);
    return false;
  }
}

async function loadCustomBuzzerOnStartup() {
  try {
    if (nativeAPI?.loadAssetsConfig) {
      // Loaded centrally via loadNativeAssetsOnStartup()
      return;
    }
    if (localStorage.getItem('customBuzzerDisabled') === 'true') return;
    let audio = localStorage.getItem('customBuzzerAudio');
    if (!audio && ipc) audio = await ipc.invoke('load-buzzer');
    if (audio) {
      await decodeAndSetBuzzerBuffer(audio);
      sendAudioConfig(audio);
      updateBuzzerUI('Saved custom horn');
    }
  } catch (error) { console.warn('Saved horn could not be loaded:', error); }
}

async function decodeAndSetBuzzerBuffer(base64Str) {
  try {
    initAudio();
    const binary = atob(base64Str);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    customAudioBuffer = await audioCtx.decodeAudioData(bytes.buffer);
  } catch (e) {
    console.warn('Could not decode buzzer buffer:', e);
  }
}

function updateBuzzerUI(label) {
  const badge = document.getElementById('buzzer-status-badge');
  const filename = document.getElementById('buzzer-filename');
  if (badge) {
    badge.textContent = customAudioBuffer ? 'CUSTOM HORN ACTIVE' : 'SYNTHESIZED HORN ACTIVE';
    badge.className = customAudioBuffer
      ? 'text-[10px] font-mono font-bold text-amber-300 uppercase px-2 py-0.5 rounded bg-amber-950/60 border border-amber-500/40'
      : 'text-[10px] font-mono font-bold text-tertiary uppercase px-2 py-0.5 rounded bg-surface-container-lowest';
  }
  if (filename && label) filename.textContent = label;
}

/* ============================================================
   SECTION 12: CSV MATCH DATA AUTO-FILL & RESULTS EXPORT
   ============================================================ */

/** Parses CSV text into dictionary of bouts */
function parseMatchCsv(csvText) {
  // Preserve empty columns, quoted commas, escaped quotes and multiline names.
  const rows = [];
  let row = [], cell = '', quoted = false;
  const text = String(csvText).replace(/^\uFEFF/, '');
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      if (quoted && text[i + 1] === '"') { cell += '"'; i++; }
      else quoted = !quoted;
    } else if (ch === ',' && !quoted) { row.push(cell.trim()); cell = ''; }
    else if ((ch === '\n' || ch === '\r') && !quoted) {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell.trim());
      if (row.some(Boolean)) rows.push(row);
      row = []; cell = '';
    } else cell += ch;
  }
  if (quoted) throw new Error('CSV contains an unclosed quoted field.');
  row.push(cell.trim());
  if (row.some(Boolean)) rows.push(row);
  const normalize = value => value.toLowerCase().replace(/[^a-z0-9]/g, '');
  const headerIndex = rows.slice(0, 3).findIndex(r => r.some(v => /^bout(number|no)?$/.test(normalize(v))));
  const header = headerIndex >= 0 ? rows[headerIndex].map(normalize) : [];
  const column = (aliases, fallback) => header.length ? header.findIndex(v => aliases.includes(v)) : fallback;
  const columns = [column(['bout', 'boutnumber', 'boutno'], 0), column(['akaname', 'aka'], 1),
    column(['akacountry', 'akacountrycode'], 2), column(['aoname', 'ao'], 3),
    column(['aocountry', 'aocountrycode'], 4), column(['category'], 5)];
  if (columns[0] < 0 || columns[1] < 0 || columns[3] < 0) throw new Error('CSV requires Bout Number, AKA Name and AO Name columns.');
  const bouts = Object.create(null);
  for (const values of rows.slice(headerIndex + 1)) {
    const [bout, akaName, akaCountry, aoName, aoCountry, category] = columns.map(index => values[index] || '');
    const boutNumber = bout.replace(/^#/, '').trim();
    if (!boutNumber || values.length < 4) continue;
    bouts[boutNumber] = { boutNumber, akaName: akaName || 'AKA', akaCountry: akaCountry || 'SRI',
      aoName: aoName || 'AO', aoCountry: aoCountry || 'JPN', category };
  }
  return bouts;
}

function loadBoutFromCsv(boutNum) {
  const norm = String(boutNum).trim().replace(/^#/, '');
  if (!loadedBouts[norm]) return false;

  const match = loadedBouts[norm];
  const akaNameInput = document.getElementById('input-aka-name');
  const akaCountryInput = document.getElementById('input-aka-country-code');
  const aoNameInput = document.getElementById('input-ao-name');
  const aoCountryInput = document.getElementById('input-ao-country-code');

  if (akaNameInput) akaNameInput.value = match.akaName;
  if (akaCountryInput) akaCountryInput.value = match.akaCountry;
  if (aoNameInput) aoNameInput.value = match.aoName;
  if (aoCountryInput) aoCountryInput.value = match.aoCountry;
  if (STATE.mode === 'team_kata') {
    STATE.teamNames.aka = match.akaName;
    STATE.teamNames.ao = match.aoName;
    document.getElementById('team-name-aka').value = match.akaName;
    document.getElementById('team-name-ao').value = match.aoName;
  }

  if (match.category) {
    STATE.categoryText = match.category;
    const catInput = document.getElementById('edit-category');
    if (catInput) catInput.value = `Category: ${match.category}`;
  }

  broadcastState();
  addAudit(nowHHMMSS(), `Bout #${norm} auto-populated: ${match.akaName} vs ${match.aoName}`, 'CSV');
  return true;
}

async function handleLoadCsvButton() {
  // If in Electron, use native dialog
  if (nativeAPI?.openCsvDialog || ipc) {
    try {
      const res = nativeAPI?.openCsvDialog
        ? await nativeAPI.openCsvDialog()
        : await ipc.invoke('open-csv-dialog');
      if (res && !res.canceled && res.content) {
        processCsvContent(res.content, res.path);
        return;
      }
      if (res?.canceled) return;
    } catch (e) {}
  }
  // Browser fallback
  document.getElementById('csv-file-input')?.click();
}

function processCsvContent(content, filename) {
  try { loadedBouts = parseMatchCsv(content); }
  catch (error) {
    const status = document.getElementById('csv-status-badge');
    if (status) status.textContent = error.message;
    return;
  }
  const count = Object.keys(loadedBouts).length;
  const badge = document.getElementById('csv-status-badge');
  const fname = document.getElementById('csv-filename');

  if (badge) {
    badge.textContent = `${count} BOUTS LOADED`;
    badge.className = 'text-[10px] font-mono font-bold text-emerald-400 uppercase px-2 py-0.5 rounded bg-emerald-950/60 border border-emerald-500/40';
  }
  if (fname) fname.textContent = filename || 'Uploaded CSV';

  addAudit(nowHHMMSS(), `Tournament CSV Loaded: ${count} bouts ready`, 'CSV');

  // If current bout exists in loaded CSV, populate it immediately
  const curBout = document.getElementById('bout-number')?.value;
  if (curBout) loadBoutFromCsv(curBout);
}

function showToast(message, options = {}) {
  const container = document.getElementById('toast-container');
  if (!container) return;
  const item = document.createElement('div');
  item.className = 'toast-item' + (options.error ? ' toast-error' : '');

  const msg = document.createElement('span');
  msg.className = 'toast-msg';
  msg.textContent = message;
  item.appendChild(msg);

  if (options.actionLabel && typeof options.onAction === 'function') {
    const actionBtn = document.createElement('button');
    actionBtn.type = 'button';
    actionBtn.textContent = options.actionLabel;
    actionBtn.addEventListener('click', () => {
      options.onAction();
      item.remove();
    });
    item.appendChild(actionBtn);
  }

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.textContent = '×';
  closeBtn.setAttribute('aria-label', 'Dismiss notification');
  closeBtn.addEventListener('click', () => item.remove());
  item.appendChild(closeBtn);

  container.appendChild(item);
  const timeout = options.duration ?? 6500;
  if (timeout > 0) setTimeout(() => { item.remove(); }, timeout);
}

async function exportMatchResult() {
  const resultState = Tournament.viewState(createStatePayload());
  const akaName = document.getElementById('input-aka-name')?.value || 'AKA';
  const akaCountry = document.getElementById('input-aka-country-code')?.value || 'SRI';
  const aoName = document.getElementById('input-ao-name')?.value || 'AO';
  const aoCountry = document.getElementById('input-ao-country-code')?.value || 'JPN';
  const winnerStr = resultState.winner ? resultState.winner.toUpperCase() : 'DRAW / ONGOING';
  const reasonStr = Tournament.isKata(STATE.mode) ? `${STATE.mode.toUpperCase()} ${STATE.kataScoring.toUpperCase()}` : STATE.winReason || (STATE.winner ? 'POINTS' : 'NONE');
  const timestamp = new Date().toISOString();

  const csvRow = [STATE.boutNumber, resultState.akaName || akaName, akaCountry, resultState.aoName || aoName, aoCountry,
    resultState.akaScore, resultState.aoScore, winnerStr, reasonStr, timestamp]
    .map(value => '"' + String(value).replace(/"/g, '""') + '"').join(',');

  // 1. Electron Native FS write
  if (nativeAPI?.exportResult || ipc) {
    try {
      const res = nativeAPI?.exportResult
        ? await nativeAPI.exportResult(csvRow)
        : await ipc.invoke('export-result', csvRow);
      if (res?.success) {
        showToast(`CSV Result saved: ${res.path}`);
        addAudit(nowHHMMSS(), `Result exported to ${res.path}`, 'CSV');
        return;
      }
    } catch (e) {}
  }

  // 2. Browser download fallback
  try {
    const blob = new Blob([
      'Bout,AKA Name,AKA Country,AO Name,AO Country,AKA Score,AO Score,Winner,Win Reason,Timestamp\n' + csvRow + '\n'
    ], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `bout_${STATE.boutNumber}_result.csv`;
    a.click();
    URL.revokeObjectURL(url);
    showToast(`Downloaded bout_${STATE.boutNumber}_result.csv`);
    addAudit(nowHHMMSS(), `Result exported (Downloaded CSV)`, 'CSV');
  } catch (e) {
    showToast('Export failed: ' + e.message, { error: true });
  }
}

function buildPdfReportPayload() {
  const payload = createStatePayload();
  const view = Tournament.viewState(payload);
  return {
    ...payload,
    displayAkaScore: view.akaScore,
    displayAoScore: view.aoScore,
    winner: view.winner,
    timestamp: new Date().toISOString(),
  };
}

async function exportMatchPdf() {
  const reportData = buildPdfReportPayload();
  if (!nativeAPI?.exportMatchPdf && !ipc) {
    showToast('PDF Export requires the Electron desktop app. Use browser Print (Ctrl+P) instead.', { error: true });
    return;
  }
  try {
    const res = nativeAPI?.exportMatchPdf
      ? await nativeAPI.exportMatchPdf(reportData)
      : await ipc.invoke('export-match-pdf', reportData);
    if (res?.canceled) return;
    if (res?.success) {
      addAudit(nowHHMMSS(), `PDF Report saved: ${res.path}`, 'PDF');
      showToast(`Official PDF saved: ${res.path}`, {
        actionLabel: '🖨 Print Directly',
        duration: 9000,
        onAction: async () => {
          try {
            const pRes = nativeAPI?.printMatchReport
              ? await nativeAPI.printMatchReport(reportData)
              : await ipc.invoke('print-match-report', reportData);
            if (pRes?.success) addAudit(nowHHMMSS(), 'Official Report sent to printer', 'PRT');
            else if (pRes?.error && pRes.error !== 'cancelled') showToast('Print failed: ' + pRes.error, { error: true });
          } catch (err) {
            showToast('Print failed: ' + err.message, { error: true });
          }
        },
      });
    } else {
      showToast('PDF export failed: ' + (res?.error || 'Unknown error'), { error: true });
    }
  } catch (e) {
    showToast('PDF export failed: ' + e.message, { error: true });
  }
}

/* ============================================================
   SECTION 13: STATE BROADCAST (DIRECT IPC + LOCALSTORAGE)
   ============================================================ */
function createStatePayload() {
  return {
    ...Tournament.modeState(STATE),
    logos:            { ...STATE.logos },
    akaScore:          STATE.akaScore,
    aoScore:           STATE.aoScore,
    akaSenshu:         STATE.akaSenshu,
    aoSenshu:          STATE.aoSenshu,
    akaPenalties:      STATE.akaPenalties,
    aoPenalties:       STATE.aoPenalties,
    akaTeamWins:       STATE.akaTeamWins,
    aoTeamWins:        STATE.aoTeamWins,
    winner:            STATE.winner,
    winReason:         STATE.winReason,
    hanteiMode:        STATE.hanteiMode,
    hanteiWinner:      STATE.hanteiWinner,
    medicalActive:     STATE.medicalActive,
    medicalMs:         STATE.medicalMs,
    timerMs:           STATE.timerMs,
    isRunning:         STATE.isRunning,
    akaName:           document.getElementById('input-aka-name')?.value     || 'AKA',
    akaCountry:        document.getElementById('input-aka-country-code')?.value || 'SRI',
    aoName:            document.getElementById('input-ao-name')?.value      || 'AO',
    aoCountry:         document.getElementById('input-ao-country-code')?.value  || 'JPN',
    categoryText:      STATE.categoryText,
    tournamentName:    STATE.tournamentName,
    tatamiName:        STATE.tatamiName,
    boutNumber:        STATE.boutNumber,
    roundLabel:        STATE.roundLabel,
    audioMuted:        STATE.audioMuted,
    poolText:          STATE.poolText,
    rulesetText:       STATE.rulesetText,
    pointGapLimit:     STATE.pointGapLimit,
    customTimeS:       STATE.customTimeS,
    ts:                Date.now(),
  };
}

function broadcastState(force = false, requireStorage = false) {
  if (!STATE.streamLive && force !== true) return false;
  const payload = createStatePayload();

  // Save first so Settings can report quota failures without publishing a partial save.
  let stored = false;
  try {
    localStorage.setItem('karateMatchState', JSON.stringify(payload));
    stored = true;
  } catch (e) {
    if (requireStorage) return false;
  }

  if (nativeAPI) nativeAPI.broadcastState(payload);
  else if (ipc) ipc.send('broadcast-state-instant', payload);
  return stored;
}

function forceSync() {
  broadcastState(true);
  const btn = document.getElementById('btn-arena-sync');
  if (btn) {
    btn.classList.add('sync-flash');
    setTimeout(() => btn.classList.remove('sync-flash'), 1200);
  }
}

/* ============================================================
   SECTION 14: DOM UPDATERS
   ============================================================ */
function formatMs(ms) {
  if (ms < 0) ms = 0;
  const totalS = Math.floor(ms / 1000);
  const m  = Math.floor(totalS / 60);
  const s  = totalS % 60;
  const cs = Math.floor((ms % 1000) / 10);
  return {
    main: `${m}:${s < 10 ? '0' : ''}${s}`,
    ms:   cs < 10 ? `0${cs}` : `${cs}`
  };
}

function formatDurationLabel(ms) {
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  const r = s % 60;
  return r === 0 ? `${m}:00 MIN` : `${m}:${r < 10 ? '0' : ''}${r} MIN`;
}

function nowHHMMSS() {
  return new Date().toLocaleTimeString('en-US', { hour12: false });
}

function updateScoreDisplay() {
  const akaEl = document.getElementById('aka-score-display');
  const aoEl  = document.getElementById('ao-score-display');
  if (akaEl) akaEl.textContent = STATE.akaScore;
  if (aoEl)  aoEl.textContent  = STATE.aoScore;

  // Winner blink
  akaEl?.classList.toggle('winner-blink-ctrl', STATE.winner === 'aka');
  aoEl?.classList.toggle('winner-blink-ctrl', STATE.winner === 'ao');

  // Lead telemetry
  const diff = STATE.akaScore - STATE.aoScore;
  const akaLead = document.getElementById('aka-lead-text');
  const aoLead  = document.getElementById('ao-lead-text');

  if (diff > 0) {
    if (akaLead) { akaLead.textContent = `Lead by +${diff} pts`; akaLead.className = 'font-label-micro text-label-micro lead-positive'; }
    if (aoLead)  { aoLead.textContent  = `Deficit by -${diff} pts`; aoLead.className  = 'font-label-micro text-label-micro lead-negative'; }
  } else if (diff < 0) {
    if (akaLead) { akaLead.textContent = `Deficit by ${diff} pts`; akaLead.className = 'font-label-micro text-label-micro lead-negative'; }
    if (aoLead)  { aoLead.textContent  = `Lead by +${-diff} pts`; aoLead.className = 'font-label-micro text-label-micro lead-positive'; }
  } else {
    if (akaLead) { akaLead.textContent = 'Even'; akaLead.className = 'font-label-micro text-label-micro lead-even'; }
    if (aoLead)  { aoLead.textContent  = 'Even'; aoLead.className  = 'font-label-micro text-label-micro lead-even'; }
  }
}

function updateTimerDisplay() {
  const main = document.getElementById('ctrl-timer-main');
  const fraction = document.getElementById('ctrl-timer-ms');
  if (!main) return;
  const formatted = formatMs(STATE.timerMs);
  if (main.firstChild) main.firstChild.textContent = formatted.main;
  if (fraction) fraction.textContent = '.' + formatted.ms;
  main.classList.toggle('timer-ended', STATE.timerMs <= 0);
  main.classList.toggle('atoshi-baraku', STATE.timerMs > 0 && STATE.timerMs <= 15000);
}

function updateStatusRibbon() {
  const dot  = document.getElementById('status-dot');
  const text = document.getElementById('match-status-text');
  const sub  = document.getElementById('match-status-sub');
  if (!text) return;

  if (STATE.hanteiMode) {
    text.textContent = 'STATUS: HANTEI (REFEREE DECISION)';
    text.className = 'font-label-tactical text-label-tactical uppercase font-extrabold tracking-wider text-amber-400';
    if (sub) sub.textContent = 'Awaiting Arbiter Vote';
    if (dot) dot.className = 'w-2.5 h-2.5 rounded-full bg-amber-400 animate-ping';
  } else if (STATE.winner) {
    text.textContent = `${STATE.winner.toUpperCase()} WINS! 🏆`;
    text.className = 'font-label-tactical text-label-tactical uppercase font-extrabold tracking-wider text-amber-400';
    if (sub) sub.textContent = STATE.winReason || 'Match Concluded';
    if (dot) dot.className = 'w-2.5 h-2.5 rounded-full bg-amber-400';
  } else if (STATE.medicalActive) {
    text.textContent = 'STATUS: 10s MEDICAL STOPPAGE';
    text.className = 'font-label-tactical text-label-tactical uppercase font-extrabold tracking-wider text-emerald-400';
    if (sub) sub.textContent = 'Match Clock Paused';
    if (dot) dot.className = 'w-2.5 h-2.5 rounded-full bg-emerald-400 animate-ping';
  } else if (STATE.isRunning) {
    text.textContent = 'STATUS: BOUT IN PROGRESS';
    text.className = 'font-label-tactical text-label-tactical uppercase font-extrabold tracking-wider text-tertiary';
    if (sub) sub.textContent = STATE.timerMs <= 15000 ? '⚡ ATOSHI BARAKU (15s FINAL)' : 'Timer Running';
    if (dot) dot.className = 'w-2.5 h-2.5 rounded-full bg-tertiary animate-ping';
  } else {
    text.textContent = 'STATUS: TIMER STOPPED';
    text.className = 'font-label-tactical text-label-tactical uppercase font-extrabold tracking-wider text-on-surface-variant';
    if (sub) sub.textContent = 'Timer Paused';
    if (dot) dot.className = 'w-2.5 h-2.5 rounded-full bg-surface-container-highest';
  }
}

function renderPenalties() {
  const apply = (id, active, isDanger) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.setAttribute('aria-pressed', String(active));
    el.classList.remove('penalty-btn-active-warn', 'penalty-btn-active-danger');
    if (active) {
      el.classList.add(isDanger ? 'penalty-btn-active-danger' : 'penalty-btn-active-warn');
    }
  };

  const ap = STATE.akaPenalties;
  apply('btn-aka-ch1', ap.ch1, false);
  apply('btn-aka-ch2', ap.ch2, false);
  apply('btn-aka-ch3', ap.ch3, false);
  apply('btn-aka-hc',  ap.hc,  true);
  apply('btn-aka-h',   ap.h,   true);

  const bp = STATE.aoPenalties;
  apply('btn-ao-ch1', bp.ch1, false);
  apply('btn-ao-ch2', bp.ch2, false);
  apply('btn-ao-ch3', bp.ch3, false);
  apply('btn-ao-hc',  bp.hc,  true);
  apply('btn-ao-h',   bp.h,   true);
}

function renderSenshu() {
  const setBtn = (id, dotId, labelId, active) => {
    const btn   = document.getElementById(id);
    const dot   = document.getElementById(dotId);
    const label = document.getElementById(labelId);
    if (!btn) return;
    if (active) {
      btn.classList.add('senshu-active');
      if (dot)   dot.className = 'w-3 h-3 rounded-full bg-amber-400 shadow-[0_0_8px_#f59e0b] animate-ping';
      if (label) label.textContent = '★ SENSHU ACTIVE';
    } else {
      btn.classList.remove('senshu-active');
      if (dot)   dot.className = 'w-2.5 h-2.5 rounded-full bg-surface-container-highest';
      if (label) label.textContent = '★ SENSHU READY (Click to Award)';
    }
  };
  setBtn('btn-aka-senshu', 'aka-senshu-dot', 'aka-senshu-label', STATE.akaSenshu);
  setBtn('btn-ao-senshu',  'ao-senshu-dot',  'ao-senshu-label',  STATE.aoSenshu);
}

function addAudit(time, msg, status) {
  auditEntries.unshift({ time, msg, status });
  if (auditEntries.length > 25) auditEntries.pop();
  renderAuditLog();
}

function renderAuditLog() {
  const log = document.getElementById('audit-log');
  if (!log) return;
  log.innerHTML = '';
  auditEntries.slice(0, 5).forEach(e => {
    const row = document.createElement('div');
    row.className = 'audit-entry';
    for (const value of [e.time, e.msg, e.status]) {
      const cell = document.createElement('span');
      cell.textContent = value;
      row.appendChild(cell);
    }
    log.appendChild(row);
  });
}

/* ============================================================
   SECTION 15: PRESETS & INLINE EDITORS
   ============================================================ */
function applyPreset(val) {
  const opt = PRESETS[val];
  if (!opt) return;

  if (val === 'custom') {
    const catInput = document.getElementById('edit-category');
    if (catInput) { catInput.readOnly = false; catInput.focus(); }
    STATE.matchDurationMs = STATE.customTimeS * 1000;
  } else {
    STATE.categoryText    = opt.label;
    STATE.matchDurationMs = opt.timeS * 1000;
    const catInput = document.getElementById('edit-category');
    if (catInput) { catInput.value = `Category: ${opt.label}`; catInput.readOnly = true; }
  }

  if (!STATE.isRunning) {
    STATE.timerMs = STATE.matchDurationMs;
    STATE.atoshiBarakuFired = false;
  }

  const matchIdx = DURATION_CYCLE.findIndex(s => s * 1000 === STATE.matchDurationMs);
  if (matchIdx >= 0) durationCycleIdx = matchIdx;

  updateDurationLabel();
  updateTimerDisplay();
  broadcastState();
}

function updateDurationLabel() {
  const el = document.getElementById('duration-label');
  if (el) el.textContent = formatDurationLabel(STATE.matchDurationMs);
  const pEl = document.getElementById('preset-duration-label');
  if (pEl) pEl.textContent = 'OFFICIAL DURATION ' + formatDurationLabel(STATE.matchDurationMs).replace(' MIN', '');
}

function cycleDuration() {
  if (STATE.isRunning) return;
  durationCycleIdx = (durationCycleIdx + 1) % DURATION_CYCLE.length;
  const newS = DURATION_CYCLE[durationCycleIdx];
  STATE.matchDurationMs = newS * 1000;
  STATE.timerMs = STATE.matchDurationMs;
  STATE.atoshiBarakuFired = false;
  updateDurationLabel();
  updateTimerDisplay();
  broadcastState();
}

function initTatamiEdit() {
  const display = document.getElementById('tatami-title-display');
  const input   = document.getElementById('tatami-title-input');
  if (!display || !input) return;

  display.addEventListener('click', () => {
    display.style.display = 'none';
    input.classList.add('active');
    input.value = STATE.tatamiName;
    input.focus();
    input.select();
  });

  const commit = () => {
    const v = input.value.trim() || 'TATAMI 1';
    STATE.tatamiName = v;
    display.textContent = v;
    input.classList.remove('active');
    display.style.display = '';
    document.title = `${v} — Control Console`;
    broadcastState();
  };

  input.addEventListener('blur', commit);
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); commit(); }
  });
}

function toggleStream() {
  STATE.streamLive = !STATE.streamLive;
  const btn  = document.getElementById('btn-stream-toggle');
  const text = document.getElementById('stream-status-text');
  const badge = document.getElementById('publish-status-badge');

  if (STATE.streamLive) {
    btn?.classList.replace('stream-paused', 'stream-live');
    if (text) text.textContent = 'Arena Stream: LIVE';
    if (badge) { badge.textContent = '● LIVE SYNC ACTIVE'; badge.style.color = ''; }
    broadcastState();
  } else {
    btn?.classList.replace('stream-live', 'stream-paused');
    if (text) text.textContent = 'Arena Stream: PAUSED';
    if (badge) { badge.textContent = '◼ STREAM PAUSED'; badge.style.color = '#f59e0b'; }
  }
}

function toggleTheme() {
  // Console presentation is local to this document; never publish it as match data.
  const light = document.body.classList.toggle('light-mode');
  const label = document.getElementById('theme-label');
  if (label) label.textContent = light ? 'LIGHT' : 'DARK';
  document.getElementById('btn-theme-toggle')?.setAttribute('aria-pressed', String(light));
}

function restorePreferences() {
  try {
    const strictRaw = localStorage.getItem('karateStrictScoreLock');
    if (strictRaw === 'true' || strictRaw === 'false') {
      STATE.strictScoreLock = strictRaw === 'true';
    }
  } catch (_) {}
  try {
    const saved = JSON.parse(localStorage.getItem('karateMatchState'));
    if (!saved) return;
    if (typeof saved.tournamentName === 'string') STATE.tournamentName = saved.tournamentName;
    if (Number.isInteger(saved.pointGapLimit) && saved.pointGapLimit >= 1 && saved.pointGapLimit <= 20) STATE.pointGapLimit = saved.pointGapLimit;
    if (Number.isInteger(saved.customTimeS) && saved.customTimeS >= 30 && saved.customTimeS <= 600) STATE.customTimeS = saved.customTimeS;
  } catch (_) { /* Start with defaults when no valid preferences exist. */ }
}

function toggleAudio() {
  STATE.audioMuted = !STATE.audioMuted;
  const icon = document.getElementById('audio-icon');
  if (icon) icon.textContent = STATE.audioMuted ? 'volume_off' : 'volume_up';
  broadcastState(true);
}

function toggleFullscreen() {
  if (!document.fullscreenElement) {
    document.documentElement.requestFullscreen().catch(() => {});
  } else {
    document.exitFullscreen().catch(() => {});
  }
}

document.addEventListener('fullscreenchange', () => {
  const icon = document.getElementById('fullscreen-icon');
  if (icon) icon.textContent = document.fullscreenElement ? 'fullscreen_exit' : 'fullscreen';
});

/* ============================================================
   SECTION 16: SETTINGS MODAL, NATIVE ASSETS & OBS CONTROLS
   ============================================================ */
const LOGO_FIELDS = {
  mainHeader: 'main-header',
  titleSponsor: 'title-sponsor',
  platinumPartner: 'platinum-partner',
  goldPartner: 'gold-partner',
  silverSponsor: 'silver-sponsor',
  associationPartner: 'association-partner',
};
const LOGO_DATA_URL = /^data:image\/(?:png|jpeg|svg\+xml);base64,[A-Za-z0-9+/]+={0,2}$/;
const LOGO_LOCAL_URL = /^http:\/\/(?:localhost|127\.0\.0\.1):\d+\/assets\/logos\/[A-Za-z0-9._%-]+(?:\?v=\d+)?$/;
const MAX_LOGO_BYTES = 200 * 1024;
const MAX_DISK_LOGO_BYTES = 10 * 1024 * 1024;

let draftLogos = null;
const pendingLogos = new Map();
const savedLogoNames = {};
const stagedDiskLogos = new Map(); // slot -> { file, previewUrl, filename, removed }

let broadcastOptions = { bg: 'transparent', position: 'bottom' };

function isValidLogoSource(source) {
  if (typeof source !== 'string' || !source) return false;
  if (LOGO_LOCAL_URL.test(source)) return true;
  return source.length <= 280000 && LOGO_DATA_URL.test(source);
}

function logoMessage(message = '') {
  const el = document.getElementById('logo-settings-status');
  if (el) el.textContent = message;
}

function updateLogoSaveButton() {
  const button = document.getElementById('btn-modal-save');
  if (button) button.disabled = pendingLogos.size > 0;
}

function updateLogoPreview(key, filename) {
  const suffix = LOGO_FIELDS[key];
  const preview = document.getElementById(`preview-logo-${suffix}`);
  const label = document.getElementById(`filename-logo-${suffix}`);
  const staged = stagedDiskLogos.get(key);
  const source = staged ? (staged.removed ? '' : staged.previewUrl) : (draftLogos?.[key] || '');
  if (preview) {
    preview.classList.toggle('hidden', !source);
    if (source) preview.src = source;
    else preview.removeAttribute('src');
  }
  const displayName = filename || (staged && !staged.removed ? staged.filename : '') || (source ? (savedLogoNames[key] || 'Saved logo') : 'No logo selected');
  if (label) label.textContent = displayName;
}

function clearStagedDiskLogos() {
  for (const entry of stagedDiskLogos.values()) {
    if (entry?.previewUrl && entry.previewUrl.startsWith('blob:')) {
      try { URL.revokeObjectURL(entry.previewUrl); } catch (_) {}
    }
  }
  stagedDiskLogos.clear();
}

function restoreLogos() {
  try {
    const saved = JSON.parse(localStorage.getItem('karateMatchState'))?.logos;
    for (const key of Object.keys(LOGO_FIELDS)) {
      const source = saved?.[key];
      if (isValidLogoSource(source)) {
        STATE.logos[key] = source;
      }
    }
  } catch (e) {
    // Older installations may not have saved logos yet.
  }
}

function readLogo(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Could not read this file. Please try again.'));
    reader.onabort = () => reject(new Error('Image upload was cancelled.'));
    reader.onload = () => {
      const source = reader.result;
      if (typeof source !== 'string' || !LOGO_DATA_URL.test(source)) {
        reject(new Error('Choose a PNG, JPEG, or SVG image.'));
        return;
      }
      const image = new Image();
      image.onload = () => resolve(source);
      image.onerror = () => reject(new Error('This image could not be displayed. Choose another file.'));
      image.src = source;
    };
    reader.readAsDataURL(file);
  });
}

function validateImageBlobUrl(blobUrl) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(blobUrl);
    image.onerror = () => reject(new Error('This image could not be displayed. Choose another file.'));
    image.src = blobUrl;
  });
}

async function handleLogoUpload(key, input) {
  const file = input.files?.[0];
  if (!file || !draftLogos) return;
  // The token also invalidates earlier reads when replacing/removing a logo or closing the modal.
  const token = {};
  pendingLogos.set(key, token);
  updateLogoSaveButton();
  logoMessage('');
  try {
    if (!['image/png', 'image/jpeg', 'image/svg+xml'].includes(file.type)) {
      throw new Error('Choose a PNG, JPEG, or SVG image.');
    }

    // Native Electron disk storage path (no 200KB Base64 localStorage quota limit)
    if (nativeAPI?.saveAsset) {
      if (file.size > MAX_DISK_LOGO_BYTES) throw new Error('Each logo must be 10 MB or smaller.');
      const previewUrl = URL.createObjectURL(file);
      try {
        await validateImageBlobUrl(previewUrl);
      } catch (err) {
        URL.revokeObjectURL(previewUrl);
        throw err;
      }
      if (pendingLogos.get(key) !== token || !draftLogos) {
        URL.revokeObjectURL(previewUrl);
        return;
      }
      const prevStaged = stagedDiskLogos.get(key);
      if (prevStaged?.previewUrl?.startsWith('blob:')) URL.revokeObjectURL(prevStaged.previewUrl);
      stagedDiskLogos.set(key, { file, previewUrl, filename: file.name, removed: false });
      draftLogos[key] = previewUrl;
      updateLogoPreview(key, file.name);
      return;
    }

    // Browser / unit-test fallback (Base64 data URL)
    if (file.size > MAX_LOGO_BYTES) throw new Error('Each logo must be 200 KB or smaller.');
    const source = await readLogo(file);
    if (pendingLogos.get(key) !== token || !draftLogos) return;
    draftLogos[key] = source;
    updateLogoPreview(key, file.name);
  } catch (error) {
    if (pendingLogos.get(key) === token) logoMessage(error.message);
  } finally {
    if (pendingLogos.get(key) === token) {
      pendingLogos.delete(key);
      input.value = '';
      updateLogoSaveButton();
    }
  }
}

function initLogoInputs() {
  for (const [key, suffix] of Object.entries(LOGO_FIELDS)) {
    const input = document.getElementById(`input-logo-${suffix}`);
    input?.addEventListener('change', () => handleLogoUpload(key, input));
    document.getElementById(`remove-logo-${suffix}`)?.addEventListener('click', () => {
      if (!draftLogos) return;
      pendingLogos.delete(key);
      draftLogos[key] = '';
      if (nativeAPI?.removeAsset) {
        const prev = stagedDiskLogos.get(key);
        if (prev?.previewUrl?.startsWith('blob:')) URL.revokeObjectURL(prev.previewUrl);
        stagedDiskLogos.set(key, { removed: true });
      }
      if (input) input.value = '';
      updateLogoPreview(key, 'No logo selected');
      updateLogoSaveButton();
      logoMessage('');
    });
  }
}

function setSettingsTab(tabName) {
  const tabs = ['general', 'obs', 'shortcuts'];
  if (!tabs.includes(tabName)) tabName = 'general';
  if (tabName !== 'shortcuts') cancelKeymapRebind();
  document.querySelectorAll?.('[data-settings-tab]').forEach(btn => {
    btn.setAttribute('aria-pressed', String(btn.dataset.settingsTab === tabName));
  });
  for (const t of tabs) {
    const panel = document.getElementById(`settings-tab-${t}`);
    if (panel) panel.hidden = t !== tabName;
  }
}

function renderBroadcastControls() {
  document.querySelectorAll?.('[data-obs-bg]').forEach(btn => {
    btn.setAttribute('aria-pressed', String(btn.dataset.obsBg === broadcastOptions.bg));
  });
  document.querySelectorAll?.('[data-obs-pos]').forEach(btn => {
    btn.setAttribute('aria-pressed', String(btn.dataset.obsPos === broadcastOptions.position));
  });
}

function updateBroadcastOptions(partial) {
  broadcastOptions = {
    bg: ['transparent', 'green', 'blue'].includes(partial.bg) ? partial.bg : broadcastOptions.bg,
    position: ['bottom', 'top-left'].includes(partial.position) ? partial.position : broadcastOptions.position,
  };
  renderBroadcastControls();
  if (nativeAPI?.updateBroadcastOptions) {
    nativeAPI.updateBroadcastOptions(broadcastOptions);
  }
  try {
    localStorage.setItem('karateBroadcastOptions', JSON.stringify(broadcastOptions));
  } catch (_) {}
}

async function openBroadcastOverlay() {
  if (nativeAPI?.openBroadcastWindow) {
    try {
      const res = await nativeAPI.openBroadcastWindow();
      if (res?.url) {
        const urlInput = document.getElementById('obs-url-input');
        if (urlInput) urlInput.value = res.url;
      }
      addAudit(nowHHMMSS(), 'OBS Broadcast Overlay Window Opened', 'OBS');
      return;
    } catch (e) {
      showToast('Could not open OBS overlay window: ' + e.message, { error: true });
      return;
    }
  }
  window.open('broadcast.html', 'WKF_OBS_Overlay', 'width=1280,height=720');
}

async function refreshBroadcastInfo() {
  if (!nativeAPI?.getBroadcastInfo) return;
  try {
    const info = await nativeAPI.getBroadcastInfo();
    if (!info) return;
    const urlInput = document.getElementById('obs-url-input');
    const statusEl = document.getElementById('obs-server-status');
    if (urlInput && info.url) urlInput.value = info.url;
    if (statusEl) {
      statusEl.textContent = info.running
        ? `Local Broadcast Server: LIVE on port ${info.port} (SSE Real-Time)`
        : 'Local Broadcast Server: Offline';
    }
    if (info.options) {
      broadcastOptions = { ...broadcastOptions, ...info.options };
      renderBroadcastControls();
    }
  } catch (_) {}
}

function openSettingsModal() {
  const modal = document.getElementById('settings-modal');
  if (!modal) return;
  const tField = document.getElementById('modal-tournament-name');
  const gField = document.getElementById('modal-point-gap');
  const cField = document.getElementById('modal-custom-time');
  const sField = document.getElementById('modal-strict-score-lock');
  if (tField) tField.value = STATE.tournamentName;
  if (gField) gField.value = STATE.pointGapLimit;
  if (cField) cField.value = STATE.customTimeS;
  if (sField) sField.checked = Boolean(STATE.strictScoreLock);
  pendingLogos.clear();
  clearStagedDiskLogos();
  draftLogos = { ...STATE.logos };
  draftKeymap = { ...activeKeymap };
  cancelKeymapRebind();
  for (const [key, suffix] of Object.entries(LOGO_FIELDS)) {
    const input = document.getElementById(`input-logo-${suffix}`);
    if (input) input.value = '';
    updateLogoPreview(key);
  }
  const hint = document.getElementById('logo-storage-hint');
  if (hint) {
    hint.textContent = nativeAPI?.saveAsset
      ? 'PNG, JPEG or SVG · Stored safely on local disk · Save & Sync to publish'
      : 'PNG, JPEG or SVG · maximum 200 KB each · Save & Sync to publish';
  }
  logoMessage('');
  updateLogoSaveButton();
  updateBuzzerUI();
  renderBroadcastControls();
  renderKeymapGrid();
  refreshBroadcastInfo();
  setSettingsTab('general');
  modal.classList.add('open');
}

function closeSettingsModal() {
  draftLogos = null;
  draftKeymap = null;
  cancelKeymapRebind();
  clearStagedDiskLogos();
  pendingLogos.clear();
  updateLogoSaveButton();
  document.getElementById('settings-modal')?.classList.remove('open');
}

async function commitNativeSettings(previous) {
  const saveBtn = document.getElementById('btn-modal-save');
  if (saveBtn) saveBtn.disabled = true;
  try {
    const nextLogos = { ...STATE.logos };

    for (const [key, staged] of stagedDiskLogos.entries()) {
      if (staged.removed) {
        const res = await nativeAPI.removeAsset(key);
        if (!res?.success) throw new Error(res?.error || `Failed to remove ${key}`);
        nextLogos[key] = '';
        delete savedLogoNames[key];
      } else if (staged.file) {
        const buf = await staged.file.arrayBuffer();
        const ext = staged.file.type === 'image/svg+xml' ? 'svg' : staged.file.type === 'image/jpeg' ? 'jpg' : 'png';
        const res = await nativeAPI.saveAsset(key, {
          buffer: new Uint8Array(buf),
          extension: ext,
          originalName: staged.filename,
        });
        if (!res?.success) throw new Error(res?.error || `Failed to save ${key}`);
        nextLogos[key] = res.url;
        savedLogoNames[key] = res.originalName || staged.filename;
      }
    }

    STATE.logos = nextLogos;
    if (draftKeymap) {
      activeKeymap = { ...draftKeymap };
      persistKeymapLocal();
      updateShortcutHints();
    }

    await nativeAPI.saveConfig({
      keymap: activeKeymap,
      broadcastOptions,
      preferences: {
        tournamentName: STATE.tournamentName,
        pointGapLimit: STATE.pointGapLimit,
        customTimeS: STATE.customTimeS,
        strictScoreLock: Boolean(STATE.strictScoreLock),
      },
    });
    try { localStorage.setItem('karateStrictScoreLock', String(Boolean(STATE.strictScoreLock))); } catch (_) {}

    updateClockLockUI();
    broadcastState(true);
    const tnInput = document.getElementById('edit-tournament-name');
    if (tnInput) tnInput.value = STATE.tournamentName;
    closeSettingsModal();
    addAudit(nowHHMMSS(), 'Settings & Local Assets Synced', 'SET');
    showToast('Settings saved to local disk & synced.');
  } catch (err) {
    Object.assign(STATE, previous);
    logoMessage('Could not save settings to disk: ' + err.message);
  } finally {
    if (saveBtn) saveBtn.disabled = false;
  }
}

function saveSettings() {
  if (!draftLogos || pendingLogos.size) return;
  const previous = {
    logos: { ...STATE.logos },
    tournamentName: STATE.tournamentName,
    pointGapLimit: STATE.pointGapLimit,
    customTimeS: STATE.customTimeS,
    strictScoreLock: STATE.strictScoreLock,
  };
  const tField = document.getElementById('modal-tournament-name');
  const gField = document.getElementById('modal-point-gap');
  const cField = document.getElementById('modal-custom-time');
  const sField = document.getElementById('modal-strict-score-lock');

  if (tField) {
    STATE.tournamentName = tField.value.trim() || STATE.tournamentName;
  }
  if (gField) {
    const v = parseInt(gField.value);
    if (v >= 1 && v <= 20) STATE.pointGapLimit = v;
  }
  if (cField) {
    const v = parseInt(cField.value);
    if (v >= 30 && v <= 600) STATE.customTimeS = v;
  }
  if (sField) {
    STATE.strictScoreLock = Boolean(sField.checked);
  }

  // Native Electron disk storage path
  if (nativeAPI?.saveAsset) {
    commitNativeSettings(previous);
    return;
  }

  // Browser / unit-test synchronous fallback path
  STATE.logos = { ...draftLogos };
  // Explicit Save & Sync publishes even while the automatic arena stream is paused.
  if (!broadcastState(true, true)) {
    Object.assign(STATE, previous);
    logoMessage('Settings could not be saved. Storage may be full or unavailable. Remove a logo or choose smaller images, then try again.');
    return;
  }
  try { localStorage.setItem('karateStrictScoreLock', String(Boolean(STATE.strictScoreLock))); } catch (_) {}
  updateClockLockUI();
  if (draftKeymap) {
    activeKeymap = { ...draftKeymap };
    persistKeymapLocal();
    updateShortcutHints();
  }
  const tnInput = document.getElementById('edit-tournament-name');
  if (tnInput) tnInput.value = STATE.tournamentName;
  closeSettingsModal();
  addAudit(nowHHMMSS(), 'Settings Updated', 'SET');
}

async function loadNativeAssetsOnStartup() {
  if (!nativeAPI?.loadAssetsConfig) return;
  try {
    const cfg = await nativeAPI.loadAssetsConfig();
    if (!cfg) return;

    // 1. Hydrate disk-backed logos
    if (cfg.logos) {
      for (const key of Object.keys(LOGO_FIELDS)) {
        if (typeof cfg.logos[key] === 'string') {
          STATE.logos[key] = cfg.logos[key];
          if (cfg.logoNames?.[key]) savedLogoNames[key] = cfg.logoNames[key];
        }
      }
    }

    // 2. Hydrate preferences
    if (cfg.preferences) {
      if (typeof cfg.preferences.tournamentName === 'string' && cfg.preferences.tournamentName.trim()) {
        STATE.tournamentName = cfg.preferences.tournamentName;
        const tnInput = document.getElementById('edit-tournament-name');
        if (tnInput) tnInput.value = STATE.tournamentName;
      }
      if (Number.isInteger(cfg.preferences.pointGapLimit)) STATE.pointGapLimit = cfg.preferences.pointGapLimit;
      if (Number.isInteger(cfg.preferences.customTimeS)) STATE.customTimeS = cfg.preferences.customTimeS;
      if (typeof cfg.preferences.strictScoreLock === 'boolean') {
        STATE.strictScoreLock = cfg.preferences.strictScoreLock;
        try { localStorage.setItem('karateStrictScoreLock', String(STATE.strictScoreLock)); } catch (_) {}
        updateClockLockUI();
      }
    }

    // 3. Hydrate keymap from config.json
    if (cfg.keymap && typeof cfg.keymap === 'object') {
      activeKeymap = sanitizeKeymap(cfg.keymap);
      persistKeymapLocal();
      updateShortcutHints();
    }

    // 4. Hydrate broadcast options & OBS server URL
    if (cfg.broadcastOptions) {
      broadcastOptions = { ...broadcastOptions, ...cfg.broadcastOptions };
      renderBroadcastControls();
    }
    if (cfg.serverPort) {
      const urlInput = document.getElementById('obs-url-input');
      if (urlInput) urlInput.value = `http://localhost:${cfg.serverPort}/broadcast`;
    }

    // 5. Hydrate disk-backed custom horn audio
    if (cfg.customHorn?.url) {
      const ok = await decodeAudioFromUrl(cfg.customHorn.url);
      if (ok) {
        sendAudioConfig({ url: cfg.customHorn.url });
        updateBuzzerUI(`${cfg.customHorn.filename} (stored on local disk)`);
      }
    }

    broadcastState(true);
  } catch (e) {
    console.warn('Could not load native assets config:', e);
  }
}

/* ============================================================
   SECTION 17: CUSTOM KEYBOARD SHORTCUTS MAPPER
   ============================================================ */
const DEFAULT_KEYMAP = {
  toggleTimer:  'Space',
  akaYuko:      'KeyQ',
  akaWazaAri:   'KeyW',
  akaIppon:     'KeyE',
  akaUndo:      'KeyZ',
  aoYuko:       'KeyI',
  aoWazaAri:    'KeyO',
  aoIppon:      'KeyP',
  aoUndo:       'KeyX',
  medicalTimer: 'KeyM',
  manualBuzzer: 'KeyB',
  resetMatch:   'KeyR',
};

const NUMPAD_KEYMAP = {
  toggleTimer:  'Numpad0',
  akaYuko:      'Numpad1',
  akaWazaAri:   'Numpad2',
  akaIppon:     'Numpad3',
  akaUndo:      'NumpadSubtract',
  aoYuko:       'Numpad4',
  aoWazaAri:    'Numpad5',
  aoIppon:      'Numpad6',
  aoUndo:       'NumpadAdd',
  medicalTimer: 'NumpadDecimal',
  manualBuzzer: 'NumpadEnter',
  resetMatch:   'NumpadDivide',
};

const KEYMAP_META = [
  { key: 'toggleTimer',  label: 'Start / Stop Timer' },
  { key: 'medicalTimer', label: '10s Medical Timer' },
  { key: 'akaYuko',      label: 'AKA +1 (Yuko)' },
  { key: 'aoYuko',       label: 'AO +1 (Yuko)' },
  { key: 'akaWazaAri',   label: 'AKA +2 (Waza-Ari)' },
  { key: 'aoWazaAri',    label: 'AO +2 (Waza-Ari)' },
  { key: 'akaIppon',     label: 'AKA +3 (Ippon)' },
  { key: 'aoIppon',      label: 'AO +3 (Ippon)' },
  { key: 'akaUndo',      label: 'AKA Undo' },
  { key: 'aoUndo',       label: 'AO Undo' },
  { key: 'manualBuzzer', label: 'Manual Horn / Buzzer' },
  { key: 'resetMatch',   label: 'Reset Bout' },
];

const IGNORED_REBIND_CODES = new Set([
  'ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight',
  'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight', 'CapsLock', 'Tab',
]);

let activeKeymap = { ...DEFAULT_KEYMAP };
let draftKeymap = null;
let listeningAction = null;
let pendingConflict = null; // { targetAction, conflictAction, code }

function sanitizeKeymap(raw) {
  const clean = { ...DEFAULT_KEYMAP };
  if (!raw || typeof raw !== 'object') return clean;
  for (const k of Object.keys(DEFAULT_KEYMAP)) {
    if (typeof raw[k] === 'string' && raw[k].trim()) clean[k] = raw[k].trim();
  }
  return clean;
}

function restoreKeymapLocal() {
  try {
    const raw = localStorage.getItem('karateKeymap');
    if (raw) activeKeymap = sanitizeKeymap(JSON.parse(raw));
  } catch (_) {}
}

function persistKeymapLocal() {
  try {
    localStorage.setItem('karateKeymap', JSON.stringify(activeKeymap));
  } catch (_) {}
}

function formatKeyCode(code) {
  if (!code) return '—';
  if (code === 'Space') return 'Space';
  if (code.startsWith('Key')) return code.slice(3);
  if (code.startsWith('Digit')) return code.slice(5);
  if (code === 'NumpadAdd') return 'Num +';
  if (code === 'NumpadSubtract') return 'Num -';
  if (code === 'NumpadMultiply') return 'Num *';
  if (code === 'NumpadDivide') return 'Num /';
  if (code === 'NumpadDecimal') return 'Num .';
  if (code === 'NumpadEnter') return 'Num Enter';
  if (code.startsWith('Numpad')) return 'Num ' + code.slice(6);
  return code;
}

function updateShortcutHints() {
  const k = activeKeymap;
  const hintsEl = document.getElementById('shortcut-hints');
  if (hintsEl) {
    hintsEl.textContent = `${formatKeyCode(k.toggleTimer)}: timer · ${formatKeyCode(k.akaYuko)}/${formatKeyCode(k.akaWazaAri)}/${formatKeyCode(k.akaIppon)}: AKA · ${formatKeyCode(k.aoYuko)}/${formatKeyCode(k.aoWazaAri)}/${formatKeyCode(k.aoIppon)}: AO · ${formatKeyCode(k.akaUndo)}/${formatKeyCode(k.aoUndo)}: undo · ${formatKeyCode(k.medicalTimer)}: 10s med · ${formatKeyCode(k.manualBuzzer)}: horn`;
  }
  const medBtn = document.getElementById('btn-medical-timer');
  if (medBtn) medBtn.title = `10-second medical timer (${formatKeyCode(k.medicalTimer)})`;
  const hornBtn = document.getElementById('btn-manual-buzzer');
  if (hornBtn) hornBtn.textContent = `MANUAL HORN / ${formatKeyCode(k.manualBuzzer)}`;
}

function cancelKeymapRebind() {
  listeningAction = null;
  pendingConflict = null;
  const bar = document.getElementById('keymap-conflict-bar');
  if (bar) bar.classList.add('hidden');
  if (draftKeymap) renderKeymapGrid();
}

function renderKeymapGrid() {
  const grid = document.getElementById('keymap-grid');
  if (!grid || !draftKeymap) return;
  grid.innerHTML = '';
  for (const item of KEYMAP_META) {
    const row = document.createElement('div');
    row.className = 'keymap-row' + (listeningAction === item.key ? ' listening' : '');

    const label = document.createElement('span');
    label.className = 'grow';
    label.textContent = item.label;

    const badge = document.createElement('span');
    badge.className = 'keymap-badge';
    badge.textContent = listeningAction === item.key ? 'Press key...' : formatKeyCode(draftKeymap[item.key]);

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = listeningAction === item.key ? 'Cancel' : 'Rebind';
    btn.addEventListener('click', () => {
      if (listeningAction === item.key) {
        cancelKeymapRebind();
      } else {
        pendingConflict = null;
        document.getElementById('keymap-conflict-bar')?.classList.add('hidden');
        listeningAction = item.key;
        renderKeymapGrid();
      }
    });

    row.append(label, badge, btn);
    grid.appendChild(row);
  }
}

function handleRebindKeydown(e) {
  if (!listeningAction || !draftKeymap) return false;
  e.preventDefault();
  e.stopPropagation();

  if (e.code === 'Escape') {
    cancelKeymapRebind();
    return true;
  }
  if (IGNORED_REBIND_CODES.has(e.code)) return true;

  // Check duplicate conflict
  const conflictAction = Object.keys(draftKeymap).find(
    k => k !== listeningAction && draftKeymap[k] === e.code
  );
  if (conflictAction) {
    pendingConflict = { targetAction: listeningAction, conflictAction, code: e.code };
    const conflictMeta = KEYMAP_META.find(m => m.key === conflictAction);
    const bar = document.getElementById('keymap-conflict-bar');
    const msg = document.getElementById('keymap-conflict-msg');
    if (msg) {
      msg.textContent = `Key "${formatKeyCode(e.code)}" is already bound to "${conflictMeta?.label || conflictAction}". Swap bindings or press another key.`;
    }
    if (bar) bar.classList.remove('hidden');
    return true;
  }

  draftKeymap[listeningAction] = e.code;
  cancelKeymapRebind();
  return true;
}

function attachKeyboard() {
  document.addEventListener('keydown', e => {
    const modalOpen = document.getElementById('settings-modal')?.classList.contains('open');
    if (modalOpen) {
      if (listeningAction) {
        handleRebindKeydown(e);
        return;
      }
      if (e.code === 'Escape') closeSettingsModal();
      return;
    }

    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
    if (e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;

    const k = activeKeymap;
    if (Tournament.isKata(STATE.mode)) {
      if (e.code === k.toggleTimer && STATE.mode === 'team_kata') {
        e.preventDefault();
        window.TournamentControl?.bunkaiAction(STATE.bunkaiRunning ? 'stop' : 'start');
      } else if (e.code === k.manualBuzzer) {
        e.preventDefault();
        playManualHorn();
      }
      return;
    }

    if (e.code === 'Escape') {
      closeSettingsModal();
      if (STATE.medicalActive) stopMedicalTimer();
      return;
    }

    if (e.code === k.toggleTimer) {
      e.preventDefault();
      STATE.isRunning ? stopTimer() : startTimer();
    } else if (e.code === k.manualBuzzer) {
      e.preventDefault();
      playManualHorn();
    } else if (e.code === k.medicalTimer) {
      e.preventDefault();
      STATE.medicalActive ? stopMedicalTimer() : startMedicalTimer();
    } else if (e.code === k.resetMatch) {
      e.preventDefault();
      resetMatch();
    } else if (e.code === k.akaYuko) {
      e.preventDefault();
      addPoints('aka', 1);
    } else if (e.code === k.akaWazaAri) {
      e.preventDefault();
      addPoints('aka', 2);
    } else if (e.code === k.akaIppon) {
      e.preventDefault();
      addPoints('aka', 3);
    } else if (e.code === k.akaUndo) {
      e.preventDefault();
      undoAka();
    } else if (e.code === k.aoYuko) {
      e.preventDefault();
      addPoints('ao', 1);
    } else if (e.code === k.aoWazaAri) {
      e.preventDefault();
      addPoints('ao', 2);
    } else if (e.code === k.aoIppon) {
      e.preventDefault();
      addPoints('ao', 3);
    } else if (e.code === k.aoUndo) {
      e.preventDefault();
      undoAo();
    }
  });
}

// Expose keymap helpers for tests
window.KeymapManager = {
  getActive: () => ({ ...activeKeymap }),
  getDefaults: () => ({ ...DEFAULT_KEYMAP }),
  getNumpadPreset: () => ({ ...NUMPAD_KEYMAP }),
  formatKeyCode,
};

/* ============================================================
   SECTION 18: INIT
   ============================================================ */
document.addEventListener('DOMContentLoaded', async () => {
  // Restore logos, preferences, and keymap before first broadcast
  restoreLogos();
  restorePreferences();
  restoreKeymapLocal();
  initLogoInputs();
  // Rebuild timer display node cleanly
  const mainTimerSpan = document.getElementById('ctrl-timer-main');
  if (mainTimerSpan) {
    const msSpan = document.getElementById('ctrl-timer-ms');
    mainTimerSpan.innerHTML = '';
    mainTimerSpan.appendChild(document.createTextNode('2:00'));
    if (msSpan) {
      mainTimerSpan.appendChild(msSpan);
      msSpan.textContent = '.00';
    }
  }

  // Load disk-backed assets & custom buzzer asynchronously without blocking UI binding
  loadCustomBuzzerOnStartup();
  loadNativeAssetsOnStartup();
  refreshBroadcastInfo();

  // Initial renders
  updateScoreDisplay();
  updateTimerDisplay();
  renderPenalties();
  renderSenshu();
  updateStatusRibbon();
  updateDurationLabel();
  updateShortcutHints();
  updateClockLockUI();
  broadcastState();
  addAudit(nowHHMMSS(), 'System Initialized (WKF Kumite v3)', 'READY');

  // --- TIMER BUTTONS ---
  document.getElementById('btn-timer-start')?.addEventListener('click', startTimer);
  document.getElementById('btn-timer-stop')?.addEventListener('click', () => stopTimer(true));
  document.getElementById('btn-time-minus-10')?.addEventListener('click', () => adjustTime(-10));
  document.getElementById('btn-time-minus-1')?.addEventListener('click',  () => adjustTime(-1));
  document.getElementById('btn-time-plus-1')?.addEventListener('click',   () => adjustTime(1));
  document.getElementById('btn-time-plus-10')?.addEventListener('click',  () => adjustTime(10));
  document.getElementById('btn-timer-reset-icon')?.addEventListener('click', resetTimerOnly);
  document.getElementById('btn-manual-buzzer')?.addEventListener('click', playManualHorn);
  document.getElementById('btn-duration-cycle')?.addEventListener('click', cycleDuration);

  // --- MEDICAL TIMER ---
  document.getElementById('btn-medical-timer')?.addEventListener('click', startMedicalTimer);
  document.getElementById('btn-medical-dismiss')?.addEventListener('click', stopMedicalTimer);

  // --- HANTEI BUTTONS ---
  document.getElementById('btn-hantei')?.addEventListener('click', () => {
    if (Tournament.isKata(STATE.mode) || STATE.winner) return;
    stopTimer(false);
    STATE.hanteiMode = true;
    STATE.hanteiWinner = null;
    showHanteiBanner(true);
    updateStatusRibbon();
    broadcastState();
  });
  document.getElementById('btn-hantei-aka')?.addEventListener('click', () => awardHantei('aka'));
  document.getElementById('btn-hantei-ao')?.addEventListener('click',  () => awardHantei('ao'));
  document.getElementById('btn-hantei-cancel')?.addEventListener('click', () => {
    STATE.hanteiMode = false;
    STATE.hanteiWinner = null;
    STATE.winReason = null;
    showHanteiBanner(false);
    updateStatusRibbon();
    broadcastState();
  });

  // --- SCORING & UNDO ---
  document.getElementById('btn-aka-yuko')?.addEventListener('click',    () => addPoints('aka', 1));
  document.getElementById('btn-aka-wazaari')?.addEventListener('click', () => addPoints('aka', 2));
  document.getElementById('btn-aka-ippon')?.addEventListener('click',   () => addPoints('aka', 3));
  document.getElementById('btn-aka-undo')?.addEventListener('click',    undoAka);

  document.getElementById('btn-ao-yuko')?.addEventListener('click',    () => addPoints('ao', 1));
  document.getElementById('btn-ao-wazaari')?.addEventListener('click', () => addPoints('ao', 2));
  document.getElementById('btn-ao-ippon')?.addEventListener('click',   () => addPoints('ao', 3));
  document.getElementById('btn-ao-undo')?.addEventListener('click',    undoAo);

  // --- SENSHU ---
  document.getElementById('btn-aka-senshu')?.addEventListener('click', () => toggleSenshu('aka'));
  document.getElementById('btn-ao-senshu')?.addEventListener('click',  () => toggleSenshu('ao'));

  // --- PENALTIES ---
  ['ch1','ch2','ch3','hc','h'].forEach(type => {
    document.getElementById(`btn-aka-${type}`)?.addEventListener('click', () => togglePenalty('aka', type));
    document.getElementById(`btn-ao-${type}`)?.addEventListener('click',  () => togglePenalty('ao',  type));
  });
  document.getElementById('btn-aka-clear-penalties')?.addEventListener('click', () => clearPenalties('aka'));
  document.getElementById('btn-ao-clear-penalties')?.addEventListener('click',  () => clearPenalties('ao'));

  // --- KIKEN & SHIKKAKU EXPLICIT BUTTONS ---
  document.getElementById('btn-aka-kiken')?.addEventListener('click',    () => handleKiken('aka'));
  document.getElementById('btn-aka-shikkaku')?.addEventListener('click', () => handleShikkaku('aka'));
  document.getElementById('btn-ao-kiken')?.addEventListener('click',    () => handleKiken('ao'));
  document.getElementById('btn-ao-shikkaku')?.addEventListener('click', () => handleShikkaku('ao'));

  // --- TEAM KUMITE MODE COUNTERS ---
  document.getElementById('btn-aka-team-inc')?.addEventListener('click', () => adjustTeamWins('aka', 1));
  document.getElementById('btn-aka-team-dec')?.addEventListener('click', () => adjustTeamWins('aka', -1));
  document.getElementById('btn-ao-team-inc')?.addEventListener('click',  () => adjustTeamWins('ao', 1));
  document.getElementById('btn-ao-team-dec')?.addEventListener('click',  () => adjustTeamWins('ao', -1));

  // --- MATCH CONTROL & FOOTER ---
  document.getElementById('btn-reset-match')?.addEventListener('click', resetMatch);
  document.getElementById('btn-export-result')?.addEventListener('click', exportMatchResult);
  document.getElementById('btn-export-pdf')?.addEventListener('click', exportMatchPdf);
  document.getElementById('btn-doctor-time')?.addEventListener('click', () => {
    stopTimer();
    STATE.timerMs = Math.min(STATE.timerMs + 60000, 3600000);
    updateTimerDisplay();
    broadcastState();
    addAudit(nowHHMMSS(), 'Doctor Time: +1:00 Added to match clock', 'MED');
  });
  document.getElementById('btn-publish')?.addEventListener('click', () => {
    if (!STATE.streamLive) toggleStream();
    forceSync();
    addAudit(nowHHMMSS(), 'Manual state published to Arena Display', 'PUB');
  });
  document.getElementById('btn-emergency-buzzer')?.addEventListener('click', playEmergencyAlarm);

  // --- NAVBAR ---
  document.getElementById('btn-obs-overlay')?.addEventListener('click', openBroadcastOverlay);
  document.getElementById('btn-arena-sync')?.addEventListener('click', forceSync);
  document.getElementById('btn-stream-toggle')?.addEventListener('click', toggleStream);
  document.getElementById('btn-theme-toggle')?.addEventListener('click', toggleTheme);
  document.getElementById('btn-audio-toggle')?.addEventListener('click', toggleAudio);
  document.getElementById('btn-settings')?.addEventListener('click', openSettingsModal);
  document.getElementById('btn-fullscreen')?.addEventListener('click', toggleFullscreen);

  // --- SETTINGS MODAL & TABS ---
  document.getElementById('btn-modal-close')?.addEventListener('click', closeSettingsModal);
  document.getElementById('btn-modal-cancel')?.addEventListener('click', closeSettingsModal);
  document.getElementById('btn-modal-save')?.addEventListener('click', saveSettings);
  document.querySelectorAll('[data-settings-tab]').forEach(btn => {
    btn.addEventListener('click', () => setSettingsTab(btn.dataset.settingsTab));
  });

  // --- OBS BROADCAST SETTINGS ---
  document.getElementById('btn-obs-open-settings')?.addEventListener('click', openBroadcastOverlay);
  document.getElementById('btn-copy-obs-url')?.addEventListener('click', async () => {
    const urlInput = document.getElementById('obs-url-input');
    const url = urlInput?.value || 'http://localhost:3845/broadcast';
    try {
      await navigator.clipboard.writeText(url);
      showToast(`Copied OBS Browser Source URL: ${url}`);
    } catch (_) {
      urlInput?.select();
      try { document.execCommand('copy'); } catch (__) {}
      showToast(`OBS URL ready: ${url}`);
    }
  });
  document.querySelectorAll('[data-obs-bg]').forEach(btn => {
    btn.addEventListener('click', () => updateBroadcastOptions({ bg: btn.dataset.obsBg }));
  });
  document.querySelectorAll('[data-obs-pos]').forEach(btn => {
    btn.addEventListener('click', () => updateBroadcastOptions({ position: btn.dataset.obsPos }));
  });

  // --- KEYBOARD SHORTCUTS MAPPER CONTROLS ---
  document.getElementById('btn-keymap-numpad')?.addEventListener('click', () => {
    if (!draftKeymap) return;
    draftKeymap = { ...NUMPAD_KEYMAP };
    cancelKeymapRebind();
  });
  document.getElementById('btn-keymap-reset')?.addEventListener('click', () => {
    if (!draftKeymap) return;
    draftKeymap = { ...DEFAULT_KEYMAP };
    cancelKeymapRebind();
  });
  document.getElementById('btn-keymap-swap')?.addEventListener('click', () => {
    if (!pendingConflict || !draftKeymap) return;
    const { targetAction, conflictAction, code } = pendingConflict;
    const oldTargetCode = draftKeymap[targetAction];
    draftKeymap[targetAction] = code;
    draftKeymap[conflictAction] = oldTargetCode;
    cancelKeymapRebind();
  });
  document.getElementById('btn-keymap-cancel-conflict')?.addEventListener('click', () => {
    cancelKeymapRebind();
  });

  // --- CSV LOAD ---
  document.getElementById('btn-load-csv')?.addEventListener('click', handleLoadCsvButton);
  document.getElementById('csv-file-input')?.addEventListener('change', e => {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = ev => processCsvContent(ev.target.result, file.name);
    reader.readAsText(file);
  });

  // --- CUSTOM BUZZER UPLOAD & TEST ---
  document.getElementById('custom-buzzer-input')?.addEventListener('change', async e => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const buffer = await file.arrayBuffer();
      initAudio();
      const decoded = await audioCtx.decodeAudioData(buffer.slice(0));

      // Native Electron local disk storage (eliminates Base64 localStorage limit)
      if (nativeAPI?.saveAsset) {
        const ext = (file.name.split('.').pop() || 'mp3').toLowerCase();
        const saved = await nativeAPI.saveAsset('customHorn', {
          buffer: new Uint8Array(buffer),
          extension: ext,
          originalName: file.name,
        });
        if (!saved?.success) throw new Error(saved?.error || 'Could not write audio to disk.');
        try {
          localStorage.removeItem('customBuzzerAudio');
          localStorage.removeItem('customBuzzerDisabled');
        } catch (_) {}
        customAudioBuffer = decoded;
        sendAudioConfig({ url: saved.url });
        updateBuzzerUI(`${file.name} (stored on local disk)`);
        addAudit(nowHHMMSS(), 'Custom horn saved to disk: ' + file.name, 'AUDIO');
        return;
      }

      // Legacy / browser fallback
      let binary = '';
      const bytes = new Uint8Array(buffer);
      for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
      const audio = btoa(binary);
      let persisted = false;
      try {
        localStorage.setItem('customBuzzerAudio', audio);
        localStorage.removeItem('customBuzzerDisabled');
        persisted = true;
      } catch (_) {}
      if (ipc) {
        try {
          const saved = await ipc.invoke('save-buzzer', { name: file.name, buffer });
          persisted ||= saved?.success === true;
        } catch (_) {}
      }
      customAudioBuffer = decoded;
      sendAudioConfig(audio);
      updateBuzzerUI(file.name + (persisted ? '' : ' (this session only; storage unavailable)'));
      addAudit(nowHHMMSS(), 'Custom horn loaded: ' + file.name, 'AUDIO');
    } catch (error) {
      const label = document.getElementById('buzzer-filename');
      if (label) label.textContent = 'Could not load audio: ' + error.message;
    } finally { e.target.value = ''; }
  });
  document.getElementById('btn-test-buzzer')?.addEventListener('click', playManualHorn);
  document.getElementById('btn-reset-buzzer')?.addEventListener('click', async () => {
    customAudioBuffer = null;
    if (nativeAPI?.removeAsset) {
      try { await nativeAPI.removeAsset('customHorn'); } catch (_) {}
    }
    try {
      localStorage.removeItem('customBuzzerAudio');
      localStorage.setItem('customBuzzerDisabled', 'true');
    } catch (_) {}
    sendAudioConfig({ url: null, audio: null });
    updateBuzzerUI('Synthesized horn active');
  });

  // --- BOUT NUMBER AUTO-FILL ON TYPE ---
  const boutInput = document.getElementById('bout-number');
  if (boutInput) {
    const handleBoutChange = () => {
      STATE.boutNumber = boutInput.value.trim();
      loadBoutFromCsv(STATE.boutNumber);
      broadcastState();
    };
    boutInput.addEventListener('input', handleBoutChange);
    boutInput.addEventListener('change', handleBoutChange);
  }

  document.getElementById('round-label')?.addEventListener('input', e => {
    STATE.roundLabel = e.target.value;
    document.getElementById('center-round-label').textContent = STATE.roundLabel;
    broadcastState();
  });

  // --- LIVE SYNC FOR OTHER INPUTS ---
  document.getElementById('input-aka-name')?.addEventListener('input', broadcastState);
  document.getElementById('input-aka-country-code')?.addEventListener('input', broadcastState);
  document.getElementById('input-ao-name')?.addEventListener('input', broadcastState);
  document.getElementById('input-ao-country-code')?.addEventListener('input', broadcastState);
  document.getElementById('edit-category')?.addEventListener('input', e => {
    STATE.categoryText = e.target.value;
    broadcastState();
  });
  document.getElementById('edit-tournament-name')?.addEventListener('input', e => {
    STATE.tournamentName = e.target.value;
    broadcastState();
  });
  for (const [id, key] of [['edit-pool', 'poolText'], ['edit-ruleset', 'rulesetText']]) {
    document.getElementById(id)?.addEventListener('input', e => { STATE[key] = e.target.value; broadcastState(); });
  }

  // Preset select
  document.getElementById('preset-select')?.addEventListener('change', e => {
    applyPreset(e.target.value);
  });

  // Tatami inline edit
  initTatamiEdit();

  // Keyboard
  attachKeyboard();
});

/* Unified mode controller: static compact controls, one shared state and clock owner. */
(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  let lastBunkaiTick = 0;
  function message(text = '') { $('platform-message').textContent = text; }
  function publish(force = false) { render(); broadcastState(force); }
  function resetFighter() {
    stopTimer(false);
    if (STATE.medicalActive) stopMedicalTimer();
    Object.assign(STATE, { akaScore: 0, aoScore: 0, akaSenshu: false, aoSenshu: false,
      winner: null, winReason: null, hanteiMode: false, hanteiWinner: null,
      timerMs: STATE.matchDurationMs, atoshiBarakuFired: false, medicalActive: false, medicalMs: 10000 });
    for (const side of ['aka', 'ao']) Object.keys(STATE[side + 'Penalties']).forEach(key => STATE[side + 'Penalties'][key] = false);
    akaHistory.length = 0; aoHistory.length = 0;
    showHanteiBanner(false); lockScoringButtons(false);
    updateScoreDisplay(); updateTimerDisplay(); renderPenalties(); renderSenshu(); updateStatusRibbon();
    broadcastState();
  }
  function setMode(mode) {
    if (!Tournament.modes.includes(mode) || mode === STATE.mode) return;
    stopTimer(false);
    if (STATE.medicalActive) stopMedicalTimer();
    STATE.bunkaiRunning = false;
    STATE.mode = mode;
    showHanteiBanner(!Tournament.isKata(mode) && STATE.hanteiMode);
    updateScoreDisplay(); updateStatusRibbon(); updateClockLockUI(); message();
    // Mode selection explicitly switches both windows, even with stream paused.
    publish(true);
  }
  function recordBout() {
    if (STATE.mode !== 'team_kumite') return;
    if (isScoringLocked()) { notifyClockLock(); return; }
    const status = Tournament.teamStatus(STATE);
    if (status.complete) return message('Series complete. Reset the team match to start another series.');
    if (STATE.isRunning || STATE.medicalActive) return message('Stop the match clock and medical timer before recording.');
    let winner = STATE.winner;
    if (!winner && STATE.timerMs > 0) return message('Finish the bout before recording it. Use Hantei for a decision.');
    if (!winner && STATE.akaScore !== STATE.aoScore) winner = STATE.akaScore > STATE.aoScore ? 'aka' : 'ao';
    STATE.teamBouts.push({ akaScore: STATE.akaScore, aoScore: STATE.aoScore, winner,
      akaName: $('input-aka-name').value, aoName: $('input-ao-name').value, reason: STATE.winReason || 'DRAW', ts: Date.now() });
    const result = Tournament.teamStatus(STATE);
    STATE.akaTeamWins = result.akaWins; STATE.aoTeamWins = result.aoWins;
    resetFighter();
    if (!result.complete) {
      $('input-aka-name').value = ''; $('input-ao-name').value = '';
    }
    message(result.complete ? (result.winner ? `${result.winner.toUpperCase()} wins the team match.` : 'Series tied. A referee decision is required.') : 'Next fighter ready.');
    publish();
  }
  function resetTeam() {
    if (!confirm('Reset the entire team series and current bout?')) return;
    STATE.teamBouts = []; STATE.akaTeamWins = 0; STATE.aoTeamWins = 0;
    resetFighter(); message(); publish();
  }
  function bunkaiAction(action) {
    if (STATE.mode !== 'team_kata') return;
    if (action === 'start' && STATE.bunkaiMs > 0) { STATE.bunkaiRunning = true; lastBunkaiTick = performance.now(); }
    if (action === 'stop') STATE.bunkaiRunning = false;
    if (action === 'reset') { STATE.bunkaiRunning = false; STATE.bunkaiMs = STATE.bunkaiDurationMs; }
    publish();
  }
  function clock(ms) {
    return `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}.${String(Math.floor(ms % 1000 / 10)).padStart(2, '0')}`;
  }
  function render() {
    document.body.dataset.mode = STATE.mode;
    document.querySelectorAll('[data-set-mode]').forEach(el => el.setAttribute('aria-pressed', el.dataset.setMode === STATE.mode));
    const kata = Tournament.isKata(STATE.mode);
    for (const side of ['aka', 'ao']) {
      $('identity-' + side).hidden = STATE.mode === 'team_kata';
      $('kata-judge-inputs-' + side).hidden = STATE.kataScoring !== 'points';
    }
    if (kata) {
      const r = Tournament.kataResult(STATE);
      for (const side of ['aka', 'ao']) {
        const total = $('kata-total-' + side);
        total.textContent = STATE.kataScoring === 'points' ? r[side].toFixed(1) : r[side];
        total.classList.toggle('winner-blink-ctrl', r.winner === side);
      }
    }
    document.querySelectorAll('[data-scoring]').forEach(el => el.setAttribute('aria-pressed', el.dataset.scoring === STATE.kataScoring));
    $('flag-controls').hidden = STATE.kataScoring !== 'flags';
    $('point-controls').hidden = STATE.kataScoring !== 'points';
    document.querySelectorAll('[data-judge-count]').forEach(el => el.setAttribute('aria-pressed', Number(el.dataset.judgeCount) === STATE.judgeCount));
    document.querySelectorAll('[data-judge-input]').forEach(el => { el.parentElement.hidden = Number(el.dataset.index) >= STATE.judgeCount; });
    document.querySelectorAll('[data-flag-index]').forEach(el => {
      const flag = STATE.judgeFlags[Number(el.dataset.flagIndex)];
      el.dataset.flag = flag || '';
      el.textContent = `J${Number(el.dataset.flagIndex) + 1}: ${flag ? flag.toUpperCase() : 'Neutral'}`;
      el.setAttribute('aria-label', `${el.textContent}. Click to cycle Neutral, AKA, AO.`);
    });
    const s = Tournament.teamStatus(STATE);
    $('team-status').textContent = `AKA ${s.akaWins} wins / ${s.akaPoints} pts — AO ${s.aoWins} wins / ${s.aoPoints} pts`;
    $('team-active-bout').textContent = s.complete ? 'SERIES COMPLETE' : `Next: ${s.next > STATE.teamFormat ? 'Extra Bout ' + (s.next - STATE.teamFormat) : 'Bout ' + s.next}`;
    const locked = isScoringLocked();
    $('record-team-bout').disabled = s.complete || locked;
    $('record-team-bout').classList.toggle('score-locked', locked);
    $('team-format').value = STATE.teamFormat;
    $('team-format').disabled = STATE.teamBouts.length > 0;
    $('bunkai-control-clock').textContent = clock(STATE.bunkaiMs);
    $('bunkai-duration').disabled = STATE.bunkaiRunning;
    $('aka-team-wins-label').textContent = STATE.akaTeamWins;
    $('ao-team-wins-label').textContent = STATE.aoTeamWins;
  }
  function init() {
    for (const side of ['aka', 'ao']) {
      $('kata-name-' + side).addEventListener('input', e => { STATE.kataNames[side] = e.target.value; publish(); });
      $('team-name-' + side).addEventListener('input', e => { STATE.teamNames[side] = e.target.value; publish(); });
      for (let i = 0; i < 3; i++) $('athlete-' + side + '-' + i).addEventListener('input', e => { STATE.rosters[side][i] = e.target.value; publish(); });
    }
    $('reset-kata').addEventListener('click', () => {
      STATE.judgeFlags.fill(null); STATE.kataResults = null;
      STATE.kataScores = { aka: Array(7).fill(''), ao: Array(7).fill('') };
      document.querySelectorAll('[data-judge-input]').forEach(el => { el.value = ''; });
      message(); publish();
    });
    document.querySelectorAll('[data-set-mode]').forEach(el => el.addEventListener('click', () => setMode(el.dataset.setMode)));
    document.querySelectorAll('[data-scoring]').forEach(el => el.addEventListener('click', () => { STATE.kataScoring = el.dataset.scoring; message(); publish(); }));
    document.querySelectorAll('[data-flag-index]').forEach(el => el.addEventListener('click', () => {
      const i = Number(el.dataset.flagIndex); STATE.judgeFlags[i] = [null, 'aka', 'ao'][([null, 'aka', 'ao'].indexOf(STATE.judgeFlags[i]) + 1) % 3]; publish();
    }));
    document.querySelectorAll('[data-quick-flags]').forEach(el => el.addEventListener('click', () => { STATE.judgeFlags = Array.from({ length: 5 }, (_, i) => i < Number(el.dataset.quickFlags) ? 'aka' : 'ao'); publish(); }));
    $('clear-flags').addEventListener('click', () => { STATE.judgeFlags.fill(null); publish(); });
    document.querySelectorAll('[data-judge-count]').forEach(el => el.addEventListener('click', () => { STATE.judgeCount = Number(el.dataset.judgeCount); STATE.kataResults = null; publish(); }));
    document.querySelectorAll('[data-judge-input]').forEach(el => el.addEventListener('input', () => { STATE.kataScores[el.dataset.side][Number(el.dataset.index)] = el.value; }));
    $('calculate-kata').addEventListener('click', () => {
      try {
        const aka = Tournament.points(STATE.kataScores.aka, STATE.judgeCount);
        const ao = Tournament.points(STATE.kataScores.ao, STATE.judgeCount);
        STATE.kataResults = { aka, ao }; message(); publish();
      } catch (e) { message(e.message); }
    });
    $('team-format').addEventListener('change', e => { if (!STATE.teamBouts.length) STATE.teamFormat = Number(e.target.value); publish(); });
    $('record-team-bout').addEventListener('click', recordBout);
    $('reset-team-match').addEventListener('click', resetTeam);
    $('bunkai-duration').addEventListener('change', e => { STATE.bunkaiDurationMs = Number(e.target.value); bunkaiAction('reset'); });
    for (const action of ['start', 'stop', 'reset']) $('bunkai-' + action).addEventListener('click', () => bunkaiAction(action));
    if (nativeAPI?.onBunkaiAction) nativeAPI.onBunkaiAction(action => bunkaiAction(action));
    else if (ipc) ipc.on('bunkai-action', (_, action) => bunkaiAction(action));
    window.addEventListener('storage', e => {
      if (e.key === 'karateBunkaiAction' && e.newValue) {
        try { bunkaiAction(JSON.parse(e.newValue).action); } catch (error) { console.warn(error); }
      }
    });
    setInterval(() => {
      const now = performance.now();
      if (!STATE.bunkaiRunning || STATE.mode !== 'team_kata') return;
      STATE.bunkaiMs = Math.max(0, STATE.bunkaiMs - (now - lastBunkaiTick)); lastBunkaiTick = now;
      if (!STATE.bunkaiMs) { STATE.bunkaiRunning = false; playVictoryBuzzer(); }
      publish();
    }, 50);
    render();
  }
  window.TournamentControl = { setMode, recordBout, recordTeamBout: recordBout, bunkaiAction, resetFighter };
  document.addEventListener('DOMContentLoaded', init);
})();
