// Two-state theme handling: light <-> dark.
//
// The stored preference is always explicit. Legacy `auto` values and first
// visits are resolved once from the operating system, then persisted as a
// fixed light/dark choice. Theme surfaces update synchronously; Chart.js
// recolors on the following frame so canvas work never delays the click.

const STORAGE_KEY = 'theme';
const MODES = ['light', 'dark'];
const CYCLE = { light: 'dark', dark: 'light' };

function initialTheme(){
  return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function readPreference(){
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if(MODES.includes(stored)) return stored;
    const migrated = initialTheme();
    localStorage.setItem(STORAGE_KEY, migrated);
    return migrated;
  } catch(e){
    return initialTheme();
  }
}

export function themePreference(){
  return document.documentElement.getAttribute('data-theme-mode') === 'dark'
    ? 'dark'
    : 'light';
}

export function currentTheme(){
  return document.documentElement.getAttribute('data-theme') === 'dark'
    ? 'dark'
    : 'light';
}

let themeTransitionId = 0;
function withThemeTransition(mutate){
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const root = document.documentElement;
  const id = ++themeTransitionId;
  mutate();
  if(reduce) return;

  root.classList.add('theme-changing');
  setTimeout(() => {
    if(id !== themeTransitionId) return;
    root.classList.remove('theme-changing');
  }, 620);
}

function syncToggleLabel(pref = themePreference()){
  const next = CYCLE[pref];
  const btn = document.getElementById('themeToggle');
  if(!btn) return;
  btn.setAttribute('aria-label', `Theme: ${pref}, click for ${next} mode`);
  btn.setAttribute('title', `Theme: ${pref}, click for ${next}`);
}

function scheduleThemeConsumer(onChange, resolved){
  if(!onChange) return;
  // Let CSS surfaces paint before Chart.js rebuilds several canvas datasets.
  requestAnimationFrame(() => requestAnimationFrame(() => onChange(resolved)));
}

function applyPreference(pref, onChange){
  withThemeTransition(() => {
    document.documentElement.setAttribute('data-theme-mode', pref);
    document.documentElement.setAttribute('data-theme', pref);
  });
  syncToggleLabel(pref);
  scheduleThemeConsumer(onChange, pref);
}

export function initTheme(onChange){
  const initial = readPreference();
  document.documentElement.setAttribute('data-theme-mode', initial);
  document.documentElement.setAttribute('data-theme', initial);
  syncToggleLabel(initial);
  // Initial canvas setup runs immediately; no user interaction is waiting.
  onChange?.(initial);

  document.getElementById('themeToggle').addEventListener('click', () => {
    const next = CYCLE[themePreference()];
    try { localStorage.setItem(STORAGE_KEY, next); } catch(e){}
    applyPreference(next, onChange);
  });
}
