// Collapsible live-readings strip. Shut by default so the Power Over Time
// chart stays in view; the toggle carries a live mini-summary so the key
// numbers are still glanceable. Choice persists via prefs.js.

import { loadPref, savePref } from './prefs.js';

export function initStatsToggle(){
  const btn = document.getElementById('statsToggle');
  const grid = document.getElementById('statsGrid');
  if(!btn || !grid) return;

  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let openState = false;
  let activeAnimation = null;
  let settleTimer = null;

  const cleanStyles = () => {
    grid.style.removeProperty('height');
    grid.style.removeProperty('overflow');
    grid.style.removeProperty('will-change');
  };

  const set = (open, animate = false) => {
    openState = open;
    btn.setAttribute('aria-expanded', String(open));
    savePref('statsOpen', open ? 'open' : 'shut');

    activeAnimation?.cancel();
    activeAnimation = null;
    clearTimeout(settleTimer);
    settleTimer = null;

    if(!animate || reduced.matches || !grid.animate){
      grid.hidden = !open;
      cleanStyles();
      return;
    }

    if(open) grid.hidden = false;
    const fullHeight = grid.scrollHeight;
    const fromHeight = open ? 0 : grid.getBoundingClientRect().height;
    const toHeight = open ? fullHeight : 0;

    grid.style.overflow = 'hidden';
    grid.style.willChange = 'height, opacity, transform';
    activeAnimation = grid.animate([
      {
        height: `${fromHeight}px`,
        opacity: open ? 0 : 1,
        transform: open ? 'translateY(-8px) scaleY(.98)' : 'none',
      },
      {
        height: `${toHeight}px`,
        opacity: open ? 1 : 0,
        transform: open ? 'none' : 'translateY(-8px) scaleY(.98)',
      },
    ], {
      duration: open ? 520 : 360,
      easing: 'cubic-bezier(.22, 1, .36, 1)',
      fill: 'forwards',
    });

    const animation = activeAnimation;
    const expectedState = open;
    const finish = () => {
      if(openState !== expectedState) return;
      if(!openState) grid.hidden = true;
      animation.cancel();
      cleanStyles();
      if(activeAnimation === animation) activeAnimation = null;
      clearTimeout(settleTimer);
      settleTimer = null;
    };
    animation.finished.then(finish).catch(() => {});
    // Background tabs may throttle Web Animations. Never leave the grid in
    // an in-between state if the compositor pauses its finished promise.
    settleTimer = setTimeout(finish, (open ? 520 : 360) + 140);
  };

  btn.addEventListener('click', () => set(!openState, true));
  set(loadPref('statsOpen', ['open', 'shut'], 'shut') === 'open');
}
