const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');

function makeNode(tag = 'DIV') {
  const classes = new Set();
  const attrs = new Map();
  const listeners = {};
  const node = {
    tagName: tag,
    value: '',
    textContent: '',
    innerHTML: '',
    title: '',
    hidden: false,
    disabled: false,
    dataset: {},
    style: {},
    files: [],
    children: [],
    firstChild: null,
    classList: {
      add: (...names) => names.forEach(n => classes.add(n)),
      remove: (...names) => names.forEach(n => classes.delete(n)),
      contains: n => classes.has(n),
      toggle: (n, force) => (force === undefined ? (classes.has(n) ? classes.delete(n) : classes.add(n)) : (force ? classes.add(n) : classes.delete(n))),
    },
    addEventListener(name, fn) {
      listeners[name] = listeners[name] || [];
      listeners[name].push(fn);
    },
    emit(name, ev = {}) {
      (listeners[name] || []).forEach(fn => fn({ target: node, preventDefault() {}, stopPropagation() {}, ...ev }));
    },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k) ?? null; },
    removeAttribute(k) { attrs.delete(k); },
    append(...items) { items.forEach(i => this.appendChild(i)); },
    appendChild(child) {
      this.children.push(child);
      if (!this.firstChild) this.firstChild = child;
      return child;
    },
    replaceChildren(...items) {
      this.children = [];
      this.firstChild = null;
      items.forEach(i => this.appendChild(i));
    },
    remove() {},
    set src(val) {
      attrs.set('src', val);
      queueMicrotask(() => this.onload?.());
    },
    get src() { return attrs.get('src'); },
  };
  return node;
}

test('Feature 1: broadcast.html is strictly view-only and supports transparent & chroma-key modes', () => {
  const html = fs.readFileSync(path.join(root, 'broadcast.html'), 'utf8');
  assert.doesNotMatch(html, /<button\b/i, 'broadcast.html must never contain interactive buttons');
  assert.ok(html.includes('body[data-bg="transparent"]'));
  assert.ok(html.includes('#00b140'));
  assert.ok(html.includes('#0047bb'));
  assert.ok(html.includes('body[data-position="top-left"]'));
  assert.ok(html.includes('id="obs-medical-banner"'));
  assert.ok(html.includes('id="obs-hantei-banner"'));
  assert.ok(html.includes('id="obs-winner-banner"'));
  assert.ok(html.includes('id="obs-team-strip"'));
  assert.ok(html.includes('id="obs-flags-row"'));
});

test('Feature 1: js/broadcast.js renders Kumite, Team Kumite, Kata, Team Kata and validates logos', async () => {
  const ids = [
    'obs-logo', 'obs-tatami', 'obs-mode-badge', 'obs-category', 'obs-bout', 'obs-round',
    'obs-aka-country', 'obs-aka-name', 'obs-aka-senshu', 'obs-aka-score', 'obs-aka-kata', 'obs-aka-roster',
    'obs-ao-country', 'obs-ao-name', 'obs-ao-senshu', 'obs-ao-score', 'obs-ao-kata', 'obs-ao-roster',
    'obs-timer', 'obs-timer-ms', 'obs-clock-label', 'obs-flags-row', 'obs-kata-points-strip',
    'obs-kata-marks-aka', 'obs-kata-marks-ao', 'obs-aka-team-wins', 'obs-ao-team-wins', 'obs-team-bouts',
    'obs-medical-banner', 'obs-medical-count', 'obs-hantei-banner', 'obs-winner-banner',
    'obs-winner-corner', 'obs-winner-name', 'obs-winner-reason',
    'obs-aka-ch1', 'obs-aka-ch2', 'obs-aka-ch3', 'obs-aka-hc', 'obs-aka-h',
    'obs-ao-ch1', 'obs-ao-ch2', 'obs-ao-ch3', 'obs-ao-hc', 'obs-ao-h',
  ];
  const nodes = new Map(ids.map(id => [id, makeNode()]));
  nodes.get('obs-timer').appendChild({ textContent: '2:00' });
  nodes.get('obs-logo').classList.add('hidden');
  const body = makeNode('BODY');
  const context = vm.createContext({
    Tournament: require('../js/tournament.js'),
    console, setTimeout,
    URLSearchParams,
    document: {
      body,
      getElementById: id => nodes.get(id) || null,
      createElement: tag => makeNode(tag.toUpperCase()),
      createTextNode: txt => ({ textContent: txt }),
      addEventListener() {},
    },
    window: {
      location: { protocol: 'file:', search: '' },
      addEventListener() {},
    },
    localStorage: { getItem: () => null },
  });
  vm.runInContext(fs.readFileSync(path.join(root, 'js', 'broadcast.js'), 'utf8'), context);
  const overlay = context.window.BroadcastOverlay;

  // 1. Options switching (isolated from control theme)
  overlay.applyOptions({ bg: 'green', position: 'top-left' });
  assert.equal(body.dataset.bg, 'green');
  assert.equal(body.dataset.position, 'top-left');

  // 2. Kumite state with penalties, Senshu, medical, winner, and disk logo URL
  overlay.renderOverlay({
    mode: 'kumite',
    tatamiName: 'TATAMI 2',
    categoryText: 'Senior Male | -75kg',
    boutNumber: '19',
    roundLabel: 'FINAL',
    akaName: 'Kasun',
    akaCountry: 'SRI',
    aoName: 'Kenji',
    aoCountry: 'JPN',
    akaScore: 5,
    aoScore: 2,
    akaSenshu: true,
    akaPenalties: { ch1: true, hc: true },
    timerMs: 12450,
    isRunning: true,
    medicalActive: true,
    medicalMs: 2500,
    winner: 'aka',
    winReason: 'POINTS DECISION',
    logos: { mainHeader: 'http://localhost:3845/assets/logos/mainHeader_123.png' },
  });
  await Promise.resolve();
  assert.equal(nodes.get('obs-aka-score').textContent, 5);
  assert.equal(nodes.get('obs-ao-score').textContent, 2);
  assert.equal(nodes.get('obs-aka-senshu').classList.contains('hidden'), false);
  assert.equal(nodes.get('obs-aka-ch1').classList.contains('warn'), true);
  assert.equal(nodes.get('obs-aka-hc').classList.contains('danger'), true);
  assert.equal(nodes.get('obs-timer').firstChild.textContent, '0:12');
  assert.equal(nodes.get('obs-timer-ms').textContent, '.45');
  assert.equal(nodes.get('obs-medical-banner').classList.contains('open'), true);
  assert.equal(nodes.get('obs-medical-banner').classList.contains('urgent'), true);
  assert.equal(nodes.get('obs-winner-banner').classList.contains('open'), true);
  assert.equal(nodes.get('obs-logo').classList.contains('hidden'), false);

  // Reject remote external logo URL
  overlay.renderOverlay({ mode: 'kumite', logos: { mainHeader: 'https://evil.example/logo.png' } });
  assert.equal(nodes.get('obs-logo').classList.contains('hidden'), true);

  // 3. Team Kumite state
  overlay.renderOverlay({
    mode: 'team_kumite',
    teamFormat: 3,
    teamBouts: [{ akaScore: 3, aoScore: 1, winner: 'aka' }],
  });
  assert.equal(nodes.get('obs-aka-team-wins').textContent, 1);
  assert.equal(nodes.get('obs-team-bouts').children.length, 4);

  // 4. Team Kata state with 5-judge flags and Bunkai clock
  overlay.renderOverlay({
    mode: 'team_kata',
    kataScoring: 'flags',
    teamNames: { aka: 'Sri Lanka A', ao: 'Japan A' },
    kataNames: { aka: 'Suparinpei', ao: 'Papuren' },
    rosters: { aka: ['A1', 'A2', 'A3'], ao: ['B1', 'B2', 'B3'] },
    judgeFlags: ['aka', 'aka', 'aka', 'ao', 'ao'],
    bunkaiMs: 245000,
  });
  assert.equal(nodes.get('obs-aka-name').textContent, 'Sri Lanka A');
  assert.equal(nodes.get('obs-aka-kata').textContent, 'Suparinpei');
  assert.equal(nodes.get('obs-flags-row').children.length, 5);
  assert.equal(nodes.get('obs-timer').firstChild.textContent, '4:05');
  assert.equal(nodes.get('obs-clock-label').textContent, 'BUNKAI CLOCK');
});

test('Feature 2 & 3: preload.js, main.js, control.html, index.html satisfy architecture & guardrails', () => {
  const preload = fs.readFileSync(path.join(root, 'preload.js'), 'utf8');
  const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
  const control = fs.readFileSync(path.join(root, 'control.html'), 'utf8');
  const display = fs.readFileSync(path.join(root, 'index.html'), 'utf8');

  // View-only guardrail on Arena Display
  assert.doesNotMatch(display, /<button\b/i, 'index.html must remain strictly view-only');

  // Preload contextBridge API
  assert.ok(preload.includes("contextBridge.exposeInMainWorld('electronAPI'"));
  for (const method of ['saveAsset', 'removeAsset', 'loadAssetsConfig', 'saveConfig', 'exportMatchPdf', 'printMatchReport', 'openBroadcastWindow', 'getBroadcastInfo', 'updateBroadcastOptions']) {
    assert.ok(preload.includes(method), `preload.js missing ${method}`);
  }

  // Main.js HTTP server, PDF export, native disk storage, dual-monitor screen API
  assert.ok(main.includes('screen.getAllDisplays()'));
  assert.ok(main.includes("path.join(app.getPath('userData'), 'tournament-assets')"));
  assert.ok(main.includes('printToPDF'));
  assert.ok(main.includes('Tatami Chief Referee'));
  assert.ok(main.includes('Match Table Official'));
  assert.ok(main.includes('Scoreboard Operator'));
  assert.ok(main.includes('3845'));
  assert.ok(main.includes("pathname === '/events'"));

  // Control console UI triggers & all 4 modes preserved
  for (const id of ['btn-obs-overlay', 'btn-export-pdf', 'toast-container', 'obs-url-input', 'keymap-grid', 'btn-keymap-numpad', 'btn-keymap-reset']) {
    assert.ok(control.includes(`id="${id}"`), `control.html missing #${id}`);
  }
  for (const mode of ['kumite', 'team_kumite', 'kata', 'team_kata']) {
    assert.ok(control.includes(`data-set-mode="${mode}"`), `control.html missing mode ${mode}`);
  }
});

test('Feature 3: display.js accepts local disk server logo URLs and rejects external HTTPS URLs', async () => {
  const logoFields = ['main-header', 'title-sponsor', 'platinum-partner', 'gold-partner', 'silver-sponsor', 'association-partner'];
  const nodes = new Map(logoFields.map(s => [`logo-${s}`, makeNode('IMG')]));
  nodes.forEach(n => n.classList.add('hidden'));
  let stateCb = null;
  const docEvents = {};
  const context = vm.createContext({
    Tournament: require('../js/tournament.js'),
    console, setTimeout() {}, setInterval() {},
    document: {
      getElementById: id => nodes.get(id) || null,
      addEventListener(name, fn) { docEvents[name] = fn; },
    },
    window: {
      electronAPI: {
        onArenaStateUpdate: cb => { stateCb = cb; },
        onArenaBuzzerTrigger: () => {},
        loadAssetsConfig: async () => ({ logos: {}, customHorn: null }),
      },
      addEventListener() {},
    },
    localStorage: { getItem: () => null },
  });
  vm.runInContext(fs.readFileSync(path.join(root, 'js', 'display.js'), 'utf8'), context);
  await docEvents.DOMContentLoaded();

  const localUrl = 'http://localhost:3845/assets/logos/mainHeader_1733164500.png';
  stateCb({ logos: { mainHeader: localUrl, titleSponsor: 'https://untrusted.example/x.png' } });
  await Promise.resolve();
  assert.equal(nodes.get('logo-main-header').src, localUrl);
  assert.equal(nodes.get('logo-main-header').classList.contains('hidden'), false);
  assert.equal(nodes.get('logo-title-sponsor').classList.contains('hidden'), true);
});

test('Feature 4: Custom Keyboard Shortcuts Mapper handles rebind, duplicate conflict swap, Numpad preset, and input guard', () => {
  const nodes = new Map();
  const ids = [
    'settings-modal', 'modal-tournament-name', 'modal-point-gap', 'modal-custom-time',
    'btn-modal-save', 'logo-settings-status', 'edit-tournament-name', 'shortcut-hints',
    'btn-medical-timer', 'btn-manual-buzzer', 'keymap-grid', 'keymap-conflict-bar',
    'keymap-conflict-msg', 'btn-keymap-swap', 'btn-keymap-cancel-conflict',
    'btn-keymap-numpad', 'btn-keymap-reset', 'aka-score-display', 'ao-score-display',
    'aka-lead-text', 'ao-lead-text', 'input-aka-name', 'input-ao-name',
    'input-aka-country-code', 'input-ao-country-code', 'audit-log',
  ];
  ids.forEach(id => nodes.set(id, makeNode()));
  nodes.get('keymap-conflict-bar').classList.add('hidden');
  const storage = new Map();
  const docListeners = {};
  const context = vm.createContext({
    Tournament: require('../js/tournament.js'),
    console, setTimeout() {}, setInterval() {},
    document: {
      body: makeNode('BODY'),
      getElementById: id => nodes.get(id) || null,
      createElement: tag => makeNode(tag.toUpperCase()),
      querySelectorAll: () => [],
      addEventListener(name, fn) {
        docListeners[name] = docListeners[name] || [];
        docListeners[name].push(fn);
      },
    },
    window: {
      AudioContext: class { resume() {} },
      addEventListener() {},
    },
    localStorage: {
      getItem: k => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, v),
    },
  });

  vm.runInContext(fs.readFileSync(path.join(root, 'js', 'control.js'), 'utf8'), context);
  vm.runInContext('attachKeyboard(); openSettingsModal();', context);

  // Verify default keymap
  assert.equal(vm.runInContext('window.KeymapManager.getActive().akaYuko', context), 'KeyQ');
  assert.equal(vm.runInContext('window.KeymapManager.getActive().aoUndo', context), 'KeyX');

  // Trigger duplicate conflict: start listening on akaYuko, press KeyW (already bound to akaWazaAri)
  vm.runInContext('listeningAction = "akaYuko"; renderKeymapGrid();', context);
  const fireKey = (code, target = makeNode('BODY')) => {
    (docListeners.keydown || []).forEach(fn => fn({
      code, target, repeat: false, ctrlKey: false, metaKey: false, altKey: false,
      preventDefault() {}, stopPropagation() {},
    }));
  };
  fireKey('KeyW');
  assert.equal(nodes.get('keymap-conflict-bar').classList.contains('hidden'), false, 'Conflict warning should be visible');
  assert.equal(vm.runInContext('draftKeymap.akaYuko', context), 'KeyQ', 'Must not silently overwrite on duplicate');

  // Rebind akaYuko to Numpad1 (no conflict)
  fireKey('Numpad1');
  assert.equal(vm.runInContext('draftKeymap.akaYuko', context), 'Numpad1');
  assert.equal(vm.runInContext('listeningAction', context), null);

  // Save settings -> commits keymap & updates footer hints
  vm.runInContext('saveSettings();', context);
  assert.equal(vm.runInContext('window.KeymapManager.getActive().akaYuko', context), 'Numpad1');
  assert.match(nodes.get('shortcut-hints').textContent, /Num 1/);

  // Pressing Numpad1 outside inputs adds +1 to AKA; pressing it inside INPUT is ignored
  fireKey('Numpad1', makeNode('INPUT'));
  assert.equal(vm.runInContext('STATE.akaScore', context), 0, 'Shortcut must be ignored inside INPUT');
  fireKey('Numpad1', makeNode('BODY'));
  assert.equal(vm.runInContext('STATE.akaScore', context), 1, 'Rebound Numpad1 must award +1 to AKA');

  // Verify AO undo default KeyX works independently
  vm.runInContext('addPoints("ao", 2);', context);
  assert.equal(vm.runInContext('STATE.aoScore', context), 2);
  fireKey('KeyX', makeNode('BODY'));
  assert.equal(vm.runInContext('STATE.aoScore', context), 0, 'KeyX must undo AO score');
});

test('Feature 3: control.js with window.electronAPI writes logos via saveAsset without Base64 in localStorage', async () => {
  const nodes = new Map();
  const logoSuffixes = ['main-header', 'title-sponsor', 'platinum-partner', 'gold-partner', 'silver-sponsor', 'association-partner'];
  const ids = [
    'settings-modal', 'modal-tournament-name', 'modal-point-gap', 'modal-custom-time',
    'btn-modal-save', 'logo-settings-status', 'edit-tournament-name', 'toast-container',
    ...logoSuffixes.flatMap(s => [`input-logo-${s}`, `preview-logo-${s}`, `filename-logo-${s}`, `remove-logo-${s}`]),
  ];
  ids.forEach(id => nodes.set(id, makeNode()));
  const storage = new Map();
  const savedAssets = [];
  const savedConfigs = [];
  const broadcasted = [];

  const context = vm.createContext({
    Tournament: require('../js/tournament.js'),
    console, setTimeout() {}, setInterval() {},
    URL: { createObjectURL: () => 'blob:mock-logo', revokeObjectURL() {} },
    Image: class {
      set src(_v) { queueMicrotask(() => this.onload?.()); }
    },
    document: {
      body: makeNode('BODY'),
      getElementById: id => nodes.get(id) || null,
      createElement: tag => makeNode(tag.toUpperCase()),
      querySelectorAll: () => [],
      addEventListener() {},
    },
    window: {
      electronAPI: {
        broadcastState: s => broadcasted.push(s),
        saveAsset: async (slot, payload) => {
          savedAssets.push({ slot, payload });
          return { success: true, url: `http://localhost:3845/assets/logos/${slot}_1.png`, originalName: payload.originalName };
        },
        removeAsset: async (slot) => ({ success: true, slotName: slot }),
        saveConfig: async (cfg) => { savedConfigs.push(cfg); return { success: true }; },
        loadAssetsConfig: async () => ({ logos: {}, customHorn: null }),
      },
      addEventListener() {},
    },
    localStorage: {
      getItem: k => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, v),
    },
  });

  vm.runInContext(fs.readFileSync(path.join(root, 'js', 'control.js'), 'utf8'), context);
  vm.runInContext('openSettingsModal();', context);

  // Simulate uploading a 1MB PNG (> old 200KB localStorage cap)
  const input = nodes.get('input-logo-main-header');
  input.files = [{
    name: 'federation-hd.png',
    type: 'image/png',
    size: 1024 * 1024,
    arrayBuffer: async () => new Uint8Array([137, 80, 78, 71]).buffer,
  }];
  await vm.runInContext("handleLogoUpload('mainHeader', document.getElementById('input-logo-main-header'))", context);
  assert.equal(savedAssets.length, 0, 'Must stay staged until Save & Sync');

  vm.runInContext('saveSettings();', context);
  await new Promise(r => setTimeout(r, 20));

  assert.equal(savedAssets.length, 1);
  assert.equal(savedAssets[0].slot, 'mainHeader');
  assert.equal(savedConfigs.length, 1);
  assert.equal(broadcasted.at(-1).logos.mainHeader, 'http://localhost:3845/assets/logos/mainHeader_1.png');
  const rawStored = storage.get('karateMatchState') || '';
  assert.doesNotMatch(rawStored, /data:image\//, 'No Base64 logo data URLs should be stored in localStorage');
});

test('Strict Clock-Stop Scoring Interlock blocks mutations while timer runs, unlocks when stopped, and never blocks Stop/Medical/Horn', () => {
  const lockedIds = [
    'btn-aka-yuko', 'btn-aka-wazaari', 'btn-aka-ippon', 'btn-aka-undo', 'btn-aka-senshu',
    'btn-aka-ch1', 'btn-aka-ch2', 'btn-aka-ch3', 'btn-aka-hc', 'btn-aka-h', 'btn-aka-clear-penalties',
    'btn-ao-yuko', 'btn-ao-wazaari', 'btn-ao-ippon', 'btn-ao-undo', 'btn-ao-senshu',
    'btn-ao-ch1', 'btn-ao-ch2', 'btn-ao-ch3', 'btn-ao-hc', 'btn-ao-h', 'btn-ao-clear-penalties',
    'btn-time-minus-10', 'btn-time-minus-1', 'btn-time-plus-1', 'btn-time-plus-10',
    'btn-timer-reset-icon', 'btn-reset-match',
  ];
  const extraIds = [
    'btn-timer-stop', 'clock-lock-badge', 'audit-log', 'aka-score-display', 'ao-score-display',
    'aka-lead-text', 'ao-lead-text', 'settings-modal', 'modal-tournament-name', 'modal-point-gap',
    'modal-custom-time', 'modal-strict-score-lock', 'btn-modal-save', 'logo-settings-status',
    'edit-tournament-name', 'medical-overlay-ctrl', 'medical-countdown-ctrl',
  ];
  const nodes = new Map([...lockedIds, ...extraIds].map(id => [id, makeNode()]));
  nodes.get('clock-lock-badge').classList.add('hidden');
  const storage = new Map();
  const docListeners = {};

  const context = vm.createContext({
    Tournament: require('../js/tournament.js'),
    console, setTimeout() {}, clearTimeout() {}, setInterval() {},
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    confirm: () => true,
    document: {
      body: makeNode('BODY'),
      getElementById: id => nodes.get(id) || null,
      createElement: tag => makeNode(tag.toUpperCase()),
      querySelectorAll: () => [],
      addEventListener(name, fn) {
        docListeners[name] = docListeners[name] || [];
        docListeners[name].push(fn);
      },
    },
    window: {
      AudioContext: class {
        constructor() { this.currentTime = 0; this.destination = {}; }
        resume() {}
        createOscillator() { return { type: '', frequency: { setValueAtTime() {} }, connect() {}, start() {}, stop() {} }; }
        createGain() { return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} }; }
      },
      addEventListener() {},
    },
    localStorage: {
      getItem: k => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, v),
    },
  });

  vm.runInContext(fs.readFileSync(path.join(root, 'js', 'control.js'), 'utf8'), context);
  vm.runInContext('attachKeyboard();', context);

  // Default strictScoreLock is true; unlocked while stopped
  assert.equal(vm.runInContext('window.settings.strictScoreLock', context), true);
  assert.equal(vm.runInContext('isScoringLocked()', context), false);

  // Seed 1 point while stopped so undo can be tested under lock
  vm.runInContext('addPoints("aka", 1);', context);
  assert.equal(vm.runInContext('STATE.akaScore', context), 1);

  // Start timer -> interlock engages
  vm.runInContext('startTimer();', context);
  assert.equal(vm.runInContext('isScoringLocked()', context), true);
  assert.equal(nodes.get('clock-lock-badge').classList.contains('hidden'), false);
  for (const id of lockedIds) {
    assert.equal(nodes.get(id).disabled, true, `${id} should be disabled while running`);
    assert.equal(nodes.get(id).classList.contains('score-locked'), true, `${id} should have .score-locked`);
  }

  // Attempt blocked actions & keyboard shortcuts while timer runs
  const fireKey = code => {
    (docListeners.keydown || []).forEach(fn => fn({
      code, target: makeNode('BODY'), repeat: false, ctrlKey: false, metaKey: false, altKey: false,
      preventDefault() {}, stopPropagation() {},
    }));
  };
  fireKey('KeyQ'); // akaYuko
  fireKey('KeyZ'); // akaUndo
  fireKey('KeyR'); // resetMatch
  vm.runInContext('toggleSenshu("aka"); togglePenalty("aka", "ch1"); clearPenalties("aka"); adjustTime(10); undoScore("aka");', context);

  assert.equal(vm.runInContext('STATE.akaScore', context), 1, 'Score must remain unchanged while timer runs');
  assert.equal(vm.runInContext('STATE.akaSenshu', context), false);
  assert.equal(vm.runInContext('STATE.akaPenalties.ch1', context), false);
  assert.equal(nodes.get('btn-timer-stop').classList.contains('stop-pulse-warn'), true, 'STOP button must pulse on blocked attempt');
  assert.ok(vm.runInContext('auditEntries[0].msg', context).includes('Blocked: Stop timer before modifying scores'));

  // Medical timer ('M') must NEVER be locked and must auto-stop main clock first
  fireKey('KeyM');
  assert.equal(vm.runInContext('STATE.isRunning', context), false, 'Medical timer must auto-stop main clock');
  assert.equal(vm.runInContext('STATE.medicalActive', context), true, 'Medical timer must start even while clock was running');
  vm.runInContext('stopMedicalTimer();', context);

  // Stopping timer unlocks all controls & hides badge
  vm.runInContext('startTimer();', context);
  fireKey('Space'); // stopTimer must NEVER be locked
  assert.equal(vm.runInContext('STATE.isRunning', context), false);
  assert.equal(vm.runInContext('isScoringLocked()', context), false);
  assert.equal(nodes.get('clock-lock-badge').classList.contains('hidden'), true);
  assert.equal(nodes.get('btn-aka-yuko').disabled, false);

  // Disabling strictScoreLock via Settings allows scoring while running
  vm.runInContext('openSettingsModal();', context);
  nodes.get('modal-strict-score-lock').checked = false;
  vm.runInContext('saveSettings(); startTimer(); addPoints("ao", 2);', context);
  assert.equal(vm.runInContext('STATE.strictScoreLock', context), false);
  assert.equal(vm.runInContext('isScoringLocked()', context), false);
  assert.equal(vm.runInContext('STATE.aoScore', context), 2);
  assert.equal(storage.get('karateStrictScoreLock'), 'false');
});

test('CSS & HTML linter cleanup: Safari vendor prefixes, zero inline styles, and input aria-labels', () => {
  const controlCss = fs.readFileSync(path.join(root, 'css', 'control.css'), 'utf8');
  const styleCss = fs.readFileSync(path.join(root, 'css', 'style.css'), 'utf8');
  const controlHtml = fs.readFileSync(path.join(root, 'control.html'), 'utf8');
  const broadcastHtml = fs.readFileSync(path.join(root, 'broadcast.html'), 'utf8');

  assert.ok(controlCss.includes('-webkit-backdrop-filter: blur(4px); backdrop-filter: blur(4px);'));
  assert.ok(controlCss.includes('-webkit-backdrop-filter: blur(8px);'));
  assert.ok(styleCss.includes('-webkit-user-select: none;'));
  assert.ok(styleCss.includes('-webkit-backdrop-filter: blur(12px);'));
  assert.ok(broadcastHtml.includes('-webkit-user-select: none;'));

  assert.doesNotMatch(controlHtml, /\bstyle="/i, 'control.html should have no inline style attributes');
  assert.doesNotMatch(broadcastHtml, /\bstyle="/i, 'broadcast.html should have no inline style attributes');

  const inputs = controlHtml.match(/<(input|select)\b[^>]*>/g) || [];
  const missingAria = inputs.filter(tag => !/\baria-label=/.test(tag));
  assert.deepEqual(missingAria, [], 'All form inputs and selects in control.html must have aria-label');
});
