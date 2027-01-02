// Live inverter output gauge.
//
// The instrument uses a 270-degree "solar flux" orbit instead of a standard
// speedometer: a luminous value arc grows with output, a vector and energy
// node mark the current reading, and quiet field rings keep the center alive.
// The DOM readout carries the exact watts, rate, load percentage, and state.
// SVG remains decorative; the panel itself is an accessible ARIA meter.

import { INVERTER_RATED_W } from './config.js';
import { tweenNumber, rollText } from './motion.js';
import { svgEl, polar, arcPath } from './svg.js';

const el = id => document.getElementById(id);

const VIEW_SIZE = 240;
const CX = 120;
const CY = 120;
const R = 94;
const TRACK_W = 10;
const START_RAD = Math.PI * 1.25;       // lower-left
const END_RAD = -Math.PI * 0.25;        // lower-right, via the long upper arc
const SWEEP_RAD = START_RAD - END_RAD;  // 270 degrees
const START_DEG = -135;
const END_DEG = 135;
const MOOD_ORDER = 'resting → waking → trickling → cruising → humming → peaking';
const DEMO_VALUES = [180, 720, 1450, 2350, 3250, 3820, 2800, 1750, 860, 320];

let built = false;
let needleEl = null;
let fillEl = null;
let panelEl = null;
let moodPanelEl = null;
let moodWordEl = null;
let moodSubEl = null;
let signalModeEl = null;
let lastWatts = null;
let lastNight = false;
let debugWatts = null;
let sunriseHint = '';
let demoTimer = null;
let demoIndex = 0;

// ---------- scale math ----------

export function gaugeMax(ratedW = INVERTER_RATED_W){
  const kw = Math.max(1, Math.ceil(ratedW / 1000));
  return kw * 1000;
}

// The orbit uses a rounded ceiling, but the load readout is measured against
// the inverter's actual configured rating. Keep up to two useful decimals so
// 5600 W reads 5.6 kW, while 6000 W reads 6 kW.
export function ratedKwLabel(ratedW = INVERTER_RATED_W){
  const rated = Number(ratedW);
  if(!Number.isFinite(rated) || rated <= 0) return '0';
  return String(Number((rated / 1000).toFixed(2)));
}

export function inverterLoadPercent(watts, ratedW = INVERTER_RATED_W){
  const value = Number(watts);
  const rated = Number(ratedW);
  if(!Number.isFinite(value) || !Number.isFinite(rated) || rated <= 0) return 0;
  return Math.max(0, Math.round((value / rated) * 100));
}

export function gaugeAngle(watts, max){
  const v = Math.max(0, Math.min(Number(watts) || 0, max));
  return START_DEG + (END_DEG - START_DEG) * (v / max);
}

function gaugeRatio(watts, max){
  return Math.max(0, Math.min(Number(watts) || 0, max)) / max;
}

function moodFor(watts, max){
  if(watts === null || watts <= 0) return { level: 0, word: 'Resting' };
  const ratio = watts / max;
  if(ratio < 0.07) return { level: 1, word: 'Waking' };
  if(ratio < 0.30) return { level: 2, word: 'Trickling' };
  if(ratio < 0.65) return { level: 3, word: 'Cruising' };
  if(ratio < 0.85) return { level: 4, word: 'Humming' };
  return { level: 5, word: 'Peaking' };
}

// ---------- SVG construction ----------

function buildDial(max){
  const svg = svgEl('svg', {
    viewBox: `0 0 ${VIEW_SIZE} ${VIEW_SIZE}`,
    class: 'gauge-svg',
    'aria-hidden': 'true',
  });

  const gradient = svgEl('linearGradient', {
    id: 'gaugeEnergyGradient',
    x1: '28', y1: '196', x2: '212', y2: '44',
    gradientUnits: 'userSpaceOnUse',
  }, [
    svgEl('stop', { offset: '0%', class: 'gauge-gradient-start' }),
    svgEl('stop', { offset: '58%', class: 'gauge-gradient-mid' }),
    svgEl('stop', { offset: '100%', class: 'gauge-gradient-end' }),
  ]);
  svg.appendChild(svgEl('defs', {}, [gradient]));

  const field = svgEl('g', { class: 'gauge-field' }, [
    svgEl('circle', { cx: CX, cy: CY, r: 72, class: 'gauge-grid-ring gauge-grid-ring-outer' }),
    svgEl('circle', { cx: CX, cy: CY, r: 50, class: 'gauge-grid-ring gauge-grid-ring-inner' }),
    svgEl('line', { x1: CX, y1: 42, x2: CX, y2: 50, class: 'gauge-grid-tick' }),
    svgEl('line', { x1: 42, y1: CY, x2: 50, y2: CY, class: 'gauge-grid-tick' }),
    svgEl('line', { x1: 190, y1: CY, x2: 198, y2: CY, class: 'gauge-grid-tick' }),
  ]);
  svg.appendChild(field);

  const orbit = svgEl('g', { class: 'gauge-field-orbit' }, [
    svgEl('circle', { cx: CX, cy: 48, r: 2.1, class: 'gauge-field-node' }),
  ]);
  svg.appendChild(orbit);

  const d = arcPath(CX, CY, R, START_RAD, END_RAD);
  svg.appendChild(svgEl('path', { d, class: 'gauge-aura' }));
  svg.appendChild(svgEl('path', { d, class: 'gauge-track' }));

  // Quarter-kilowatt marks give the orbit instrument detail without adding
  // textual clutter. Whole-kilowatt ticks carry more visual weight.
  const steps = max / 250;
  const ticks = svgEl('g', { class: 'gauge-ticks' });
  for(let k = 0; k <= steps; k++){
    const ratio = k / steps;
    const a = START_RAD - SWEEP_RAD * ratio;
    const major = k % 4 === 0;
    const [x1, y1] = polar(CX, CY, R - TRACK_W / 2 - 3, a);
    const [x2, y2] = polar(CX, CY, R - (major ? 20 : 14), a);
    ticks.appendChild(svgEl('line', {
      x1: x1.toFixed(2), y1: y1.toFixed(2),
      x2: x2.toFixed(2), y2: y2.toFixed(2),
      class: major ? 'gauge-tick-major' : 'gauge-tick-minor',
    }));
  }
  svg.appendChild(ticks);

  fillEl = svgEl('path', {
    d,
    class: 'gauge-fill',
    pathLength: 100,
    'stroke-dasharray': '100',
    'stroke-dashoffset': '100',
  });
  svg.appendChild(fillEl);

  const labels = svgEl('g', { class: 'gauge-scale-labels' });
  for(const ratio of [0, 0.5, 1]){
    const a = START_RAD - SWEEP_RAD * ratio;
    const [x, y] = polar(CX, CY, R - 29, a);
    const value = max * ratio;
    const label = svgEl('text', {
      x: x.toFixed(2),
      y: y.toFixed(2),
      dy: '0.34em',
      class: 'gauge-scale-label',
      'text-anchor': 'middle',
    });
    label.textContent = value === 0 ? '0' : `${value / 1000}k`;
    labels.appendChild(label);
  }
  svg.appendChild(labels);

  svg.appendChild(svgEl('circle', { cx: CX, cy: CY, r: 32, class: 'gauge-core-ring' }));

  // The vector is deliberately lighter than a mechanical needle. Its energy
  // node sits on the same leading edge as the filled arc.
  needleEl = svgEl('g', { class: 'gauge-needle' }, [
    svgEl('line', {
      x1: CX, y1: CY - 42, x2: CX, y2: CY - R + 8,
      class: 'gauge-vector',
    }),
    svgEl('circle', { cx: CX, cy: CY - R, r: 9, class: 'gauge-node-halo' }),
    svgEl('circle', { cx: CX, cy: CY - R, r: 3.6, class: 'gauge-node' }),
  ]);
  svg.appendChild(needleEl);

  svg.appendChild(svgEl('line', {
    x1: 102, y1: 219, x2: 138, y2: 219,
    class: 'gauge-base',
  }));

  return svg;
}

// ---------- indicator + readout ----------

function setIndicator(watts, max){
  const ratio = gaugeRatio(watts, max);
  const deg = gaugeAngle(watts, max);
  if(needleEl) needleEl.style.transform = `rotate(${deg.toFixed(2)}deg)`;
  if(fillEl) fillEl.style.strokeDashoffset = (100 - ratio * 100).toFixed(2);
  if(panelEl?.style?.setProperty){
    panelEl.style.setProperty('--gauge-ratio', ratio.toFixed(4));
    panelEl.style.setProperty('--gauge-bloom-scale', (0.84 + ratio * 0.22).toFixed(4));
  }
}

function fmtRate(watts){
  if(watts === null || watts <= 0) return '';
  return `≈ ${(watts / 1000).toFixed(1)} kWh/h`;
}

function setSignalMode(text){
  if(signalModeEl) signalModeEl.textContent = text;
}

function renderReadout(watts){
  const numEl = el('gaugeValue');
  if(numEl) tweenNumber(numEl, watts === null ? undefined : watts, 0);

  if(panelEl){
    const empty = watts === null;
    panelEl.classList.toggle('is-empty', empty);
    if(empty){
      panelEl.removeAttribute?.('aria-valuenow');
      panelEl.setAttribute?.('aria-valuetext', lastNight ? 'Inverter sleeping' : 'No live reading');
    }else{
      panelEl.setAttribute?.('aria-valuenow', String(Math.max(0, Math.round(watts))));
      panelEl.setAttribute?.('aria-valuetext', `${Math.max(0, Math.round(watts))} watts`);
    }
  }

  const rateEl = el('gaugeRate');
  if(rateEl){
    if(lastNight && debugWatts === null && demoTimer === null){
      rollText(rateEl, sunriseHint ? `until ${sunriseHint}` : 'until sunrise');
      rateEl.classList.toggle('active', false);
    }else{
      const text = watts !== null ? fmtRate(watts) : '';
      rollText(rateEl, text || '\u00a0');
      rateEl.classList.toggle('active', Boolean(text));
    }
  }
}

function applyMoodState(target, level, word){
  if(!target) return;
  target.setAttribute?.('data-level', String(level));
  target.setAttribute?.('data-mood', word.toLowerCase());
}

function renderMood(watts){
  const max = gaugeMax();
  let level;
  let word;
  let sub = '';

  if(lastNight && debugWatts === null && demoTimer === null){
    level = 0;
    word = 'Sleeping';
    sub = sunriseHint ? `asleep · resumes ${sunriseHint}` : 'inverter asleep';
  }else{
    ({ level, word } = moodFor(watts, max));
    if(watts !== null && watts > 0){
      const pct = inverterLoadPercent(watts);
      sub = `${pct}% of ${ratedKwLabel()} kW rated`;
    }
  }

  applyMoodState(panelEl, level, word);
  applyMoodState(moodPanelEl, level, word);

  if(moodWordEl && moodWordEl.textContent !== word){
    moodWordEl.textContent = word;
    const cl = moodWordEl.classList;
    if(cl && typeof moodWordEl.offsetWidth === 'number'){
      cl.remove('swap');
      void moodWordEl.offsetWidth;
      cl.add('swap');
    }
  }
  if(moodSubEl){
    rollText(moodSubEl, sub || '\u00a0');
    moodSubEl.classList.toggle('active', Boolean(sub));
  }
}

function applyWatts(n){
  setIndicator(n === null ? 0 : n, gaugeMax());
  renderReadout(n);
  renderMood(n);
}

function setPanelDim(dim){
  if(panelEl) panelEl.classList.toggle('dim', Boolean(dim));
  if(moodPanelEl) moodPanelEl.classList.toggle('dim', Boolean(dim));
}

// ---------- public API ----------

export function initGauge(){
  if(built) return;
  const dial = el('gaugeDial');
  if(!dial) return;

  panelEl = el('gaugePanel');
  moodPanelEl = el('gaugeMoodPanel');
  moodWordEl = el('gaugeMoodWord');
  moodSubEl = el('gaugeMoodSub');
  signalModeEl = el('gaugeSignalMode');
  built = true;

  const max = gaugeMax();
  dial.replaceChildren(buildDial(max));
  if(panelEl){
    panelEl.title = `Inverter output · solar flux scale 0–${max / 1000} kW`;
    panelEl.setAttribute?.('aria-valuemax', String(max));
  }
  if(moodPanelEl) moodPanelEl.title = `Output state · ${MOOD_ORDER}`;
  setSignalMode('Live AC');
  setIndicator(0, max);
  renderReadout(null);
  renderMood(null);
}

export function updateGauge(watts){
  if(!built || demoTimer !== null || debugWatts !== null) return;
  if(lastNight) watts = null;
  const n = (watts === null || watts === undefined || Number.isNaN(Number(watts)))
    ? null
    : Number(watts);
  lastWatts = n;
  applyWatts(n);
}

export function dimGauge(night){
  if(!built || demoTimer !== null) return;
  lastNight = Boolean(night);
  setPanelDim(lastNight);
  setSignalMode(lastNight ? 'Night idle' : 'Live AC');
  if(lastNight){
    lastWatts = null;
    applyWatts(debugWatts !== null ? debugWatts : null);
  }else if(debugWatts !== null){
    applyWatts(debugWatts);
  }else if(lastWatts !== null){
    applyWatts(lastWatts);
  }else{
    applyWatts(null);
  }
}

export function setSunriseHint(clockStr){
  const next = clockStr || '';
  if(next === sunriseHint) return;
  sunriseHint = next;
  if(lastNight && demoTimer === null) applyWatts(debugWatts !== null ? debugWatts : null);
}

export function setDebugWatts(watts){
  if(!built) return;
  if(watts === null || watts === undefined || !Number.isFinite(Number(watts))){
    debugWatts = null;
    lastWatts = null;
    applyWatts(null);
    return;
  }
  debugWatts = Number(watts);
  applyWatts(debugWatts);
}

// URL-driven presentation mode for reviewing the instrument when the real
// inverter is asleep. It changes only this browser tab; no API or stored data
// is touched. The sequence deliberately visits every output state.
export function startGaugeDemo(){
  if(!built || demoTimer !== null) return false;

  lastNight = false;
  debugWatts = DEMO_VALUES[0];
  demoIndex = 0;
  setPanelDim(false);
  panelEl?.classList.add('is-demo');
  panelEl?.setAttribute?.('aria-label', 'Demo inverter output');
  setSignalMode('Demo loop');

  const advance = () => {
    debugWatts = DEMO_VALUES[demoIndex % DEMO_VALUES.length];
    demoIndex += 1;
    applyWatts(debugWatts);
  };
  advance();
  demoTimer = setInterval(advance, 1500);
  return true;
}
