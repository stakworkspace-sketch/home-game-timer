(() => {
  'use strict';

  const STORAGE_KEY = 'home-game-timer:v1';
  const FIVE_MINUTES = 5 * 60 * 1000;
  const ONE_MINUTE = 60 * 1000;
  const MAX_MANUAL_HOURS = 99;

  const $ = (selector) => document.querySelector(selector);
  const els = {
    app: $('#app'),
    timerDisplay: $('#timer-display'),
    timerLabel: $('#timer-label'),
    timerStatus: $('#timer-status'),
    message: $('#message'),
    countdownSettings: $('#countdown-settings'),
    startPauseButton: $('#start-pause-button'),
    resetButton: $('#reset-button'),
    visualModeButton: $('#visual-mode-button'),
    handoffButton: $('#handoff-button'),
    setTimeButton: $('#set-time-button'),
    finishedOverlay: $('#finished-overlay'),
    dismissFinishedButton: $('#dismiss-finished-button'),
    hoursPicker: $('#hours-picker'),
    minutesPicker: $('#minutes-picker'),
    secondsPicker: $('#seconds-picker'),
    modeButtons: [...document.querySelectorAll('[data-mode]')],
  };

  let audioContext = null;
  let wakeLock = null;
  let messageTimer = null;
  const pickerValues = { hours: 0, minutes: 0, seconds: 0 };
  const pickerMaximums = { hours: 99, minutes: 59, seconds: 59 };
  const pickerScrollTimers = new Map();
  const PICKER_ROW_HEIGHT = 48;

  const defaultState = () => ({
    version: 1,
    activeMode: 'up',
    visualOnly: false,
    countUp: {
      elapsedMs: 0,
      running: false,
      startedAt: null,
    },
    countdown: {
      remainingMs: 0,
      plannedMs: 0,
      running: false,
      startedAt: null,
      finished: false,
      finishedAcknowledged: false,
      cueFivePlayed: false,
      cueOnePlayed: false,
      alarmPlayed: false,
    },
  });

  let state = loadState();

  function buildTimePickers() {
    Object.entries({
      hours: els.hoursPicker,
      minutes: els.minutesPicker,
      seconds: els.secondsPicker,
    }).forEach(([unit, picker]) => {
      if (!picker) return;
      const fragment = document.createDocumentFragment();
      const topSpacer = document.createElement('div');
      topSpacer.className = 'picker-spacer';
      topSpacer.setAttribute('aria-hidden', 'true');
      fragment.appendChild(topSpacer);

      for (let value = 0; value <= pickerMaximums[unit]; value += 1) {
        const option = document.createElement('button');
        option.type = 'button';
        option.className = 'picker-option';
        option.dataset.value = String(value);
        option.setAttribute('role', 'option');
        option.setAttribute('aria-selected', String(value === 0));
        option.textContent = String(value).padStart(2, '0');
        fragment.appendChild(option);
      }

      const bottomSpacer = document.createElement('div');
      bottomSpacer.className = 'picker-spacer';
      bottomSpacer.setAttribute('aria-hidden', 'true');
      fragment.appendChild(bottomSpacer);
      picker.appendChild(fragment);
      picker.addEventListener('scroll', () => schedulePickerSelection(unit));
      picker.addEventListener('click', (event) => {
        const option = event.target.closest('.picker-option');
        if (!option) return;
        setPickerValue(unit, Number(option.dataset.value), true);
      });
      picker.addEventListener('keydown', (event) => handlePickerKeydown(event, unit));
    });
  }

  function schedulePickerSelection(unit) {
    clearTimeout(pickerScrollTimers.get(unit));
    const timer = setTimeout(() => {
      const picker = getPicker(unit);
      if (!picker) return;
      const value = Math.round(picker.scrollTop / PICKER_ROW_HEIGHT);
      setPickerValue(unit, value, true);
    }, 80);
    pickerScrollTimers.set(unit, timer);
  }

  function getPicker(unit) {
    return els[`${unit}Picker`];
  }

  function setPickerValue(unit, value, scrollIntoView = false) {
    const clamped = Math.min(pickerMaximums[unit], Math.max(0, Number.parseInt(value, 10) || 0));
    pickerValues[unit] = clamped;
    const picker = getPicker(unit);
    if (!picker) return;
    picker.setAttribute('aria-valuenow', String(clamped));
    picker.setAttribute('aria-valuetext', `${clamped}${unit === 'hours' ? '時間' : unit === 'minutes' ? '分' : '秒'}`);
    picker.querySelectorAll('.picker-option').forEach((option) => {
      const selected = Number(option.dataset.value) === clamped;
      option.classList.toggle('is-selected', selected);
      option.setAttribute('aria-selected', String(selected));
    });
    if (scrollIntoView && Math.abs(picker.scrollTop - clamped * PICKER_ROW_HEIGHT) > 1) {
      picker.scrollTo({ top: clamped * PICKER_ROW_HEIGHT, behavior: 'smooth' });
    }
  }

  function handlePickerKeydown(event, unit) {
    if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const current = pickerValues[unit];
    const next = event.key === 'ArrowUp'
      ? current - 1
      : event.key === 'ArrowDown'
        ? current + 1
        : event.key === 'Home'
          ? 0
          : pickerMaximums[unit];
    setPickerValue(unit, next, true);
  }

  function loadState() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY));
      if (!saved || saved.version !== 1) return defaultState();
      const fresh = defaultState();
      return {
        ...fresh,
        ...saved,
        activeMode: saved.activeMode === 'down' ? 'down' : 'up',
        visualOnly: Boolean(saved.visualOnly),
        countUp: { ...fresh.countUp, ...(saved.countUp || {}) },
        countdown: { ...fresh.countdown, ...(saved.countdown || {}) },
      };
    } catch (error) {
      return defaultState();
    }
  }

  function saveState() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch (error) {
      showMessage('端末に保存できませんでした');
    }
  }

  function now() {
    return Date.now();
  }

  function getCountUpElapsed(at = now()) {
    const timer = state.countUp;
    if (!timer.running || !Number.isFinite(timer.startedAt)) return Math.max(0, timer.elapsedMs);
    return Math.max(0, timer.elapsedMs + at - timer.startedAt);
  }

  function getCountdownRemaining(at = now()) {
    const timer = state.countdown;
    if (!timer.running || !Number.isFinite(timer.startedAt)) return Math.max(0, timer.remainingMs);
    return Math.max(0, timer.remainingMs - (at - timer.startedAt));
  }

  function formatTime(milliseconds) {
    const totalSeconds = Math.max(0, Math.floor(milliseconds / 1000));
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    return [hours, minutes, seconds].map((value) => String(value).padStart(2, '0')).join(':');
  }

  function formatAriaTime(milliseconds) {
    const totalSeconds = Math.max(0, Math.floor(milliseconds / 1000));
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    return `${hours}時間${minutes}分${seconds}秒`;
  }

  function setBodyMode(mode, remaining) {
    document.body.classList.remove('mode-up', 'mode-down', 'mode-warning', 'mode-finished');
    if (mode === 'down' && remaining <= 0 && state.countdown.finished) {
      document.body.classList.add('mode-finished');
    } else if (mode === 'down' && remaining <= FIVE_MINUTES && remaining > 0) {
      document.body.classList.add('mode-warning');
    } else {
      document.body.classList.add(mode === 'down' ? 'mode-down' : 'mode-up');
    }
  }

  function render() {
    const mode = state.activeMode;
    const current = mode === 'up' ? getCountUpElapsed() : getCountdownRemaining();
    const timer = mode === 'up' ? state.countUp : state.countdown;

    els.timerDisplay.textContent = formatTime(current);
    els.timerDisplay.setAttribute('aria-label', formatAriaTime(current));
    els.timerLabel.textContent = mode === 'up' ? '運動・手伝いの時間' : '残りのゲーム時間';

    if (mode === 'up') {
      els.timerStatus.textContent = timer.running ? '計測中' : (current > 0 ? '一時停止' : '待機中');
      els.startPauseButton.textContent = timer.running ? '一時停止' : (current > 0 ? '再開' : 'スタート');
      els.handoffButton.disabled = current <= 0;
    } else {
      els.timerStatus.textContent = state.countdown.finished ? '終了' : (timer.running ? 'ゲーム中' : (current > 0 ? '一時停止' : '待機中'));
      els.startPauseButton.textContent = timer.running ? '一時停止' : (current > 0 ? '再開' : 'スタート');
      els.handoffButton.disabled = getCountUpElapsed() <= 0;
    }

    els.countdownSettings.hidden = mode !== 'down' || state.visualOnly;
    els.app.classList.toggle('is-visual-only', state.visualOnly);
    els.visualModeButton.setAttribute('aria-label', state.visualOnly ? '操作画面に戻る' : '時間だけを表示');
    els.visualModeButton.title = state.visualOnly ? '操作画面に戻る' : '時間だけを表示';
    els.visualModeButton.textContent = state.visualOnly ? '×' : '⛶';

    els.modeButtons.forEach((button) => {
      button.classList.toggle('is-active', button.dataset.mode === mode);
      button.setAttribute('aria-selected', String(button.dataset.mode === mode));
    });

    setBodyMode(mode, current);
    els.finishedOverlay.hidden = !(mode === 'down' && state.countdown.finished && !state.visualOnly && !state.countdown.finishedAcknowledged);
  }

  function showMessage(message) {
    clearTimeout(messageTimer);
    els.message.textContent = message;
    if (message) {
      messageTimer = setTimeout(() => {
        els.message.textContent = '';
      }, 3500);
    }
  }

  function ensureAudio() {
    if (audioContext) {
      if (audioContext.state === 'suspended') audioContext.resume().catch(() => {});
      return audioContext;
    }
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return null;
    try {
      audioContext = new AudioContextClass();
      return audioContext;
    } catch (error) {
      return null;
    }
  }

  function playTone(frequency, duration = 0.22, volume = 0.08, delay = 0) {
    const context = ensureAudio();
    if (!context) return;
    const startAt = context.currentTime + delay;
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    oscillator.type = 'sine';
    oscillator.frequency.setValueAtTime(frequency, startAt);
    gain.gain.setValueAtTime(0.0001, startAt);
    gain.gain.exponentialRampToValueAtTime(volume, startAt + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, startAt + duration);
    oscillator.connect(gain).connect(context.destination);
    oscillator.start(startAt);
    oscillator.stop(startAt + duration + 0.02);
  }

  function playCue(kind) {
    if (kind === 'five') {
      playTone(660, 0.18, 0.08);
      playTone(660, 0.18, 0.08, 0.24);
      showMessage('あと5分です');
    } else if (kind === 'one') {
      playTone(880, 0.18, 0.08);
      playTone(880, 0.18, 0.08, 0.24);
      playTone(880, 0.18, 0.08, 0.48);
      showMessage('あと1分です');
    } else {
      playTone(440, 0.28, 0.11);
      playTone(660, 0.28, 0.11, 0.34);
      playTone(440, 0.38, 0.11, 0.68);
      showMessage('ゲーム時間が終わりました');
    }
  }

  function processCountdown(at = now()) {
    const timer = state.countdown;
    if (!timer.running) return;

    const remaining = getCountdownRemaining(at);
    let changed = false;

    if (timer.plannedMs > FIVE_MINUTES && remaining <= FIVE_MINUTES && !timer.cueFivePlayed) {
      timer.cueFivePlayed = true;
      changed = true;
      playCue('five');
    }
    if (timer.plannedMs > ONE_MINUTE && remaining <= ONE_MINUTE && !timer.cueOnePlayed) {
      timer.cueOnePlayed = true;
      changed = true;
      playCue('one');
    }
    if (remaining <= 0) {
      timer.remainingMs = 0;
      timer.running = false;
      timer.startedAt = null;
      timer.finished = true;
      timer.finishedAcknowledged = false;
      if (!timer.alarmPlayed) {
        timer.alarmPlayed = true;
        playCue('end');
      }
      changed = true;
    }

    if (changed) saveState();
  }

  function pauseCountUp(at = now()) {
    if (!state.countUp.running) return;
    state.countUp.elapsedMs = getCountUpElapsed(at);
    state.countUp.running = false;
    state.countUp.startedAt = null;
    saveState();
  }

  function pauseCountdown(at = now()) {
    if (!state.countdown.running) return;
    state.countdown.remainingMs = getCountdownRemaining(at);
    state.countdown.running = false;
    state.countdown.startedAt = null;
    saveState();
  }

  function pauseOtherTimer(mode, at = now()) {
    if (mode === 'up') pauseCountdown(at);
    else pauseCountUp(at);
  }

  function setActiveMode(mode) {
    if (mode === state.activeMode) return;
    const at = now();
    pauseOtherTimer(mode, at);
    state.activeMode = mode;
    saveState();
    render();
    requestWakeLockIfNeeded();
  }

  function toggleStartPause() {
    ensureAudio();
    const at = now();
    if (state.activeMode === 'up') {
      if (state.countUp.running) {
        pauseCountUp(at);
      } else {
        pauseOtherTimer('up', at);
        state.countUp.running = true;
        state.countUp.startedAt = at;
        saveState();
        requestWakeLockIfNeeded();
      }
    } else {
      processCountdown(at);
      if (state.countdown.finished) return;
      if (state.countdown.running) {
        pauseCountdown(at);
      } else if (getCountdownRemaining(at) > 0) {
        pauseOtherTimer('down', at);
        state.countdown.running = true;
        state.countdown.startedAt = at;
        saveState();
        requestWakeLockIfNeeded();
      } else {
        showMessage('時間を設定してください');
      }
    }
    render();
  }

  function resetActiveTimer() {
    const label = state.activeMode === 'up' ? '運動・手伝いの計測時間' : 'ゲーム時間';
    if (!window.confirm(`${label}をリセットしますか？`)) return;
    if (state.activeMode === 'up') {
      state.countUp = defaultState().countUp;
    } else {
      state.countdown = defaultState().countdown;
    }
    saveState();
    releaseWakeLock();
    render();
    showMessage('リセットしました');
  }

  function transferCountUpToCountdown() {
    const elapsed = getCountUpElapsed();
    if (elapsed <= 0) {
      showMessage('引き継ぐ時間がありません');
      return;
    }
    const at = now();
    pauseCountUp(at);
    state.countdown = {
      ...defaultState().countdown,
      remainingMs: elapsed,
      plannedMs: elapsed,
    };
    state.activeMode = 'down';
    saveState();
    render();
    showMessage('運動・手伝いの時間を引き継ぎました');
  }

  function readManualMilliseconds() {
    const hours = clampInteger(pickerValues.hours, 0, MAX_MANUAL_HOURS);
    const minutes = clampInteger(pickerValues.minutes, 0, 59);
    const seconds = clampInteger(pickerValues.seconds, 0, 59);
    return ((hours * 60 * 60) + (minutes * 60) + seconds) * 1000;
  }

  function clampInteger(value, min, max) {
    const parsed = Number.parseInt(value, 10);
    if (!Number.isFinite(parsed)) return min;
    return Math.min(max, Math.max(min, parsed));
  }

  function setManualCountdown() {
    const milliseconds = readManualMilliseconds();
    pauseCountUp();
    state.countdown = {
      ...defaultState().countdown,
      remainingMs: milliseconds,
      plannedMs: milliseconds,
    };
    state.activeMode = 'down';
    saveState();
    render();
    showMessage(milliseconds > 0 ? 'ゲーム時間を設定しました' : '時間を設定してください');
  }

  async function requestWakeLockIfNeeded() {
    if (!('wakeLock' in navigator)) return;
    const running = state.countUp.running || state.countdown.running;
    if (!running || document.visibilityState !== 'visible' || wakeLock) return;
    try {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => {
        wakeLock = null;
      });
    } catch (error) {
      wakeLock = null;
    }
  }

  function releaseWakeLock() {
    if (!wakeLock) return;
    wakeLock.release().catch(() => {});
    wakeLock = null;
  }

  function toggleVisualMode() {
    state.visualOnly = !state.visualOnly;
    saveState();
    render();
  }

  function dismissFinished() {
    state.countdown.finishedAcknowledged = true;
    saveState();
    render();
  }

  els.startPauseButton.addEventListener('click', toggleStartPause);
  els.resetButton.addEventListener('click', resetActiveTimer);
  els.visualModeButton.addEventListener('click', toggleVisualMode);
  els.dismissFinishedButton.addEventListener('click', dismissFinished);
  els.handoffButton.addEventListener('click', transferCountUpToCountdown);
  els.setTimeButton.addEventListener('click', setManualCountdown);
  els.modeButtons.forEach((button) => {
    button.addEventListener('click', () => setActiveMode(button.dataset.mode));
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      processCountdown();
      render();
      requestWakeLockIfNeeded();
    } else {
      releaseWakeLock();
    }
  });

  window.addEventListener('pageshow', () => {
    processCountdown();
    render();
    requestWakeLockIfNeeded();
  });

  window.addEventListener('pagehide', () => {
    const at = now();
    if (state.countUp.running) {
      state.countUp.elapsedMs = getCountUpElapsed(at);
      state.countUp.startedAt = at;
    }
    if (state.countdown.running) {
      state.countdown.remainingMs = getCountdownRemaining(at);
      state.countdown.startedAt = at;
    }
    saveState();
    releaseWakeLock();
  });

  window.setInterval(() => {
    processCountdown();
    render();
  }, 250);

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(() => {
        showMessage('オフライン準備に失敗しました');
      });
    });
  }

  buildTimePickers();
  Object.keys(pickerValues).forEach((unit) => setPickerValue(unit, 0));
  render();
  requestWakeLockIfNeeded();
})();
