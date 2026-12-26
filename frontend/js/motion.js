// Motion primitives: number tickers, value pops, card flashes and the
// reduced-motion gate. Transform/opacity-friendly; every animation degrades
// to an instant set when prefers-reduced-motion is active.

export function prefersReducedMotion(){
  return matchMedia('(prefers-reduced-motion: reduce)').matches;
}

const current = new WeakMap(); // element -> last rendered number

function easeOutQuart(t){
  return 1 - Math.pow(1 - t, 4);
}

// Gentle rise cue on a freshly-tweened number: re-trigger the .tick
// keyframe so live values glide instead of swapping harshly.
function popNumber(el){
  if(prefersReducedMotion()) return;
  if(!el || !el.classList) return;
  if(el._tickTimer) clearTimeout(el._tickTimer);
  el.classList.remove('tick');
  void el.offsetWidth; // restart the keyframe
  el.classList.add('tick');
  el._tickTimer = setTimeout(() => el.classList.remove('tick'), 480);
}

// Soft accent wash across the owning card so a fresh reading reads as alive
// without flashing the number itself. Throttled per card so rapid successive
// tweens (grid V + A on one tile) coalesce into a single sweep.
function flashCard(el){
  if(prefersReducedMotion()) return;
  const card = el?.closest?.('.stat-card, .gen-card');
  if(!card) return;
  const now = performance.now();
  if(card._flashAt && now - card._flashAt < 1500) return;
  card._flashAt = now;
  card.classList.remove('live-tick');
  void card.offsetWidth;
  card.classList.add('live-tick');
  clearTimeout(card._flashTimer);
  card._flashTimer = setTimeout(() => card.classList.remove('live-tick'), 750);
}

/**
 * Animate a .num element's textContent from its previous numeric value to
 * `to`, formatted with `digits` decimals. Snaps when the element has no
 * readable previous value (first paint / placeholder) or when reduced
 * motion is requested -- placeholders must never read as fake zeros.
 */
function tweenNumber(el, to, digits = 0){
  const target = Number(to);
  if(!Number.isFinite(target)){
    el.textContent = '–';
    current.delete(el);
    return;
  }
  const from = current.get(el);
  current.set(el, target);

  if(from === undefined || !Number.isFinite(from) || prefersReducedMotion()){
    el.textContent = target.toFixed(digits);
    return;
  }
  if(from === target){
    el.textContent = target.toFixed(digits);
    return;
  }

  // Restart any in-flight animation for this element.
  if(el._tween){ cancelAnimationFrame(el._tween.raf); }

  // Buttery count: slightly longer than before with a quart ease-out so
  // large jumps decelerate silkily instead of stopping abruptly.
  const delta = Math.abs(target - from);
  const dur = Math.min(850, Math.max(450, 450 + delta * 2));
  const t0 = performance.now();
  const state = { raf: 0 };
  el._tween = state;

  popNumber(el);
  flashCard(el);

  const step = now => {
    const p = Math.min(1, (now - t0) / dur);
    const v = from + (target - from) * easeOutQuart(p);
    if(p < 1){
      el.textContent = v.toFixed(digits);
      state.raf = requestAnimationFrame(step);
    }else{
      el.textContent = target.toFixed(digits);
      el._tween = null;
    }
  };
  state.raf = requestAnimationFrame(step);
}

// ---------- Scroll reveals ----------
// Progressive enhancement only: elements stay fully visible without JS.
// Once enabled, rows below the fold rise in as they scroll into view with a
// per-sibling stagger. Panels/cards keep their CSS view-enter choreography;
// this layer covers the quiet rows inside them.
let revealsInit = false;

function initReveals(){
  if(revealsInit) return;
  revealsInit = true;
  document.body.classList.add('js-anim');
  if(prefersReducedMotion()) return;

  const ROW_SEL = '.insight, .panel-status .meta-row, .pc-row, .err-row, .gen-alt';
  const rows = [...document.querySelectorAll(ROW_SEL)];
  if(!('IntersectionObserver' in window) || !rows.length){
    return;
  }

  // Stagger siblings inside the same parent so a panel's rows cascade.
  const groups = new Map();
  for(const row of rows){
    const key = row.parentElement;
    if(!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  for(const list of groups.values()){
    list.forEach((row, i) => {
      row.classList.add('reveal');
      row.style.setProperty('--reveal-delay', `${Math.min(i * 0.06, 0.3)}s`);
    });
  }

  const io = new IntersectionObserver(entries => {
    for(const e of entries){
      if(e.isIntersecting){
        e.target.classList.add('in');
        io.unobserve(e.target);
      }
    }
  }, { threshold: 0.12, rootMargin: '0px 0px -6% 0px' });

  document.querySelectorAll('.reveal').forEach(el => io.observe(el));
  // Views toggle display:none; re-check rows when the visible view changes.
  window.addEventListener('viewchange', () => {
    requestAnimationFrame(() =>
      document.querySelectorAll('.view.active .reveal:not(.in)').forEach(el => io.observe(el)));
  });
}

// Soft text swap for values that carry units/suffixes (insight rows, meta
// rows, yield cards): sets the text, then glides it up once via the
// compositor. Skips the glide on first paint (empty placeholder) and under
// reduced motion so honest empty states never animate in as content.
function pop(el){
  if(prefersReducedMotion()) return;
  if(!el || !el.animate) return;
  try{
    el.animate(
      [{ opacity: 0.35, transform: 'translateY(4px)' }, { opacity: 1, transform: 'none' }],
      { duration: 380, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
    );
  }catch(e){}
}

function swapText(el, text){
  if(!el) return;
  const next = text ?? '–';
  const cur = el.textContent ?? '';
  if(cur === next) return;
  const firstPaint = cur.trim() === '–' || cur.trim() === '';
  el.textContent = next;
  if(!firstPaint) pop(el);
}

// ---------- Liquid cursor glow ----------
// Desktop/fine-pointer only. One fixed overlay trails the pointer with a
// springy lerp and stretches along its velocity vector. It never participates
// in hit testing, and reduced-motion/touch devices do not create it at all.
let cursorGlowInit = false;
function initLiquidCursorGlow(){
  if(cursorGlowInit || prefersReducedMotion()) return;
  const finePointer = matchMedia('(hover: hover) and (pointer: fine)');
  if(!finePointer.matches) return;
  cursorGlowInit = true;

  const glow = document.createElement('div');
  glow.className = 'liquid-cursor-glow';
  glow.setAttribute('aria-hidden', 'true');
  const glowHost = document.querySelector?.('.app-shell') || document.body;
  glowHost.appendChild(glow);

  const surfaceSelector = [
    '.panel', '.solar-command', '.output-command', '.system-command',
    '.gen-card', '.stat-card', '.system-ledger', '.stats-toggle',
    '.weather-card', '.tabbar', '.app-sidebar',
  ].join(',');
  const controlSelector = 'button, a, input, select, .weather-chip, .export-link';

  let x = null;
  let y = null;
  let targetX = 0;
  let targetY = 0;
  let lastX = 0;
  let lastY = 0;
  let angle = 0;
  let targetAngle = 0;
  let stretchX = 1;
  let stretchY = 1;
  let targetStretchX = 1;
  let targetStretchY = 1;
  let hoverTarget = null;
  let frame = 0;

  const schedule = () => {
    if(!frame) frame = requestAnimationFrame(render);
  };

  const render = () => {
    frame = 0;
    if(x === null || y === null) return;

    const dx = targetX - x;
    const dy = targetY - y;
    x += dx * 0.16;
    y += dy * 0.16;

    const angleDelta = ((targetAngle - angle + 540) % 360) - 180;
    angle += angleDelta * 0.16;
    stretchX += (targetStretchX - stretchX) * 0.18;
    stretchY += (targetStretchY - stretchY) * 0.18;
    targetStretchX += (1 - targetStretchX) * 0.1;
    targetStretchY += (1 - targetStretchY) * 0.1;

    glow.style.transform = [
      `translate3d(${x.toFixed(2)}px, ${y.toFixed(2)}px, 0)`,
      'translate3d(-50%, -50%, 0)',
      `rotate(${angle.toFixed(2)}deg)`,
      `scale3d(${stretchX.toFixed(4)}, ${stretchY.toFixed(4)}, 1)`,
    ].join(' ');

    const unsettled = Math.abs(dx) > 0.12 || Math.abs(dy) > 0.12
      || Math.abs(angleDelta) > 0.12
      || Math.abs(stretchX - 1) > 0.002
      || Math.abs(stretchY - 1) > 0.002
      || Math.abs(targetStretchX - 1) > 0.002
      || Math.abs(targetStretchY - 1) > 0.002;
    if(unsettled) schedule();
  };

  const hide = () => {
    glow.classList.remove('is-visible', 'is-over-surface', 'is-over-control');
    hoverTarget = null;
    targetStretchX = 1;
    targetStretchY = 1;
    schedule();
  };

  window.addEventListener('pointermove', e => {
    if(e.pointerType === 'touch') return;
    targetX = e.clientX;
    targetY = e.clientY;

    if(x === null){
      x = targetX;
      y = targetY;
      lastX = targetX;
      lastY = targetY;
    }

    const vx = targetX - lastX;
    const vy = targetY - lastY;
    const speed = Math.min(64, Math.hypot(vx, vy));
    if(speed > 0.5) targetAngle = Math.atan2(vy, vx) * 180 / Math.PI;
    targetStretchX = 1 + Math.min(0.2, speed * 0.0032);
    targetStretchY = 1 - Math.min(0.09, speed * 0.0015);
    lastX = targetX;
    lastY = targetY;

    const target = e.target;
    glow.classList.add('is-visible');
    if(target !== hoverTarget){
      hoverTarget = target;
      glow.classList.toggle('is-over-surface', Boolean(target?.closest?.(surfaceSelector)));
      glow.classList.toggle('is-over-control', Boolean(target?.closest?.(controlSelector)));
    }
    schedule();
  }, { passive: true });

  window.addEventListener('mouseout', e => {
    if(!e.relatedTarget) hide();
  }, { passive: true });
  window.addEventListener('blur', hide);
  document.addEventListener('visibilitychange', () => {
    if(document.hidden) hide();
  });
}

// ---------- Pointer press waves ----------
// A single delegated listener gives every primary control the same fluid
// response without adding listeners to each button. The wave uses only
// transform + opacity and removes itself after finishing.
let pressEffectsInit = false;
function initPressEffects(){
  if(pressEffectsInit || prefersReducedMotion()) return;
  pressEffectsInit = true;
  const selector = [
    'button',
    '.stats-toggle',
    '.export-link',
  ].join(',');

  document.addEventListener('pointerdown', e => {
    if(e.button !== undefined && e.button !== 0) return;
    const target = e.target.closest?.(selector);
    if(!target || target.disabled || target.classList.contains('unavailable')) return;
    const rect = target.getBoundingClientRect();
    const size = Math.max(rect.width, rect.height) * 1.8;
    const wave = document.createElement('span');
    wave.className = 'motion-ripple';
    wave.style.setProperty('--ripple-x', `${e.clientX - rect.left}px`);
    wave.style.setProperty('--ripple-y', `${e.clientY - rect.top}px`);
    wave.style.setProperty('--ripple-size', `${size}px`);
    target.classList.add('motion-press');
    target.appendChild(wave);
    wave.addEventListener('animationend', () => wave.remove(), { once: true });
  }, { passive: true });
}

export { tweenNumber, initReveals, initPressEffects, initLiquidCursorGlow, pop, swapText };
