(() => {
  'use strict';

  // ---------- Notas ----------
  const LATIN = ['Do', 'Do♯', 'Re', 'Re♯', 'Mi', 'Fa', 'Fa♯', 'Sol', 'Sol♯', 'La', 'La♯', 'Si'];
  const LATIN_FLAT = [null, 'Re♭', null, 'Mi♭', null, null, 'Sol♭', null, 'La♭', null, 'Si♭', null];
  const AMER = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];
  const AMER_FLAT = [null, 'D♭', null, 'E♭', null, null, 'G♭', null, 'A♭', null, 'B♭', null];
  const IS_BLACK = [0, 1, 0, 1, 0, 0, 1, 0, 1, 0, 1, 0].map(Boolean);

  const MIN_OCT = 1, MAX_OCT = 7;
  const saved = (() => { try { return JSON.parse(localStorage.getItem('piano-ajustes') || '{}'); } catch (e) { return {}; } })();
  const state = {
    octave: Number.isInteger(saved.octave) ? Math.min(MAX_OCT, Math.max(MIN_OCT, saved.octave)) : 4,
    american: saved.american === true,
  };
  const save = () => { try { localStorage.setItem('piano-ajustes', JSON.stringify(state)); } catch (e) {} };

  // Octava y media: del Do hasta el Sol de la octava siguiente (20 teclas).
  // i = semitonos desde el Do de abajo.
  const LAST = 19;
  const KEYS = [];
  for (let i = 0; i <= LAST; i++) KEYS.push({ i, pc: i % 12, black: IS_BLACK[i % 12] });

  const midiOf = (i) => 12 * (state.octave + 1) + i; // Do4 = 60
  const freqOf = (midi) => 440 * Math.pow(2, (midi - 69) / 12);

  function nameOf(pc, withFlat) {
    const sharp = state.american ? AMER[pc] : LATIN[pc];
    const flat = state.american ? AMER_FLAT[pc] : LATIN_FLAT[pc];
    return withFlat && flat ? sharp + ' / ' + flat : sharp;
  }

  // ---------- Audio ----------
  let ctx = null, master = null, noiseBuf = null;

  function makeSilentWav() {
    // WAV de silencio para que iOS use la categoría de reproducción.
    const n = 4410, buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
    const w = (o, s) => { for (let k = 0; k < s.length; k++) v.setUint8(o + k, s.charCodeAt(k)); };
    w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, 44100, true); v.setUint32(28, 88200, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    w(36, 'data'); v.setUint32(40, n * 2, true);
    return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
  }
  let silentEl = null;

  function initAudio() {
    if (!ctx) {
      try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch (e) {}
      const AC = window.AudioContext || window.webkitAudioContext;
      ctx = new AC({ latencyHint: 'interactive' });
      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -14; comp.knee.value = 10; comp.ratio.value = 6;
      comp.attack.value = 0.002; comp.release.value = 0.15;
      master = ctx.createGain();
      master.gain.value = 0.55;
      master.connect(comp); comp.connect(ctx.destination);

      noiseBuf = ctx.createBuffer(1, Math.floor(ctx.sampleRate * 0.05), ctx.sampleRate);
      const d = noiseBuf.getChannelData(0);
      for (let k = 0; k < d.length; k++) d[k] = (Math.random() * 2 - 1) * (1 - k / d.length);
    }
    if (!silentEl) {
      try {
        silentEl = new Audio(makeSilentWav());
        silentEl.loop = true;
        silentEl.setAttribute('playsinline', '');
      } catch (e) { silentEl = null; }
    }
    if (silentEl && silentEl.paused) { const p = silentEl.play(); if (p && p.catch) p.catch(() => {}); }
    if (ctx.state !== 'running') { const p = ctx.resume(); if (p && p.catch) p.catch(() => {}); }
  }

  const voices = new Map(); // midi -> voz

  function noteOn(midi) {
    if (!ctx) return;
    if (voices.has(midi)) noteOff(midi, 0.03);
    const f = freqOf(midi);
    const t = ctx.currentTime + 0.002;
    const out = ctx.createGain();
    out.gain.value = 1;
    const tone = ctx.createBiquadFilter();
    tone.type = 'lowpass';
    tone.frequency.setValueAtTime(Math.min(16000, f * 14), t);
    tone.frequency.exponentialRampToValueAtTime(Math.min(9000, f * 5), t + 1.2);
    tone.Q.value = 0.3;
    tone.connect(out); out.connect(master);

    // Las notas graves suenan más tiempo que las agudas, como en un piano.
    const tau1 = Math.max(0.6, Math.min(3.2, 1.6 * Math.sqrt(262 / f)));
    const B = 0.00035; // inarmonicidad de la cuerda
    const amps = [1, 0.55, 0.32, 0.22, 0.14, 0.10, 0.07, 0.05, 0.035, 0.025];
    const oscs = [];
    const level = 0.20 * Math.min(1.4, Math.pow(262 / f, 0.25));

    amps.forEach((a, idx) => {
      const n = idx + 1;
      const fn = f * n * Math.sqrt(1 + B * n * n);
      if (fn > 12000) return;
      const strings = n <= 2 ? [-1.1, 1.1] : [0]; // dos cuerdas un poco desafinadas en los primeros armónicos
      strings.forEach((cents) => {
        const o = ctx.createOscillator();
        o.type = 'sine';
        o.frequency.value = fn * Math.pow(2, cents / 1200);
        const g = ctx.createGain();
        const peak = level * a / strings.length;
        const tau = tau1 / (1 + 0.55 * (n - 1));
        g.gain.setValueAtTime(0, t);
        g.gain.linearRampToValueAtTime(peak, t + 0.004);
        g.gain.setTargetAtTime(peak * 0.35, t + 0.004, 0.08 + tau * 0.1); // golpe inicial
        g.gain.setTargetAtTime(0, t + 0.15, tau);
        o.connect(g); g.connect(tone);
        o.start(t);
        oscs.push(o);
      });
    });

    // Golpe del martillo.
    const nz = ctx.createBufferSource();
    nz.buffer = noiseBuf;
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass'; bp.frequency.value = Math.min(8000, f * 4); bp.Q.value = 1.2;
    const ng = ctx.createGain();
    ng.gain.value = 0.10;
    nz.connect(bp); bp.connect(ng); ng.connect(out);
    nz.start(t);
    oscs.push(nz);

    const maxLen = tau1 * 4 + 0.5;
    oscs.forEach((o) => { try { o.stop(t + maxLen); } catch (e) {} });
    voices.set(midi, { out, oscs });
  }

  function noteOff(midi, rel) {
    const v = voices.get(midi);
    if (!v || !ctx) return;
    voices.delete(midi);
    const t = ctx.currentTime;
    const r = rel || 0.12; // apagador
    v.out.gain.cancelScheduledValues(t);
    v.out.gain.setValueAtTime(v.out.gain.value, t);
    v.out.gain.setTargetAtTime(0, t, r);
    v.oscs.forEach((o) => { try { o.stop(t + r * 6); } catch (e) {} });
  }

  // ---------- Tamaño real de la pantalla ----------
  // En la app de inicio, iOS puede dar medidas distintas según a quién le preguntes.
  // Usamos la más pequeña para que el teclado nunca se salga de la pantalla.
  function fit() {
    const de = document.documentElement;
    const vv = window.visualViewport;
    let w = Math.min(window.innerWidth, de.clientWidth || window.innerWidth);
    let h = Math.min(window.innerHeight, de.clientHeight || window.innerHeight);
    if (vv) { w = Math.min(w, Math.floor(vv.width)); h = Math.min(h, Math.floor(vv.height)); }
    de.style.setProperty('--vw', w + 'px');
    de.style.setProperty('--vh', h + 'px');
  }
  fit();
  window.addEventListener('resize', fit);
  window.addEventListener('pageshow', fit);
  if (window.visualViewport) window.visualViewport.addEventListener('resize', fit);
  window.addEventListener('orientationchange', () => setTimeout(fit, 250));

  // ---------- Teclado ----------
  const kb = document.getElementById('keyboard');
  const els = [];

  function layout() {
    kb.innerHTML = '';
    els.length = 0;
    const whites = KEYS.filter((k) => !k.black);
    const ww = 100 / whites.length;
    let wIndex = 0;
    KEYS.forEach((k) => {
      const el = document.createElement('div');
      el.className = 'key ' + (k.black ? 'black' : 'white');
      el.dataset.i = k.i;
      if (k.black) {
        const bw = ww * 0.62;
        el.style.left = (wIndex * ww - bw / 2) + '%';
        el.style.width = bw + '%';
      } else {
        el.style.left = (wIndex * ww) + '%';
        el.style.width = ww + '%';
        wIndex++;
      }
      kb.appendChild(el);
      els[k.i] = el;
    });
    labels();
  }

  function labels() {
    KEYS.forEach((k) => {
      const el = els[k.i];
      const midi = midiOf(k.i);
      const oct = Math.floor(midi / 12) - 1;
      if (k.black) {
        const s = state.american ? AMER[k.pc] : LATIN[k.pc];
        const fl = state.american ? AMER_FLAT[k.pc] : LATIN_FLAT[k.pc];
        el.innerHTML = '<span class="n1">' + s + '</span><span class="n2">' + fl + '</span>';
      } else {
        el.innerHTML = '<span class="n1">' + nameOf(k.pc) + '</span><span class="oct">' + oct + '</span>';
      }
      el.classList.toggle('tonic', k.pc === 0);
    });
    document.getElementById('oct-label').textContent =
      'Octava ' + state.octave + (state.octave === 4 ? ' (central)' : '');
    document.getElementById('oct-down').disabled = state.octave <= MIN_OCT;
    document.getElementById('oct-up').disabled = state.octave >= MAX_OCT;
    document.getElementById('names').textContent = state.american ? 'C D E' : 'Do Re Mi';
  }

  // Toques: cada dedo se sigue por separado, y al deslizar cambia de tecla.
  const pointers = new Map(); // pointerId -> índice de tecla
  const held = new Map();     // índice de tecla -> cantidad de dedos encima

  function keyAt(x, y) {
    const el = document.elementFromPoint(x, y);
    const key = el && el.closest ? el.closest('.key') : null;
    return key && kb.contains(key) ? Number(key.dataset.i) : null;
  }

  function press(i) {
    const c = held.get(i) || 0;
    held.set(i, c + 1);
    if (c === 0) {
      els[i].classList.add('down');
      noteOn(midiOf(i));
      const midi = midiOf(i);
      const k = KEYS[i];
      document.getElementById('now').textContent = nameOf(k.pc, true) + ' ' + (Math.floor(midi / 12) - 1);
    }
  }

  function release(i) {
    const c = held.get(i) || 0;
    if (c <= 1) {
      held.delete(i);
      if (els[i]) els[i].classList.remove('down');
      noteOff(midiOf(i));
    } else held.set(i, c - 1);
  }

  kb.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    initAudio();
    if (kb.releasePointerCapture && kb.hasPointerCapture && kb.hasPointerCapture(e.pointerId)) {
      try { kb.releasePointerCapture(e.pointerId); } catch (err) {}
    }
    const i = keyAt(e.clientX, e.clientY);
    pointers.set(e.pointerId, i);
    if (i !== null) press(i);
  });

  window.addEventListener('pointermove', (e) => {
    if (!pointers.has(e.pointerId)) return;
    const prev = pointers.get(e.pointerId);
    const i = keyAt(e.clientX, e.clientY);
    if (i === prev) return;
    if (prev !== null) release(prev);
    pointers.set(e.pointerId, i);
    if (i !== null) press(i);
  }, { passive: true });

  function end(e) {
    if (!pointers.has(e.pointerId)) return;
    const prev = pointers.get(e.pointerId);
    pointers.delete(e.pointerId);
    if (prev !== null) release(prev);
    initAudio(); // el fin del toque sí cuenta como gesto en iOS
  }
  window.addEventListener('pointerup', end);
  window.addEventListener('pointercancel', end);

  // Evita menús y zoom en iOS.
  ['touchstart', 'touchmove', 'gesturestart', 'contextmenu', 'dblclick'].forEach((ev) =>
    kb.addEventListener(ev, (e) => e.preventDefault(), { passive: false }));
  document.addEventListener('gesturestart', (e) => e.preventDefault());

  function releaseAll() {
    pointers.clear();
    Array.from(held.keys()).forEach((i) => { held.set(i, 1); release(i); });
  }

  // ---------- Controles ----------
  function shiftOctave(d) {
    const n = Math.min(MAX_OCT, Math.max(MIN_OCT, state.octave + d));
    if (n === state.octave) return;
    releaseAll();
    state.octave = n;
    save();
    labels();
  }
  document.getElementById('oct-down').addEventListener('click', () => { initAudio(); shiftOctave(-1); });
  document.getElementById('oct-up').addEventListener('click', () => { initAudio(); shiftOctave(1); });
  document.getElementById('names').addEventListener('click', () => {
    initAudio();
    state.american = !state.american;
    save();
    labels();
    document.getElementById('now').textContent = '';
  });

  // ---------- Pantalla de inicio ----------
  const start = document.getElementById('start');
  function begin(e) {
    if (e) e.preventDefault();
    initAudio();
    start.classList.add('hidden');
  }
  start.addEventListener('click', begin);
  start.addEventListener('touchend', begin, { passive: false });
  start.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') begin(e); });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      releaseAll();
    } else if (ctx && ctx.state !== 'running') {
      start.classList.remove('hidden');
    }
  });

  layout();

  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    window.addEventListener('load', () => { navigator.serviceWorker.register('sw.js').catch(() => {}); });
    // Cuando llega una versión nueva, recarga una vez para usarla.
    const hadController = !!navigator.serviceWorker.controller;
    let reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (hadController && !reloaded) { reloaded = true; location.reload(); }
    });
  }
})();
