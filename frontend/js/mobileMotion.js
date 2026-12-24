// Mobile-only adaptive motion scheduler.
//
// The visual choreography remains the same on every phone. Slower devices
// switch expensive implementation details (large live blur, always-on
// backdrop filters, full-page snapshots and high-DPR canvases) while keeping
// navigation, values, gauges, ripples, cards and sheets animated.

const MOBILE_QUERY = '(max-width: 620px)';
const root = document.documentElement;
const mobile = matchMedia(MOBILE_QUERY);
let probeToken = 0;
let busyTimer = null;
let followUpTimer = null;
let followUpDone = false;
let observer = null;
let scrollFrame = null;

function onMobile(){
  return mobile.matches;
}

export function mobileMotionTier(){
  return onMobile() ? (root.dataset.mobileMotion || 'probing') : 'desktop';
}

export function mobileUsesLocalTransitions(){
  return onMobile() && mobileMotionTier() !== 'full';
}

function setTier(tier, metrics = null){
  if(!onMobile()){
    delete root.dataset.mobileMotion;
    return;
  }
  const changed = root.dataset.mobileMotion !== tier;
  root.dataset.mobileMotion = tier;
  if(!changed && tier !== 'probing') return;
  window.dispatchEvent(new CustomEvent('mobilemotiontierchange', {
    detail: { tier, metrics },
  }));
}

function percentile(sorted, p){
  if(!sorted.length) return Infinity;
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
}

function probeFrames(duration = 1000, announce = true){
  const token = ++probeToken;
  if(!onMobile() || document.hidden) return;
  if(announce) setTier('probing');

  const samples = [];
  let start = 0;
  let previous = 0;
  const frame = now => {
    if(token !== probeToken || !onMobile()) return;
    if(!start){ start = now; previous = now; }
    else{
      samples.push(now - previous);
      previous = now;
    }
    if(now - start < duration){
      requestAnimationFrame(frame);
      return;
    }

    // Ignore warm-up frames, then judge sustained frame delivery rather than
    // one isolated data/render spike.
    const stable = samples.slice(4).sort((a, b) => a - b);
    const median = percentile(stable, .5);
    const p90 = percentile(stable, .9);
    const slowRatio = stable.length
      ? stable.filter(ms => ms > 32).length / stable.length
      : 1;
    const memory = Number(navigator.deviceMemory || 0);
    const cores = Number(navigator.hardwareConcurrency || 0);
    const constrainedHint = (memory > 0 && memory <= 2) || (cores > 0 && cores <= 2);
    const full = !constrainedHint && stable.length >= 24
      && median <= 20.5 && p90 <= 30 && slowRatio <= .16;
    const metrics = { median, p90, slowRatio, frames: stable.length, memory, cores };
    setTier(full ? 'full' : 'balanced', metrics);

    // A capable phone may throttle later as it warms up. Re-sample once after
    // the dashboard has been running; never run a permanent RAF monitor.
    clearTimeout(followUpTimer);
    if(full && !followUpDone){
      followUpDone = true;
      followUpTimer = setTimeout(() => probeFrames(800, false), 20000);
    }
  };
  requestAnimationFrame(frame);
}

export function markMobileMotionBusy(duration = 850){
  if(!onMobile()) return;
  root.classList.add('mobile-motion-busy');
  clearTimeout(busyTimer);
  busyTimer = setTimeout(() => root.classList.remove('mobile-motion-busy'), duration);
}

function observeAnimatedSurfaces(){
  observer?.disconnect();
  observer = null;
  if(!onMobile() || !('IntersectionObserver' in window)) return;
  const nodes = document.querySelectorAll('.solar-command, .output-command, .mood-panel');
  observer = new IntersectionObserver(entries => {
    for(const entry of entries){
      entry.target.classList.toggle('motion-offscreen', !entry.isIntersecting);
    }
  }, { rootMargin: '80px 0px' });
  nodes.forEach(node => observer.observe(node));
}

function syncHeaderFloat(){
  const header = document.querySelector('.app-sidebar');
  if(!header) return;
  header.classList.toggle('is-floating', onMobile() && window.scrollY > 20);
}

function queueHeaderFloat(){
  if(scrollFrame !== null) return;
  scrollFrame = requestAnimationFrame(() => {
    scrollFrame = null;
    syncHeaderFloat();
  });
}

function syncViewport(){
  probeToken++;
  clearTimeout(followUpTimer);
  followUpDone = false;
  root.classList.remove('mobile-motion-busy', 'mobile-motion-paused');
  syncHeaderFloat();
  if(onMobile()){
    setTier('probing');
    observeAnimatedSurfaces();
    // Let initial routing/data paint and its busy window settle before the
    // frame sample, otherwise startup work would misclassify the device.
    followUpTimer = setTimeout(() => probeFrames(), 1000);
  }else{
    delete root.dataset.mobileMotion;
    observer?.disconnect();
    observer = null;
    window.dispatchEvent(new CustomEvent('mobilemotiontierchange', {
      detail: { tier: 'desktop', metrics: null },
    }));
  }
}

export function initMobileMotion(){
  syncViewport();
  if(mobile.addEventListener) mobile.addEventListener('change', syncViewport);
  else mobile.addListener(syncViewport);
  window.addEventListener('scroll', queueHeaderFloat, { passive: true });

  window.addEventListener('viewchange', () => markMobileMotionBusy(900));
  document.addEventListener('pointerdown', e => {
    if(e.target.closest?.('button, select, input, .stats-toggle')){
      markMobileMotionBusy(760);
    }
  }, { passive: true });

  document.addEventListener('visibilitychange', () => {
    if(!onMobile()) return;
    root.classList.toggle('mobile-motion-paused', document.hidden);
    if(!document.hidden && mobileMotionTier() === 'full') probeFrames(700, false);
  });
}
