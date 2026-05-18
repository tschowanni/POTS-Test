/* ============================================================================
   TILT-TEST · POTS ACTIVE-STAND-TEST · APP-LOGIK
   ----------------------------------------------------------------------------
   Aufbau:
     CFG        Konstanten (Phasen-Dauern, Schwellen)
     State      Zentraler App-Zustand
     Utils      Hilfsfunktionen (Format, Math, Klassifikation)
     BT         Bluetooth-Modul (Polar H10 Anbindung)
     Speech     Sprachausgabe via Web Speech API
     Audio      Beep-Fallback via Web Audio API
     WakeLock   Display anlassen während Test
     Storage    LocalStorage für Test-Historie
     TestRunner Phasen-Logik (Liegen → Aufstehen → Stehen → Auswertung)
     UI         DOM-Updates & Event-Handler
   ============================================================================ */

'use strict';

/* ============================================================================
   CONFIG
   ============================================================================ */
const CFG = Object.freeze({
  LYING_DURATION:        10 * 60,
  BASELINE_WINDOW:        2 * 60,
  STANDING_DURATION:     10 * 60,
  MEASUREMENTS_AT:       [60, 180, 300, 600],
  MEASUREMENT_KEYS:      ['min1', 'min3', 'min5', 'min10'],
  MEASUREMENT_LABELS:    ['Nach 1 Min', 'Nach 3 Min', 'Nach 5 Min', 'Nach 10 Min'],
  MEASUREMENT_WINDOW:     10,

  POTS_THRESHOLD:         30,
  BORDERLINE_THRESHOLD:   25,

  STORAGE_KEY:           'tilt-test.history.v1',
  STORAGE_VERSION:        1,
  MAX_HISTORY:            50,

  HR_SERVICE_UUID:       'heart_rate',
  HR_CHARACTERISTIC:     'heart_rate_measurement',

  PREFERRED_LANGS:       ['de-CH', 'de-DE', 'de-AT', 'de'],
  SPEECH_RATE:            1.0,
  SPEECH_PITCH:           1.0,
});

/* ============================================================================
   STATE
   ============================================================================ */
const State = {
  currentScreen:   'start',
  device:          null,
  server:          null,
  characteristic:  null,
  btStatus:        'disconnected',
  currentHR:       null,
  hrSamples:       [],
  test: {
    id:                null,
    startedAt:         null,
    finishedAt:        null,
    baselineHR:        null,
    standingStartedAt: null,
    measurements:      { min1: null, min3: null, min5: null, min10: null },
  },
  phaseStartedAt:  null,
  phaseTimer:      null,
  voice:           null,
  voicesReady:     false,
  wakeLock:        null,
};

/* ============================================================================
   UTILS
   ============================================================================ */
const Utils = {
  fmtMMSS(ms) {
    if (ms == null || ms < 0) ms = 0;
    const t = Math.ceil(ms / 1000);
    const m = Math.floor(t / 60);
    const s = t % 60;
    return `${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')}`;
  },
  fmtDate(d) {
    const dt = (d instanceof Date) ? d : new Date(d);
    return `${dt.getFullYear()}.${String(dt.getDate()).padStart(2,'0')}.${String(dt.getMonth()+1).padStart(2,'0')}`;
  },
  fmtTime(d) {
    const dt = (d instanceof Date) ? d : new Date(d);
    return `${String(dt.getHours()).padStart(2,'0')}:${String(dt.getMinutes()).padStart(2,'0')}`;
  },
  uid() {
    return 't_' + Date.now().toString(36) + '_' + Math.random().toString(36).substr(2,5);
  },
  meanHR(samples, fromTs, toTs) {
    const inR = samples.filter(s => s.ts >= fromTs && s.ts <= toTs);
    if (inR.length === 0) return null;
    return Math.round(inR.reduce((a,b) => a + b.hr, 0) / inR.length);
  },
  meanRecentHR(samples, seconds) {
    const now = Date.now();
    return Utils.meanHR(samples, now - seconds * 1000, now);
  },
  classify(delta) {
    if (delta == null) return { status: 'unknown', label: 'Unbestimmt', cls: '' };
    if (delta >= CFG.POTS_THRESHOLD)        return { status: 'pos',        label: 'POTS-positiv',  cls: 'pos' };
    if (delta >= CFG.BORDERLINE_THRESHOLD)  return { status: 'borderline', label: 'Grenzwertig',   cls: 'borderline' };
    return { status: 'neg', label: 'Unauffällig', cls: 'neg' };
  },
  log(...args) {
    console.log(`[${new Date().toISOString().substr(11,8)}]`, ...args);
  },
  $(s)  { return document.querySelector(s); },
  $$(s) { return document.querySelectorAll(s); },
};

/* ============================================================================
   BLUETOOTH · Polar H10 (Heart-Rate-Service 0x180D)
   ============================================================================ */
const BT = {
  isSupported() { return 'bluetooth' in navigator; },

  async connect() {
    if (!BT.isSupported()) {
      throw new Error('Web Bluetooth nicht verfügbar. Bitte Chrome/Edge auf Android oder Desktop verwenden.');
    }
    Utils.log('BT: Pairing-Dialog öffnen ...');
    UI.setBT('connecting', 'Suchen ...');

    try {
      const device = await navigator.bluetooth.requestDevice({
        filters: [{ services: [CFG.HR_SERVICE_UUID] }],
        optionalServices: ['battery_service'],
      });
      Utils.log('BT: Gerät gewählt:', device.name);
      State.device = device;
      device.addEventListener('gattserverdisconnected', BT.onDisconnect);

      State.server = await device.gatt.connect();
      const service = await State.server.getPrimaryService(CFG.HR_SERVICE_UUID);
      State.characteristic = await service.getCharacteristic(CFG.HR_CHARACTERISTIC);
      State.characteristic.addEventListener('characteristicvaluechanged', BT.onHR);
      await State.characteristic.startNotifications();

      State.btStatus = 'connected';
      UI.setBT('connected', device.name || 'Polar H10');
      Utils.log('BT: Verbunden ✓');
      return true;
    } catch (err) {
      Utils.log('BT-Fehler:', err);
      State.btStatus = 'error';
      UI.setBT('error', 'Fehler');
      throw err;
    }
  },

  /** Parst HR-Characteristic gemäss Bluetooth SIG Spec */
  onHR(event) {
    try {
      const value = event.target.value;
      if (!value || value.byteLength < 2) return;

      const flags = value.getUint8(0);
      const is16bit = (flags & 0x01) === 1;
      const hr = is16bit
        ? value.getUint16(1, /* littleEndian */ true)
        : value.getUint8(1);

      if (hr <= 0 || hr > 250) return;

      const sample = { ts: Date.now(), hr };
      State.currentHR = hr;
      State.hrSamples.push(sample);

      // Buffer begrenzen
      if (State.hrSamples.length > 5000) {
        State.hrSamples = State.hrSamples.slice(-3000);
      }

      UI.updateLiveHR(hr);
    } catch (err) {
      Utils.log('HR-Parse-Fehler:', err);
    }
  },

  onDisconnect() {
    Utils.log('BT: Verbindung getrennt');
    State.btStatus = 'disconnected';
    State.characteristic = null;
    State.server = null;
    UI.setBT('disconnected', 'Getrennt');
  },

  async disconnect() {
    try {
      if (State.characteristic) {
        await State.characteristic.stopNotifications().catch(() => {});
      }
      if (State.server && State.server.connected) {
        State.server.disconnect();
      }
    } catch (err) {
      Utils.log('Disconnect-Fehler:', err);
    }
  },
};

/* ============================================================================
   SPEECH · Sprachausgabe Deutsch
   ============================================================================ */
const Speech = {
  init() {
    if (!('speechSynthesis' in window)) {
      Utils.log('Speech: nicht verfügbar');
      return;
    }
    // Stimmen können verzögert laden, daher zwei Wege
    Speech.pickVoice();
    speechSynthesis.addEventListener('voiceschanged', Speech.pickVoice);
  },

  pickVoice() {
    const voices = speechSynthesis.getVoices();
    if (voices.length === 0) return;
    State.voicesReady = true;
    // Bevorzugte Reihenfolge durchgehen
    for (const lang of CFG.PREFERRED_LANGS) {
      const v = voices.find(v => v.lang === lang) || voices.find(v => v.lang.startsWith(lang.split('-')[0]));
      if (v) { State.voice = v; Utils.log('Speech: Stimme gewählt:', v.name, v.lang); return; }
    }
    State.voice = voices[0];
    Utils.log('Speech: Fallback-Stimme:', State.voice.name);
  },

  /** "Aufwärmen" der Speech-API (nötig wegen User-Geste-Restriktion auf Mobile) */
  warmup() {
    if (!('speechSynthesis' in window)) return;
    try {
      const u = new SpeechSynthesisUtterance('');
      u.volume = 0;
      speechSynthesis.speak(u);
    } catch (err) { Utils.log('Warmup-Fehler:', err); }
  },

  speak(text) {
    Utils.log('Speech:', text);
    if (!('speechSynthesis' in window)) { Audio.beep(); return; }

    try {
      speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(text);
      if (State.voice) u.voice = State.voice;
      u.lang   = State.voice ? State.voice.lang : 'de-DE';
      u.rate   = CFG.SPEECH_RATE;
      u.pitch  = CFG.SPEECH_PITCH;
      u.volume = 1.0;
      speechSynthesis.speak(u);
      // Parallel: kurzer Beep, falls Stimme nicht laut genug
      Audio.beep(true);
      // Vibration als zusätzliches Signal
      if (navigator.vibrate) navigator.vibrate([200, 100, 200]);
    } catch (err) {
      Utils.log('Speech-Fehler:', err);
      Audio.beep();
    }
  },
};

/* ============================================================================
   AUDIO · Beep-Fallback wenn keine Stimme
   ============================================================================ */
const Audio = {
  ctx: null,

  ensureCtx() {
    if (!Audio.ctx) {
      try {
        Audio.ctx = new (window.AudioContext || window.webkitAudioContext)();
      } catch (err) { Utils.log('AudioContext-Fehler:', err); }
    }
    if (Audio.ctx && Audio.ctx.state === 'suspended') {
      Audio.ctx.resume().catch(() => {});
    }
  },

  /** Kurzer Beep · sanft wenn parallel zur Sprache, sonst lauter */
  beep(quiet = false) {
    Audio.ensureCtx();
    if (!Audio.ctx) return;
    try {
      const osc = Audio.ctx.createOscillator();
      const gain = Audio.ctx.createGain();
      osc.connect(gain);
      gain.connect(Audio.ctx.destination);
      osc.type = 'sine';
      osc.frequency.value = quiet ? 880 : 800;

      const now = Audio.ctx.currentTime;
      const dur = quiet ? 0.15 : 0.35;
      const vol = quiet ? 0.12 : 0.4;
      gain.gain.setValueAtTime(0, now);
      gain.gain.linearRampToValueAtTime(vol, now + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + dur);
      osc.start(now);
      osc.stop(now + dur);
    } catch (err) { Utils.log('Beep-Fehler:', err); }
  },

  /** Doppel-Beep · zur Messpunkt-Markierung */
  beepDouble() {
    Audio.beep();
    setTimeout(() => Audio.beep(), 200);
  },
};

/* ============================================================================
   WAKELOCK · Display anlassen während Test
   ============================================================================ */
const WakeLock = {
  async acquire() {
    if (!('wakeLock' in navigator)) { Utils.log('WakeLock: nicht verfügbar'); return; }
    try {
      State.wakeLock = await navigator.wakeLock.request('screen');
      Utils.log('WakeLock: aktiv');
      // Bei Tab-Reaktivierung neu anfordern
      document.addEventListener('visibilitychange', WakeLock.reacquireIfNeeded);
    } catch (err) { Utils.log('WakeLock-Fehler:', err); }
  },

  reacquireIfNeeded() {
    if (document.visibilityState === 'visible' && State.wakeLock === null) {
      WakeLock.acquire();
    }
  },

  async release() {
    if (State.wakeLock) {
      try { await State.wakeLock.release(); } catch (err) { Utils.log('WakeLock-Release-Fehler:', err); }
      State.wakeLock = null;
      Utils.log('WakeLock: freigegeben');
    }
  },
};

/* ============================================================================
   STORAGE · LocalStorage für Test-Historie
   ============================================================================ */
const Storage = {
  load() {
    try {
      const raw = localStorage.getItem(CFG.STORAGE_KEY);
      if (!raw) return [];
      const data = JSON.parse(raw);
      if (!Array.isArray(data.tests)) return [];
      return data.tests;
    } catch (err) {
      Utils.log('Storage-Lese-Fehler:', err);
      return [];
    }
  },

  save(tests) {
    try {
      const data = { version: CFG.STORAGE_VERSION, tests: tests.slice(0, CFG.MAX_HISTORY) };
      localStorage.setItem(CFG.STORAGE_KEY, JSON.stringify(data));
    } catch (err) {
      Utils.log('Storage-Schreib-Fehler:', err);
    }
  },

  add(test) {
    const tests = Storage.load();
    tests.unshift(test); // neueste zuerst
    Storage.save(tests);
  },

  clear() {
    localStorage.removeItem(CFG.STORAGE_KEY);
  },
};

/* ============================================================================
   TESTRUNNER · Phasen-Logik
   ============================================================================ */
const TestRunner = {

  /** Test starten — wechselt zur Liegephase */
  async start() {
    Utils.log('Test: Start');
    Speech.warmup();
    Audio.ensureCtx();
    await WakeLock.acquire();

    State.hrSamples = [];
    State.test = {
      id: Utils.uid(),
      startedAt: new Date().toISOString(),
      finishedAt: null,
      baselineHR: null,
      standingStartedAt: null,
      measurements: { min1: null, min3: null, min5: null, min10: null },
    };

    TestRunner.startLyingPhase();
  },

  /** Phase 1 — Liegen */
  startLyingPhase() {
    UI.showScreen('lying');
    State.phaseStartedAt = Date.now();
    Speech.speak('Test gestartet. Bitte ruhig auf den Rücken legen und normal atmen. Die Liegephase dauert zehn Minuten.');

    TestRunner.clearPhaseTimer();
    State.phaseTimer = setInterval(TestRunner.tickLying, 250);
  },

  tickLying() {
    const elapsed = (Date.now() - State.phaseStartedAt) / 1000;
    const remaining = CFG.LYING_DURATION - elapsed;
    const progress = Math.min(100, (elapsed / CFG.LYING_DURATION) * 100);

    UI.updateLyingProgress(remaining * 1000, progress);

    // Bei verbleibend 2 Min: Baseline-Erfassungs-Markierung + Ansage
    if (remaining <= CFG.BASELINE_WINDOW && remaining > CFG.BASELINE_WINDOW - 1) {
      Speech.speak('Letzte zwei Minuten. Der Ruhepuls wird jetzt gemessen.');
      UI.showBaselineCard();
    }

    // Während Baseline-Window: aktuellen Mittelwert anzeigen
    if (remaining <= CFG.BASELINE_WINDOW) {
      const baselineMean = Utils.meanHR(
        State.hrSamples,
        State.phaseStartedAt + (CFG.LYING_DURATION - CFG.BASELINE_WINDOW) * 1000,
        Date.now()
      );
      UI.updateBaselineCurrent(baselineMean);
    }

    // Ende Liegephase
    if (remaining <= 0) {
      TestRunner.clearPhaseTimer();
      TestRunner.finishLyingPhase();
    }
  },

  finishLyingPhase() {
    // Baseline-Mittelwert berechnen (letzte 2 Min)
    const fromTs = State.phaseStartedAt + (CFG.LYING_DURATION - CFG.BASELINE_WINDOW) * 1000;
    const toTs = State.phaseStartedAt + CFG.LYING_DURATION * 1000;
    const baseline = Utils.meanHR(State.hrSamples, fromTs, toTs);

    if (baseline == null) {
      // Fallback: letzten verfügbaren Wert nehmen
      const fb = Utils.meanRecentHR(State.hrSamples, 30) || State.currentHR;
      State.test.baselineHR = fb;
      Utils.log('Baseline: Fallback verwendet:', fb);
    } else {
      State.test.baselineHR = baseline;
      Utils.log('Baseline:', baseline, 'bpm');
    }

    Speech.speak('Liegephase beendet. Bitte langsam aufstehen und still stehen bleiben. Tippe auf "Ich stehe jetzt", sobald du stehst.');
    UI.showStandupScreen(State.test.baselineHR);
  },

  /** Phase 2 — Stehen wird vom User per Button gestartet */
  startStandingPhase() {
    Utils.log('Test: Stehphase Start');
    State.test.standingStartedAt = Date.now();
    State.phaseStartedAt = Date.now();
    UI.showScreen('standing');
    UI.resetMeasurementUI();
    Speech.speak('Stehphase gestartet. Bitte ruhig stehen bleiben.');

    TestRunner.clearPhaseTimer();
    State.phaseTimer = setInterval(TestRunner.tickStanding, 250);
  },

  tickStanding() {
    const elapsed = (Date.now() - State.phaseStartedAt) / 1000;
    const remaining = CFG.STANDING_DURATION - elapsed;
    const progress = Math.min(100, (elapsed / CFG.STANDING_DURATION) * 100);

    // Live-Delta
    const delta = (State.currentHR != null && State.test.baselineHR != null)
      ? State.currentHR - State.test.baselineHR : null;
    UI.updateStandingProgress(remaining * 1000, progress, delta);

    // Messungen prüfen
    for (let i = 0; i < CFG.MEASUREMENTS_AT.length; i++) {
      const t = CFG.MEASUREMENTS_AT[i];
      const key = CFG.MEASUREMENT_KEYS[i];

      // Aktive Markierung 15s vor Messung
      if (elapsed >= t - 15 && elapsed < t && State.test.measurements[key] == null) {
        UI.markMeasurementActive(key);
      }

      // Messung durchführen
      if (elapsed >= t && State.test.measurements[key] == null) {
        const measured = Utils.meanHR(
          State.hrSamples,
          State.phaseStartedAt + (t - CFG.MEASUREMENT_WINDOW) * 1000,
          State.phaseStartedAt + t * 1000
        ) || State.currentHR;

        State.test.measurements[key] = measured;
        Utils.log(`Messung ${key}:`, measured, 'bpm');

        const d = (measured != null && State.test.baselineHR != null)
          ? measured - State.test.baselineHR : null;
        UI.markMeasurementDone(key, measured, d);

        Speech.speak(`${CFG.MEASUREMENT_LABELS[i]}. Puls ${measured}. ${d != null ? (d > 0 ? 'Plus ' : '') + d : ''}.`);
        Audio.beepDouble();
      }
    }

    // Ende
    if (remaining <= 0) {
      TestRunner.clearPhaseTimer();
      TestRunner.finishTest();
    }
  },

  /** Test abschliessen — Auswertung */
  finishTest() {
    Utils.log('Test: Abschluss');
    State.test.finishedAt = new Date().toISOString();

    // Resultat berechnen
    const measurements = State.test.measurements;
    const standingValues = Object.values(measurements).filter(v => v != null);
    const maxStanding = standingValues.length > 0 ? Math.max(...standingValues) : null;
    const baseline = State.test.baselineHR;
    const delta = (maxStanding != null && baseline != null) ? maxStanding - baseline : null;
    const verdict = Utils.classify(delta);

    const testRecord = {
      ...State.test,
      maxStandingHR: maxStanding,
      delta,
      verdict: verdict.status,
      verdictLabel: verdict.label,
    };

    Storage.add(testRecord);
    WakeLock.release();

    Speech.speak(`Test abgeschlossen. Anstieg ${delta} bpm. Ergebnis: ${verdict.label}.`);
    UI.showResult(testRecord);
  },

  /** Test abbrechen */
  abort() {
    if (!confirm('Test wirklich abbrechen? Daten gehen verloren.')) return;
    Utils.log('Test: Abbruch');
    TestRunner.clearPhaseTimer();
    WakeLock.release();
    speechSynthesis.cancel();
    UI.showScreen('start');
  },

  clearPhaseTimer() {
    if (State.phaseTimer) {
      clearInterval(State.phaseTimer);
      State.phaseTimer = null;
    }
  },
};

/* ============================================================================
   UI · DOM-Manipulation
   ============================================================================ */
const UI = {
  init() {
    // Buttons
    Utils.$('#bt-pill').addEventListener('click', UI.onBTClick);
    Utils.$('#btn-start').addEventListener('click', UI.onStartTest);
    Utils.$('#btn-history').addEventListener('click', () => UI.showScreen('history'));
    Utils.$('#btn-abort-lying').addEventListener('click', TestRunner.abort);
    Utils.$('#btn-standing-start').addEventListener('click', TestRunner.startStandingPhase);
    Utils.$('#btn-abort-standup').addEventListener('click', TestRunner.abort);
    Utils.$('#btn-abort-standing').addEventListener('click', TestRunner.abort);
    Utils.$('#btn-new-test').addEventListener('click', () => UI.showScreen('start'));
    Utils.$('#btn-show-history').addEventListener('click', () => UI.showScreen('history'));
    Utils.$('#btn-history-back').addEventListener('click', () => UI.showScreen('start'));
    Utils.$('#btn-history-clear').addEventListener('click', UI.onClearHistory);

    // Modal schliessen bei Backdrop-Klick
    Utils.$('#modal-backdrop').addEventListener('click', (e) => {
      if (e.target.id === 'modal-backdrop') UI.closeModal();
    });

    // Bluetooth-Verfügbarkeit prüfen
    if (!BT.isSupported()) {
      Utils.$('#bt-warning').style.display = 'block';
      Utils.$('#btn-start').disabled = true;
    }
  },

  /** Screen-Wechsel */
  showScreen(name) {
    Utils.$$('.screen').forEach(s => s.classList.remove('active'));
    const el = Utils.$(`#screen-${name}`);
    if (el) el.classList.add('active');
    State.currentScreen = name;

    // History-Screen neu laden wenn geöffnet
    if (name === 'history') UI.renderHistory();
  },

  /** Bluetooth-Pill aktualisieren */
  setBT(status, text) {
    const pill = Utils.$('#bt-pill');
    const tx = Utils.$('#bt-text');
    pill.classList.remove('disconnected', 'connecting', 'connected', 'error');
    pill.classList.add(status);
    tx.textContent = text;
  },

  /** Live-Puls-Anzeige während Phasen */
  updateLiveHR(hr) {
    if (State.currentScreen === 'lying') {
      const el = Utils.$('#lying-hr');
      el.textContent = hr;
      el.classList.remove('no-signal');
    } else if (State.currentScreen === 'standing') {
      const el = Utils.$('#standing-hr');
      el.textContent = hr;
      el.classList.remove('no-signal');
      const delta = State.test.baselineHR != null ? hr - State.test.baselineHR : null;
      if (delta != null) {
        Utils.$('#standing-delta').textContent =
          `${delta >= 0 ? '+' : ''}${delta} gegenüber Liegend`;
      }
    } else if (State.currentScreen === 'standup') {
      Utils.$('#standup-baseline').textContent = State.test.baselineHR || hr;
    }
  },

  updateLyingProgress(remainingMs, progressPct) {
    Utils.$('#lying-timer').textContent = Utils.fmtMMSS(remainingMs);
    Utils.$('#lying-progress').style.width = `${progressPct}%`;
    // Warnung in letzten 30s
    const tv = Utils.$('#lying-timer');
    const pf = Utils.$('#lying-progress');
    if (remainingMs <= 30000) {
      tv.classList.add('warning');
      pf.classList.add('warning');
    } else {
      tv.classList.remove('warning');
      pf.classList.remove('warning');
    }
  },

  updateStandingProgress(remainingMs, progressPct, delta) {
    Utils.$('#standing-timer').textContent = Utils.fmtMMSS(remainingMs);
    Utils.$('#standing-progress').style.width = `${progressPct}%`;

    // Nächste-Messung-Caption
    const elapsed = CFG.STANDING_DURATION - Math.ceil(remainingMs / 1000);
    const nextMs = CFG.MEASUREMENTS_AT.find(t => t > elapsed);
    if (nextMs) {
      const secsToNext = nextMs - elapsed;
      Utils.$('#standing-timer-cap').textContent = `Nächste Messung in ${Utils.fmtMMSS(secsToNext * 1000)}`;
    } else {
      Utils.$('#standing-timer-cap').textContent = 'Verbleibend · Stehen';
    }
  },

  showBaselineCard() {
    Utils.$('#baseline-card').style.display = 'block';
    Utils.$('#lying-instruction').textContent = 'Letzte 2 Minuten — Ruhepuls wird gemessen';
  },

  updateBaselineCurrent(hr) {
    Utils.$('#baseline-current').textContent = hr != null ? `${hr} bpm` : '-- bpm';
  },

  showStandupScreen(baseline) {
    UI.showScreen('standup');
    Utils.$('#standup-baseline').textContent = baseline != null ? baseline : '--';
  },

  /** Messpunkt-UI: aktiv markieren (kurz vor Messung) */
  markMeasurementActive(key) {
    const item = Utils.$(`.stage-item[data-measure="${key}"]`);
    if (!item) return;
    const num = item.querySelector('.stage-num');
    const val = item.querySelector('.stage-val');
    num.classList.add('active');
    val.classList.add('active');
    val.classList.remove('pending');
    val.textContent = 'Messung läuft ...';
  },

  /** Messpunkt-UI: Wert eintragen und als erledigt markieren */
  markMeasurementDone(key, hr, delta) {
    const item = Utils.$(`.stage-item[data-measure="${key}"]`);
    if (!item) return;
    const num = item.querySelector('.stage-num');
    const val = item.querySelector('.stage-val');
    num.classList.remove('active');
    num.classList.add('done');
    num.textContent = '✓';
    val.classList.remove('active', 'pending');
    val.innerHTML = `${hr} bpm<span class="delta">(${delta >= 0 ? '+' : ''}${delta})</span>`;
  },

  /** Messpunkt-UI für neuen Test zurücksetzen */
  resetMeasurementUI() {
    CFG.MEASUREMENT_KEYS.forEach((key, idx) => {
      const item = Utils.$(`.stage-item[data-measure="${key}"]`);
      if (!item) return;
      const num = item.querySelector('.stage-num');
      const val = item.querySelector('.stage-val');
      num.className = 'stage-num';
      num.textContent = String([1,3,5,10][idx]);
      val.className = 'stage-val pending';
      val.textContent = '—';
    });

    // Erstes Element direkt als active
    const first = Utils.$(`.stage-item[data-measure="min1"] .stage-num`);
    if (first) first.classList.add('active');
  },

  /** Resultat-Screen befüllen */
  showResult(record) {
    UI.showScreen('result');

    const card = Utils.$('#result-card');
    const status = Utils.$('#result-status');
    card.classList.remove('danger', 'success', 'standing', 'accent');

    const verdict = Utils.classify(record.delta);
    status.classList.remove('pos', 'neg', 'borderline');
    status.classList.add(verdict.cls);

    if (verdict.status === 'pos') {
      card.classList.add('danger');
      status.textContent = '⚠ ' + verdict.label;
    } else if (verdict.status === 'borderline') {
      card.classList.add('standing');
      status.textContent = '⚠ ' + verdict.label + ' (≥25, <30)';
    } else if (verdict.status === 'neg') {
      card.classList.add('success');
      status.textContent = '✓ ' + verdict.label;
    } else {
      status.textContent = '— Unbestimmt —';
    }

    Utils.$('#result-meta').textContent =
      `Test vom ${Utils.fmtDate(record.startedAt)} um ${Utils.fmtTime(record.startedAt)}`;

    Utils.$('#result-delta').textContent =
      (record.delta != null ? (record.delta >= 0 ? '+' : '') + record.delta : '--');

    Utils.$('#result-baseline').textContent = record.baselineHR != null ? record.baselineHR : '--';
    Utils.$('#result-max').textContent = record.maxStandingHR != null ? record.maxStandingHR : '--';

    Utils.$('#result-row-baseline').textContent =
      record.baselineHR != null ? `${record.baselineHR} bpm` : '-- bpm';
    Utils.$('#result-row-min1').textContent =
      record.measurements.min1 != null ? `${record.measurements.min1} bpm` : '-- bpm';
    Utils.$('#result-row-min3').textContent =
      record.measurements.min3 != null ? `${record.measurements.min3} bpm` : '-- bpm';
    Utils.$('#result-row-min5').textContent =
      record.measurements.min5 != null ? `${record.measurements.min5} bpm` : '-- bpm';
    Utils.$('#result-row-min10').textContent =
      record.measurements.min10 != null ? `${record.measurements.min10} bpm` : '-- bpm';
  },

  /** History-Liste rendern */
  renderHistory() {
    const tests = Storage.load();
    const list = Utils.$('#history-list');
    const count = Utils.$('#history-count');

    count.textContent = tests.length === 0
      ? 'Noch keine gespeicherten Tests'
      : `${tests.length} gespeicherte${tests.length === 1 ? 'r Test' : ' Tests'}`;

    if (tests.length === 0) {
      list.innerHTML = '<div class="history-empty">Keine Tests vorhanden. Führe deinen ersten Test durch.</div>';
      return;
    }

    list.innerHTML = tests.map(t => {
      const verdict = Utils.classify(t.delta);
      const date = Utils.fmtDate(t.startedAt);
      const time = Utils.fmtTime(t.startedAt);
      return `
        <div class="history-item ${verdict.cls}" data-id="${t.id}">
          <div class="history-meta">${date} · ${time}</div>
          <div class="history-row">
            <div class="history-values">${t.baselineHR ?? '--'} → ${t.maxStandingHR ?? '--'} bpm</div>
            <div class="history-delta ${verdict.cls}">${t.delta != null ? (t.delta >= 0 ? '+' : '') + t.delta : '--'}</div>
          </div>
        </div>
      `;
    }).join('');

    // Click-Handler für Detail-Modal
    Utils.$$('#history-list .history-item').forEach(el => {
      el.addEventListener('click', () => {
        const id = el.dataset.id;
        const t = tests.find(x => x.id === id);
        if (t) UI.showDetailModal(t);
      });
    });
  },

  showDetailModal(t) {
    const verdict = Utils.classify(t.delta);
    const m = t.measurements || {};
    const html = `
      <h1 style="margin-bottom:4px;">${Utils.fmtDate(t.startedAt)}</h1>
      <div class="subtitle">Test um ${Utils.fmtTime(t.startedAt)}</div>

      <div class="card result-card ${verdict.cls === 'pos' ? 'danger' : verdict.cls === 'borderline' ? 'standing' : 'success'}">
        <div class="res-status ${verdict.cls}">${verdict.label}</div>
        <div class="res-delta">${t.delta != null ? (t.delta >= 0 ? '+' : '') + t.delta : '--'}</div>
        <div class="res-delta-lbl">bpm · Delta Stehen − Liegend</div>
        <div class="res-summary">
          <div class="res-cell"><div class="lbl">Liegend</div><div class="val">${t.baselineHR ?? '--'}</div></div>
          <div class="res-cell"><div class="lbl">Stehend max</div><div class="val">${t.maxStandingHR ?? '--'}</div></div>
        </div>
      </div>

      <div class="card">
        <div class="divider">Detail · Messpunkte</div>
        <div class="stage-list">
          <div class="stage-item"><span class="stage-time" style="width:110px;">Liegend (Ø)</span><span class="stage-val" style="margin-left:auto;">${t.baselineHR ?? '--'} bpm</span></div>
          <div class="stage-item"><span class="stage-time" style="width:110px;">Nach 1 Min</span><span class="stage-val" style="margin-left:auto;">${m.min1 ?? '--'} bpm</span></div>
          <div class="stage-item"><span class="stage-time" style="width:110px;">Nach 3 Min</span><span class="stage-val" style="margin-left:auto;">${m.min3 ?? '--'} bpm</span></div>
          <div class="stage-item"><span class="stage-time" style="width:110px;">Nach 5 Min</span><span class="stage-val" style="margin-left:auto;">${m.min5 ?? '--'} bpm</span></div>
          <div class="stage-item"><span class="stage-time" style="width:110px;">Nach 10 Min</span><span class="stage-val" style="margin-left:auto;">${m.min10 ?? '--'} bpm</span></div>
        </div>
      </div>

      <button class="btn-ghost" onclick="UI.closeModal()">Schliessen</button>
    `;
    Utils.$('#modal-content').innerHTML = '<div class="modal-handle"></div>' + html;
    Utils.$('#modal-backdrop').classList.add('active');
  },

  closeModal() {
    Utils.$('#modal-backdrop').classList.remove('active');
  },

  /* ----- Event-Handler ----------------------------------------------------- */
  async onBTClick() {
    if (State.btStatus === 'connected') {
      if (confirm('Verbindung zum Brustgurt trennen?')) {
        await BT.disconnect();
      }
      return;
    }
    try {
      await BT.connect();
    } catch (err) {
      alert('Bluetooth-Fehler: ' + (err.message || err));
    }
  },

  async onStartTest() {
    if (State.btStatus !== 'connected') {
      const wantConnect = confirm(
        'Kein Brustgurt verbunden.\n\nMöchtest du jetzt verbinden?\n\n(Bei Abbruch startet der Test ohne Live-Daten — du müsstest dann manuell eingreifen.)'
      );
      if (wantConnect) {
        try {
          await BT.connect();
        } catch (err) {
          alert('Bluetooth-Fehler: ' + (err.message || err) + '\n\nTest wird abgebrochen.');
          return;
        }
      } else {
        return;
      }
    }
    TestRunner.start();
  },

  onClearHistory() {
    if (!confirm('Wirklich alle gespeicherten Tests löschen?\nDieser Vorgang kann nicht rückgängig gemacht werden.')) return;
    Storage.clear();
    UI.renderHistory();
  },
};

/* ============================================================================
   INIT
   ============================================================================ */
document.addEventListener('DOMContentLoaded', () => {
  Speech.init();
  UI.init();
  Utils.log('Tilt-Test v1.0 bereit');
});

// Globale Verfügbarkeit (für onclick-Handler im Modal)
window.UI = UI;
