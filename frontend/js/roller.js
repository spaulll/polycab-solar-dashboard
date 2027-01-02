// Rolling digits, modelled on NumberFlow (barvian/number-flow and its React
// Native port). Every digit sits on its own 0-9 wheel and spins to the new
// value. All wheels of one number spin the same way, up when the value rises
// and down when it falls, so 19 -> 20 rolls like an odometer. Characters that
// appear fade in, characters that leave fade out where they stood, and the
// ones that stay slide (FLIP) to their new place.
//
// DOM: host > nf-sr (the real text, visually hidden) + nf-root (aria-hidden,
// the visible glyphs). Visible glyphs are CSS generated content
// (content: attr(data-c)), so host.textContent stays exactly the real string
// and existing callers that read it keep working. Custom tag names keep the
// injected nodes clear of the page's `span` selectors.
//
// Without a usable DOM (node test stubs), under prefers-reduced-motion, or for
// text with no digits, rollText falls back to a plain textContent write.

const SPIN_MS = 900;
const FADE_MS = 450;
const GAP_EM = 0.25;   // space between wheel rows; must be >= the nf-col overhang in CSS
const ENTER_EM = 0.35; // travel of a digit that appears or leaves
const MAX_LEN = 96;

const store = new WeakMap(); // host element -> roller state

let springEasing = null;
// Critically damped spring, x(t) = 1 - (1 + wt)e^(-wt), sampled into CSS
// linear(). w = 9 matches the curve NumberFlow ships as its default.
function spring(){
  if(springEasing) return springEasing;
  const w = 9, n = 40, end = 1 - (1 + w) * Math.exp(-w);
  const pts = [];
  for(let i = 0; i <= n; i++){
    const t = i / n;
    pts.push(+((1 - (1 + w * t) * Math.exp(-w * t)) / end).toFixed(4));
  }
  springEasing = `linear(${pts.join(', ')})`;
  try{
    document.createElement('div').animate({ opacity: [0, 1] }, { duration: 1, easing: springEasing }).cancel();
  }catch(e){
    springEasing = 'cubic-bezier(0.22, 1, 0.36, 1)';
  }
  return springEasing;
}

const mod10 = n => ((n % 10) + 10) % 10;

function domReady(el){
  return typeof document !== 'undefined'
    && typeof document.createElement === 'function'
    && typeof matchMedia === 'function'
    && typeof el.replaceChildren === 'function'
    && typeof el.getClientRects === 'function'
    && el.namespaceURI === 'http://www.w3.org/1999/xhtml';
}

function reducedMotion(){
  return matchMedia('(prefers-reduced-motion: reduce)').matches;
}

// Rolling only makes sense for short strings that carry digits.
function canRoll(text){
  return typeof text === 'string' && text.length <= MAX_LEN && /\d/.test(text);
}

function isLive(el){
  return !document.hidden && el.isConnected && el.getClientRects().length > 0;
}

// ---------- Parsing ----------
// Numbers are digit runs with inner separators (1,24,000 / 12.5 / 14:03:22);
// everything else is text, split into words and breakable spaces.
function tokenize(text){
  const toks = [];
  let last = 0;
  for(const m of text.matchAll(/\d(?:[\d.,:]*\d)?/g)){
    if(m.index > last) toks.push({ num: false, s: text.slice(last, m.index) });
    toks.push({ num: true, s: m[0] });
    last = m.index + m[0].length;
  }
  if(last < text.length) toks.push({ num: false, s: text.slice(last) });
  return toks;
}

function specsFor(tok){
  if(tok.num) return [...tok.s].map(ch => ({ kind: /\d/.test(ch) ? 'd' : 's', ch }));
  return tok.s.split(/( +)/).filter(Boolean)
    .map(part => ({ kind: part[0] === ' ' ? 'sp' : 't', ch: part }));
}

const TAGS = { d: 'nf-d', s: 'nf-s', t: 'nf-t', sp: 'nf-sp' };

function newItem(spec){
  const node = document.createElement(TAGS[spec.kind]);
  node.setAttribute('data-c', spec.ch);
  return { kind: spec.kind, ch: spec.ch, node, pos: spec.kind === 'd' ? Number(spec.ch) : 0, anims: [], spin: null };
}

// Words go in nowrap groups so a number never breaks between two digit
// boxes; lines can still wrap at the spaces, as plain text would.
function layout(root, items){
  const frag = document.createDocumentFragment();
  let group = null;
  for(const it of items){
    if(it.kind === 'sp'){
      frag.appendChild(it.node);
      group = null;
      continue;
    }
    if(!group){
      group = document.createElement('nf-g');
      frag.appendChild(group);
    }
    group.appendChild(it.node);
  }
  const ghosts = [...root.children].filter(n => n.classList.contains('nf-ghost'));
  root.replaceChildren(frag, ...ghosts);
}

function build(el, text){
  const sr = document.createElement('nf-sr');
  sr.textContent = text;
  const root = document.createElement('nf-root');
  root.setAttribute('aria-hidden', 'true');
  const tokens = tokenize(text).map(tok => ({ ...tok, items: specsFor(tok).map(newItem) }));
  layout(root, tokens.flatMap(t => t.items));
  el.replaceChildren(sr, root);
  const st = { text, sr, root, tokens };
  store.set(el, st);
  return st;
}

// ---------- Alignment ----------
// Pair tokens of the same kind from the front, then from the back.
function pairTokens(a, b){
  const map = new Array(b.length).fill(-1);
  let i = 0;
  while(i < a.length && i < b.length && a[i].num === b[i].num){ map[i] = i; i++; }
  let ea = a.length - 1, eb = b.length - 1;
  while(ea >= i && eb >= i && a[ea].num === b[eb].num){ map[eb] = ea; ea--; eb--; }
  return map;
}

const sameItem = (it, spec) => it.kind === spec.kind && it.ch === spec.ch;

// Text: keep the common head and tail, cross-fade the middle.
function alignText(oldItems, specs){
  let p = 0;
  while(p < oldItems.length && p < specs.length && sameItem(oldItems[p], specs[p])) p++;
  let s = 0;
  while(s < oldItems.length - p && s < specs.length - p
    && sameItem(oldItems[oldItems.length - 1 - s], specs[specs.length - 1 - s])) s++;
  const entries = specs.map((spec, j) => {
    if(j < p) return { spec, from: oldItems[j] };
    if(j >= specs.length - s) return { spec, from: oldItems[oldItems.length - (specs.length - j)] };
    return { spec, from: null };
  });
  return { entries, exits: oldItems.slice(p, oldItems.length - s) };
}

// Numbers: integer digits line up from the decimal point leftwards, fraction
// digits from the decimal point rightwards (NumberFlow's place-value keys).
function alignNum(oldTok, specs, newStr){
  const split = (arr, d) => d < 0 ? [arr, null, []] : [arr.slice(0, d), arr[d], arr.slice(d + 1)];
  const [oInt, oDot, oFrac] = split(oldTok.items, oldTok.s.indexOf('.'));
  const [nInt, nDot, nFrac] = split(specs, newStr.indexOf('.'));
  const exits = [];
  const pair = (o, n) => {
    if(o && n){
      if((o.kind === 'd' && n.kind === 'd') || sameItem(o, n)) return { spec: n, from: o };
      exits.push(o);
      return { spec: n, from: null };
    }
    if(o){ exits.push(o); return null; }
    return n ? { spec: n, from: null } : null;
  };
  const entries = [];
  for(let k = Math.max(oInt.length, nInt.length); k >= 1; k--){
    const r = pair(oInt[oInt.length - k], nInt[nInt.length - k]);
    if(r) entries.push(r);
  }
  const dot = pair(oDot, nDot);
  if(dot) entries.push(dot);
  for(let k = 0; k < Math.max(oFrac.length, nFrac.length); k++){
    const r = pair(oFrac[k], nFrac[k]);
    if(r) entries.push(r);
  }
  return { entries, exits };
}

function negBefore(toks, i){
  const prev = toks[i - 1];
  return Boolean(prev && !prev.num && /[-−]$/.test(prev.s));
}

function inferTrend(oldS, newS, oldNeg, newNeg){
  const val = (s, neg) => {
    const n = parseFloat(s.replace(/[,:]/g, ''));
    return neg ? -n : n;
  };
  return Math.sign(val(newS, newNeg) - val(oldS, oldNeg)) || 0;
}

// Wheel position to stop at: the next matching digit in the trend's
// direction, or the nearest one when there is no trend.
function chooseTarget(cur, digit, trend){
  if(trend > 0){
    const n0 = Math.ceil(cur - 1e-6);
    return n0 + mod10(digit - n0);
  }
  if(trend < 0){
    const n0 = Math.floor(cur + 1e-6);
    return n0 - mod10(n0 - digit);
  }
  const n0 = Math.round(cur);
  let delta = mod10(digit - n0);
  if(delta > 5) delta -= 10;
  return n0 + delta;
}

// ---------- Animation ----------
function stopMotion(it){
  for(const a of it.anims) a.cancel();
  it.anims = [];
}

function stopSpin(it){
  if(it.spin){
    const a = it.spin;
    it.spin = null;
    a.cancel();
  }
  it.node.querySelector(':scope > nf-col')?.remove();
  it.node.classList.remove('nf-spin');
}

// Visual wheel position of a digit that is mid-spin.
function currentPos(it){
  const reel = it.spin?.effect?.target;
  if(!reel) return it.pos;
  const t = getComputedStyle(reel).transform;
  const ty = t && t !== 'none' ? new DOMMatrixReadOnly(t).m42 : 0;
  return it.spinTarget - ty / it.pitch;
}

function startSpin(it, from, target, h, fs){
  const pitch = h + GAP_EM * fs;
  const col = document.createElement('nf-col');
  const reel = document.createElement('nf-reel');
  const lo = Math.floor(Math.min(from, target));
  const hi = Math.ceil(Math.max(from, target));
  for(let k = lo; k <= hi; k++){
    const row = document.createElement('nf-row');
    row.setAttribute('data-c', String(mod10(k)));
    row.style.transform = `translateY(${((k - target) * pitch).toFixed(2)}px)`;
    reel.appendChild(row);
  }
  col.appendChild(reel);
  it.node.appendChild(col);
  it.node.classList.add('nf-spin');
  const anim = reel.animate(
    [{ transform: `translateY(${((target - from) * pitch).toFixed(2)}px)` }, { transform: 'translateY(0px)' }],
    { duration: SPIN_MS, easing: spring() },
  );
  it.spin = anim;
  it.spinTarget = target;
  it.pitch = pitch;
  anim.onfinish = () => { if(it.spin === anim) stopSpin(it); };
}

// Slide (FLIP) uses `transform`; the rise/fall of an appearing or leaving
// digit uses the separate `translate` property so the two never fight.
function slide(it, dx, dy){
  if(Math.abs(dx) <= 0.5 && Math.abs(dy) <= 0.5) return;
  it.anims.push(it.node.animate(
    { transform: [`translate(${dx.toFixed(2)}px, ${dy.toFixed(2)}px)`, 'none'] },
    { duration: SPIN_MS, easing: spring() },
  ));
}

function fadeIn(it, trend){
  const node = it.node;
  it.anims.push(node.animate({ opacity: [0, 1] }, { duration: FADE_MS, easing: 'ease-out' }));
  if(it.kind === 'd' && trend){
    it.anims.push(node.animate(
      { translate: [`0 ${trend * ENTER_EM}em`, '0 0'] },
      { duration: SPIN_MS, easing: spring() },
    ));
  }
}

function fadeOut(it, trend){
  const node = it.node;
  const a = node.animate({ opacity: [1, 0] }, { duration: FADE_MS, easing: 'ease-out', fill: 'forwards' });
  if(it.kind === 'd' && trend){
    node.animate(
      { translate: ['0 0', `0 ${-trend * ENTER_EM}em`] },
      { duration: FADE_MS, easing: 'ease-out', fill: 'forwards' },
    );
  }
  a.onfinish = () => node.remove();
}

// Nearest kept character in `order` (ties go right), so a digit that appears
// or leaves travels with its neighbour instead of being overrun by it.
function nearestKept(order, index, kept){
  for(let d = 1; d < order.length; d++){
    const r = order[index + d], l = order[index - d];
    if(r && kept.has(r)) return kept.get(r);
    if(l && kept.has(l)) return kept.get(l);
  }
  return null;
}

function update(st, text, forcedTrend){
  const newToks = tokenize(text);
  const map = pairTokens(st.tokens, newToks);
  const used = new Set();
  const plans = [];
  const exits = [];
  const tokens = [];

  newToks.forEach((tok, j) => {
    const specs = specsFor(tok);
    const i = map[j];
    let entries;
    let trend = 0;
    if(i >= 0){
      used.add(i);
      const old = st.tokens[i];
      let r;
      if(tok.num){
        trend = forcedTrend ?? inferTrend(old.s, tok.s, negBefore(st.tokens, i), negBefore(newToks, j));
        r = alignNum(old, specs, tok.s);
      }else{
        r = alignText(old.items, specs);
      }
      entries = r.entries;
      for(const it of r.exits) exits.push({ it, trend });
    }else{
      entries = specs.map(spec => ({ spec, from: null }));
      if(tok.num) trend = forcedTrend ?? 0;
    }
    const items = [];
    for(const e of entries){
      let p;
      if(e.from){
        const it = e.from;
        let spinTo = null;
        if(it.kind === 'd' && Number(e.spec.ch) !== mod10(it.pos)) spinTo = Number(e.spec.ch);
        it.ch = e.spec.ch;
        p = { it, enter: false, trend, spinTo };
      }else{
        p = { it: newItem(e.spec), enter: true, trend, spinTo: null };
      }
      plans.push(p);
      items.push(p.it);
    }
    tokens.push({ num: tok.num, s: tok.s, items });
  });
  st.tokens.forEach((t, i) => {
    if(!used.has(i)) for(const it of t.items) exits.push({ it, trend: 0 });
  });

  const visibleExits = exits.filter(x => x.it.kind !== 'sp');
  const moved = plans.filter(p => !p.enter && p.it.kind !== 'sp');
  const kept = new Map(moved.map(p => [p.it, p]));
  const oldOrder = st.tokens.flatMap(t => t.items);
  const newOrder = plans.map(p => p.it);

  // Read: where everything sits on screen right now (mid-animation included).
  for(const p of moved){
    p.before = p.it.node.getBoundingClientRect();
    if(p.spinTo !== null) p.from = p.it.spin ? currentPos(p.it) : p.it.pos;
  }
  for(const x of visibleExits) x.before = x.it.node.getBoundingClientRect();

  // Write: settle old motion, retarget wheels, swap in the new layout.
  for(const p of moved){
    stopMotion(p.it);
    if(p.spinTo !== null){
      stopSpin(p.it);
      p.target = chooseTarget(p.from, p.spinTo, p.trend);
      p.it.pos = p.target;
      p.it.node.setAttribute('data-c', String(p.spinTo));
    }
  }
  for(const x of visibleExits) stopMotion(x.it);
  st.tokens = tokens;
  st.text = text;
  st.sr.textContent = text;
  layout(st.root, tokens.flatMap(t => t.items));
  for(const x of visibleExits){
    x.it.node.classList.add('nf-ghost');
    st.root.appendChild(x.it.node);
  }

  // Read: the new layout.
  const rootBox = st.root.getClientRects()[0] || st.root.getBoundingClientRect();
  for(const p of moved){
    p.after = p.it.node.getBoundingClientRect();
    if(p.target !== undefined){
      p.h = p.it.node.offsetHeight;
      p.fs = parseFloat(getComputedStyle(p.it.node).fontSize) || 16;
    }
  }

  // Write: animate from the old picture to the new one.
  const shift = p => p ? [p.before.left - p.after.left, p.before.top - p.after.top] : [0, 0];
  for(const x of visibleExits){
    const n = x.it.node;
    const [dx, dy] = shift(nearestKept(oldOrder, oldOrder.indexOf(x.it), kept));
    n.style.left = `${(x.before.left - dx - rootBox.left).toFixed(2)}px`;
    n.style.top = `${(x.before.top - dy - rootBox.top).toFixed(2)}px`;
    slide(x.it, dx, dy);
    fadeOut(x.it, x.trend);
  }
  plans.forEach((p, i) => {
    if(p.it.kind === 'sp') return;
    if(p.enter){
      slide(p.it, ...shift(nearestKept(newOrder, i, kept)));
      fadeIn(p.it, p.trend);
      return;
    }
    slide(p.it, ...shift(p));
    if(p.target !== undefined && Math.abs(p.target - p.from) > 0.001){
      startSpin(p.it, p.from, p.target, p.h, p.fs);
    }
  });
}

/**
 * Set `el`'s text, rolling the digits that changed. `opts.trend` forces the
 * spin direction (1 up, -1 down, 0 shortest path); by default each number's
 * direction follows its own value. `opts.animate: false` sets the text
 * without motion but keeps the wheels so the next change can roll.
 * A change from text without digits (placeholders such as '–') never rolls.
 */
function rollText(el, value, opts = {}){
  if(!el) return;
  const text = value === null || value === undefined ? '' : String(value);
  if(!domReady(el)){
    if(el.textContent !== text) el.textContent = text;
    return;
  }
  let st = store.get(el);
  if(st && (st.root.parentNode !== el || st.sr.parentNode !== el || el.childNodes.length !== 2)){
    store.delete(el);
    st = null;
  }
  const prev = st ? st.text : el.textContent;
  if(prev === text) return;
  if(!canRoll(text) || reducedMotion()){
    store.delete(el);
    el.textContent = text;
    return;
  }
  const live = opts.animate !== false && canRoll(prev) && isLive(el);
  if(!live){
    build(el, text);
    return;
  }
  if(!st) st = build(el, prev);
  update(st, text, opts.trend);
}

export { rollText, canRoll };
