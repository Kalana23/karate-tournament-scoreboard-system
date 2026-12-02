/**
 * ============================================================
 * OBS BROADCAST OVERLAY RECEIVER
 * WKF Karate Tournament Scoreboard System  |  js/broadcast.js
 * ============================================================
 * View-only TV Lower-Thirds / Corner Score Bug receiver.
 * Syncs live via:
 *   1. Electron IPC (window.electronAPI)
 *   2. Local HTTP Server-Sent Events (/events) + /state (OBS Browser Source)
 *   3. localStorage fallback
 */

'use strict';

(function () {
  const $ = (id) => document.getElementById(id);

  const VALID_LOGO_URL = /^(?:http:\/\/(?:localhost|127\.0\.0\.1):\d+\/assets\/logos\/[A-Za-z0-9._%-]+(?:\?v=\d+)?|data:image\/(?:png|jpeg|svg\+xml);base64,[A-Za-z0-9+/]+={0,2})$/;

  const EL = {
    logo: $('obs-logo'),
    tatami: $('obs-tatami'),
    modeBadge: $('obs-mode-badge'),
    category: $('obs-category'),
    bout: $('obs-bout'),
    round: $('obs-round'),
    akaCountry: $('obs-aka-country'),
    akaName: $('obs-aka-name'),
    akaSenshu: $('obs-aka-senshu'),
    akaScore: $('obs-aka-score'),
    akaKata: $('obs-aka-kata'),
    akaRoster: $('obs-aka-roster'),
    aoCountry: $('obs-ao-country'),
    aoName: $('obs-ao-name'),
    aoSenshu: $('obs-ao-senshu'),
    aoScore: $('obs-ao-score'),
    aoKata: $('obs-ao-kata'),
    aoRoster: $('obs-ao-roster'),
    timer: $('obs-timer'),
    timerMs: $('obs-timer-ms'),
    clockLabel: $('obs-clock-label'),
    flagsRow: $('obs-flags-row'),
    kataPointsStrip: $('obs-kata-points-strip'),
    kataMarksAka: $('obs-kata-marks-aka'),
    kataMarksAo: $('obs-kata-marks-ao'),
    akaTeamWins: $('obs-aka-team-wins'),
    aoTeamWins: $('obs-ao-team-wins'),
    teamBouts: $('obs-team-bouts'),
    medicalBanner: $('obs-medical-banner'),
    medicalCount: $('obs-medical-count'),
    hanteiBanner: $('obs-hantei-banner'),
    winnerBanner: $('obs-winner-banner'),
    winnerCorner: $('obs-winner-corner'),
    winnerName: $('obs-winner-name'),
    winnerReason: $('obs-winner-reason'),
  };

  let lastTeamSig = '';
  let lastKataSig = '';
  let queryLockedBg = null;
  let queryLockedPos = null;

  function applyQueryOverrides() {
    try {
      const params = new URLSearchParams(window.location.search);
      const bg = params.get('bg');
      const pos = params.get('pos');
      if (['transparent', 'green', 'blue'].includes(bg)) {
        queryLockedBg = bg;
        document.body.dataset.bg = bg;
      }
      if (['bottom', 'top-left'].includes(pos)) {
        queryLockedPos = pos;
        document.body.dataset.position = pos;
      }
    } catch (_) {}
  }

  function applyOptions(opts) {
    if (!opts || typeof opts !== 'object') return;
    if (!queryLockedBg && ['transparent', 'green', 'blue'].includes(opts.bg)) {
      document.body.dataset.bg = opts.bg;
    }
    if (!queryLockedPos && ['bottom', 'top-left'].includes(opts.position)) {
      document.body.dataset.position = opts.position;
    }
  }

  function formatMs(ms) {
    const safe = Math.max(0, Number(ms) || 0);
    const totalS = Math.floor(safe / 1000);
    const m = Math.floor(totalS / 60);
    const s = totalS % 60;
    const cs = Math.floor((safe % 1000) / 10);
    return {
      main: `${m}:${s < 10 ? '0' : ''}${s}`,
      ms: cs < 10 ? `0${cs}` : `${cs}`,
    };
  }

  function updateLogo(src) {
    if (!EL.logo) return;
    if (typeof src === 'string' && src && EL.logo.getAttribute('src') === src) return;
    if (typeof src !== 'string' || !src || !VALID_LOGO_URL.test(src)) {
      EL.logo.classList.add('hidden');
      EL.logo.removeAttribute('src');
      return;
    }
    EL.logo.classList.add('hidden');
    EL.logo.onload = () => {
      if (EL.logo.getAttribute('src') === src) EL.logo.classList.remove('hidden');
    };
    EL.logo.onerror = () => {
      if (EL.logo.getAttribute('src') === src) EL.logo.classList.add('hidden');
    };
    EL.logo.src = src;
  }

  function applyPenaltyDot(id, active, isDanger) {
    const el = $(id);
    if (!el) return;
    el.classList.remove('warn', 'danger');
    if (active) el.classList.add(isDanger ? 'danger' : 'warn');
  }

  function renderTeamStrip(state) {
    const sig = JSON.stringify([state.teamFormat, state.teamBouts]);
    if (sig === lastTeamSig) return;
    lastTeamSig = sig;

    const status = Tournament.teamStatus(state);
    if (EL.akaTeamWins) EL.akaTeamWins.textContent = status.akaWins;
    if (EL.aoTeamWins) EL.aoTeamWins.textContent = status.aoWins;

    if (!EL.teamBouts) return;
    EL.teamBouts.replaceChildren();
    for (let i = 0; i < status.max; i++) {
      const b = state.teamBouts?.[i];
      const dot = document.createElement('span');
      dot.className = 'obs-bout-dot';
      const label = i < state.teamFormat ? `B${i + 1}` : `EX${i - state.teamFormat + 1}`;
      dot.textContent = b ? `${label}: ${b.akaScore}-${b.aoScore}` : label;
      dot.dataset.winner = b?.winner || '';
      EL.teamBouts.appendChild(dot);
    }
  }

  function renderKataDetails(state) {
    const sig = JSON.stringify([state.mode, state.kataScoring, state.kataNames, state.judgeFlags, state.kataResults, state.rosters]);
    if (sig === lastKataSig) return;
    lastKataSig = sig;

    if (EL.akaKata) EL.akaKata.textContent = state.kataNames?.aka || 'KATA PENDING';
    if (EL.aoKata) EL.aoKata.textContent = state.kataNames?.ao || 'KATA PENDING';
    if (EL.akaRoster) EL.akaRoster.textContent = (state.rosters?.aka || []).filter(Boolean).join(' · ');
    if (EL.aoRoster) EL.aoRoster.textContent = (state.rosters?.ao || []).filter(Boolean).join(' · ');

    // 5-Judge Flags inside center pod
    const isFlags = state.kataScoring === 'flags';
    if (EL.flagsRow) {
      EL.flagsRow.classList.toggle('hidden', !isFlags);
      EL.flagsRow.replaceChildren();
      if (isFlags) {
        const flags = state.judgeFlags || Array(5).fill(null);
        flags.forEach((f, idx) => {
          const dot = document.createElement('span');
          dot.className = 'obs-flag-dot';
          dot.dataset.flag = f || '';
          dot.textContent = `${idx + 1}`;
          EL.flagsRow.appendChild(dot);
        });
      }
    }

    // 5/7 Judge Point Scorecards Strip below score bug
    const showPoints = state.kataScoring === 'points' && state.kataResults;
    if (EL.kataPointsStrip) {
      EL.kataPointsStrip.classList.toggle('hidden', !showPoints);
      if (showPoints) {
        const fillSide = (container, label, result) => {
          if (!container) return;
          container.replaceChildren();
          const tag = document.createElement('span');
          tag.style.color = label === 'AKA' ? '#f87171' : '#60a5fa';
          tag.textContent = `${label}:`;
          container.appendChild(tag);
          if (result?.values) {
            result.values.forEach((val, idx) => {
              const pill = document.createElement('span');
              pill.className = 'kata-mark-pill' + (result.dropped?.includes(idx) ? ' dropped' : '');
              pill.textContent = Number(val).toFixed(1);
              container.appendChild(pill);
            });
          }
        };
        fillSide(EL.kataMarksAka, 'AKA', state.kataResults.aka);
        fillSide(EL.kataMarksAo, 'AO', state.kataResults.ao);
      }
    }
  }

  function renderOverlay(rawState) {
    if (!rawState || typeof rawState !== 'object') return;
    const state = Tournament.viewState(rawState);
    const mode = state.mode || 'kumite';
    const isKata = Tournament.isKata(mode);

    document.body.dataset.mode = mode;

    // 1. Logo & Metadata
    updateLogo(state.logos?.mainHeader);
    if (EL.tatami) EL.tatami.textContent = state.tatamiName || 'TATAMI 1';
    if (EL.modeBadge) EL.modeBadge.textContent = mode.replace(/_/g, ' ').toUpperCase();
    if (EL.category) EL.category.textContent = String(state.categoryText || '').replace(/^Category:\s*/i, '') || 'OPEN';
    if (EL.bout) EL.bout.textContent = `BOUT #${state.boutNumber || '1'}`;
    if (EL.round) EL.round.textContent = state.roundLabel || '';

    // 2. Competitor Identity & Scores
    if (EL.akaName) EL.akaName.textContent = state.akaName || 'AKA';
    if (EL.akaCountry) EL.akaCountry.textContent = state.akaCountry || 'SRI';
    if (EL.aoName) EL.aoName.textContent = state.aoName || 'AO';
    if (EL.aoCountry) EL.aoCountry.textContent = state.aoCountry || 'JPN';

    if (EL.akaScore) {
      EL.akaScore.textContent = state.akaScore ?? 0;
      EL.akaScore.classList.toggle('winner-glow', state.winner === 'aka');
    }
    if (EL.aoScore) {
      EL.aoScore.textContent = state.aoScore ?? 0;
      EL.aoScore.classList.toggle('winner-glow', state.winner === 'ao');
    }

    // 3. Senshu
    EL.akaSenshu?.classList.toggle('hidden', !state.akaSenshu);
    EL.aoSenshu?.classList.toggle('hidden', !state.aoSenshu);

    // 4. Penalties (Kumite / Team Kumite)
    if (!isKata) {
      const ap = state.akaPenalties || {};
      const bp = state.aoPenalties || {};
      applyPenaltyDot('obs-aka-ch1', ap.ch1, false);
      applyPenaltyDot('obs-aka-ch2', ap.ch2, false);
      applyPenaltyDot('obs-aka-ch3', ap.ch3, false);
      applyPenaltyDot('obs-aka-hc',  ap.hc,  true);
      applyPenaltyDot('obs-aka-h',   ap.h,   true);
      applyPenaltyDot('obs-ao-ch1',  bp.ch1, false);
      applyPenaltyDot('obs-ao-ch2',  bp.ch2, false);
      applyPenaltyDot('obs-ao-ch3',  bp.ch3, false);
      applyPenaltyDot('obs-ao-hc',   bp.hc,  true);
      applyPenaltyDot('obs-ao-h',    bp.h,   true);
    }

    // 5. Center Timer / Bunkai / Kata Display
    if (EL.timer) {
      if (mode === 'team_kata') {
        EL.timer.classList.remove('hidden', 'atoshi', 'ended');
        const fmt = formatMs(state.bunkaiMs ?? 300000);
        if (EL.timer.firstChild) EL.timer.firstChild.textContent = fmt.main;
        if (EL.timerMs) EL.timerMs.textContent = '.' + fmt.ms;
        if ((state.bunkaiMs ?? 300000) <= 0) EL.timer.classList.add('ended');
        if (EL.clockLabel) EL.clockLabel.textContent = 'BUNKAI CLOCK';
      } else if (mode === 'kata') {
        EL.timer.classList.add('hidden');
        if (EL.clockLabel) {
          EL.clockLabel.textContent = state.kataScoring === 'points'
            ? `KATA · ${state.judgeCount || 5} JUDGES`
            : 'KATA · 5 FLAGS';
        }
      } else {
        EL.timer.classList.remove('hidden', 'atoshi', 'ended');
        const ms = state.timerMs ?? 0;
        const fmt = formatMs(ms);
        if (EL.timer.firstChild) EL.timer.firstChild.textContent = fmt.main;
        if (EL.timerMs) EL.timerMs.textContent = '.' + fmt.ms;
        if (ms <= 0) EL.timer.classList.add('ended');
        else if (ms <= 15000) EL.timer.classList.add('atoshi');
        if (EL.clockLabel) {
          EL.clockLabel.textContent = ms <= 15000 && ms > 0 ? 'ATOSHI BARAKU' : (state.isRunning ? 'LIVE BOUT' : 'MATCH CLOCK');
        }
      }
    }

    // 6. Mode-Specific Strips
    if (mode === 'team_kumite') renderTeamStrip(state);
    if (isKata) renderKataDetails(state);

    // 7. Animated Event Banners
    if (EL.medicalBanner) {
      const showMed = !isKata && Boolean(state.medicalActive);
      EL.medicalBanner.classList.toggle('open', showMed);
      EL.medicalBanner.classList.toggle('urgent', showMed && (state.medicalMs ?? 10000) <= 3000);
      if (showMed && EL.medicalCount) {
        EL.medicalCount.textContent = Math.max(0, Math.ceil((state.medicalMs ?? 10000) / 1000));
      }
    }

    if (EL.hanteiBanner) {
      EL.hanteiBanner.classList.toggle('open', !isKata && Boolean(state.hanteiMode));
    }

    if (EL.winnerBanner) {
      const hasWinner = Boolean(state.winner);
      EL.winnerBanner.classList.toggle('open', hasWinner);
      if (hasWinner) {
        const corner = state.winner;
        EL.winnerBanner.dataset.corner = corner;
        if (EL.winnerCorner) EL.winnerCorner.textContent = `${corner.toUpperCase()} WINS`;
        if (EL.winnerName) EL.winnerName.textContent = corner === 'aka' ? (state.akaName || 'AKA') : (state.aoName || 'AO');
        const reason = state.winReason || (isKata ? `${mode.replace(/_/g, ' ').toUpperCase()} VICTORY` : 'OFFICIAL VICTORY');
        if (EL.winnerReason) EL.winnerReason.textContent = `· ${reason}`;
      }
    }
  }

  function setupTimerNode() {
    if (!EL.timer || !EL.timerMs) return;
    EL.timer.innerHTML = '';
    EL.timer.appendChild(document.createTextNode('2:00'));
    EL.timer.appendChild(EL.timerMs);
    EL.timerMs.textContent = '.00';
  }

  function connectHttpStream() {
    const isHttp = window.location.protocol === 'http:' || window.location.protocol === 'https:';
    if (!isHttp) return;

    // Initial snapshot
    fetch('/state', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!data) return;
        if (data.options) applyOptions(data.options);
        if (data.state) renderOverlay(data.state);
      })
      .catch(() => {});

    // Live SSE stream with automatic reconnection
    let es = null;
    const connect = () => {
      try {
        es = new EventSource('/events');
        es.addEventListener('state', (ev) => {
          try { renderOverlay(JSON.parse(ev.data)); } catch (_) {}
        });
        es.addEventListener('options', (ev) => {
          try { applyOptions(JSON.parse(ev.data)); } catch (_) {}
        });
        es.onerror = () => {
          try { es.close(); } catch (_) {}
          setTimeout(connect, 2000);
        };
      } catch (_) {}
    };
    connect();
  }

  document.addEventListener('DOMContentLoaded', () => {
    setupTimerNode();
    applyQueryOverrides();

    // 1. Electron Preload Bridge (when opened in dedicated Electron Broadcast Window)
    if (window.electronAPI) {
      window.electronAPI.onArenaStateUpdate((state) => renderOverlay(state));
      window.electronAPI.onBroadcastOptionsUpdate((opts) => applyOptions(opts));
      window.electronAPI.getBroadcastInfo?.().then((info) => {
        if (info?.options) applyOptions(info.options);
      }).catch(() => {});
    }

    // 2. OBS Browser Source HTTP/SSE Stream
    connectHttpStream();

    // 3. LocalStorage fallback (browser preview / direct file open)
    try {
      const stored = localStorage.getItem('karateMatchState');
      if (stored) renderOverlay(JSON.parse(stored));
      const storedOpts = localStorage.getItem('karateBroadcastOptions');
      if (storedOpts) applyOptions(JSON.parse(storedOpts));
    } catch (_) {}

    window.addEventListener('storage', (e) => {
      if (e.key === 'karateMatchState' && e.newValue) {
        try { renderOverlay(JSON.parse(e.newValue)); } catch (_) {}
      }
      if (e.key === 'karateBroadcastOptions' && e.newValue) {
        try { applyOptions(JSON.parse(e.newValue)); } catch (_) {}
      }
    });
  });

  // Expose pure render helper for automated testing
  window.BroadcastOverlay = { renderOverlay, applyOptions };
})();
