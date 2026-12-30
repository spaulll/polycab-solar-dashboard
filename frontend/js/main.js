// Entry point: loads initial data, wires UI events and WebSocket messages,
// and starts the periodic refreshes. All other modules are plain imports
// with no knowledge of this wiring.

import { DAILY_SUMMARY_REFRESH_MS, POWERCUTS_REFRESH_MS, SUN_INFO_REFRESH_MS, MONTHLY_ALL_MONTHS } from './config.js';
import { state, setRange } from './state.js';
import { loadPref, savePref } from './prefs.js';
import { fetchHistory, fetchSolarSessions, fetchSolarProfile, fetchPeakProduction, fetchDailySummary, fetchGenerationSummary, fetchGenerationMonthly, fetchStatus, fetchPowercutCount, csvExportURL } from './api.js';
import { connectWebSocket } from './ws.js';
import {
  setMode, setNightText, setConn, setConnText, NIGHT_TEXT_DEFAULT,
  updateStatCards, clearLiveReadings, dimStatCards, setLastUpdated, setInverterStatus,
  renderGenerationSummary,
} from './ui.js';
import { renderHistory, renderSessions, renderProfile, appendLivePoint, renderDailySummary, setDailyMonth, dailyMonthOptions, renderCumulative, setCumulativeRange, renderMonthly, setMonthlyRange, loadTodayProjection, updatePaceTag } from './charts.js';
import { computeInsights, renderPeakInsight } from './insights.js';
import { loadImpact } from './impact.js';
// Bills view: self-wiring (loads on its own viewchange), imported for effect.
import './bills.js';
import { loadTemperature, updateCurrentTemp, clearCurrentTemp, initTemperature } from './temperature.js';
import { loadWeatherImpact, initWeatherImpact } from './correlation.js';
import { updateSunInfo, refreshSunInfo, startSunTicker } from './sun.js';
import { initYieldCard, loadYieldStats } from './yield.js';
import { initWeather } from './weather.js';
import { initTheme } from './theme.js';
import { applyChartTheme } from './charts.js';
import { VIEWS, initRouter, navigate } from './router.js';
import { initTiles, pushAndRender, seedFromReadings } from './tiles.js';
import { initGauge, updateGauge, dimGauge, startGaugeDemo } from './gauge.js';
import { initErrors, noteError, noteRecovery } from './errors.js';
import { initSegmented } from './segmented.js';
import { initGlance } from './glance.js';
import { loadDbHealth } from './dbhealth.js';
import { initHeatmap, renderHeatmap } from './heatmap.js';
import { initStatsToggle } from './statsToggle.js';
import { initReveals, initPressEffects, initLiquidCursorGlow } from './motion.js';
import { toast } from './toast.js';
import { initPullToRefresh } from './pullRefresh.js';
import { initMobileMotion, mobileUsesLocalTransitions } from './mobileMotion.js';

// ---------- Responsive header utilities ----------
// The status controls keep their original live nodes and IDs. On phones the
// same DOM is moved beside the theme control; on wider screens it returns to
// the editorial page header. This avoids duplicate state or mirrored labels.
function initResponsiveHeader(){
  const utilities = document.querySelector('.topbar-right');
  const desktopSlot = document.querySelector('.desktop-utility-slot');
  const mobileSlot = document.querySelector('.mobile-utility-slot');
  const mobile = matchMedia('(max-width: 620px)');
  if(!utilities || !desktopSlot || !mobileSlot) return;

  const place = () => {
    const target = mobile.matches ? mobileSlot : desktopSlot;
    if(utilities.parentElement !== target) target.appendChild(utilities);
  };
  place();
  if(mobile.addEventListener) mobile.addEventListener('change', place);
  else mobile.addListener(place);
}

// ---------- View switching ----------
// The router owns which view is current; this layer applies it to the DOM.
// Inactive views go display:none (no offscreen chart work). When the
// View Transitions API is available and motion is allowed, the swap runs
// as a transition; otherwise it's an instant class toggle backed by the
// CSS slide-fade on .view.active.

const VIEW_COPY = {
  live: {
    kicker: 'Live system',
    title: 'Energy in motion.',
    subtitle: 'A real-time portrait of your roof, inverter, and the day above.',
  },
  trends: {
    kicker: 'Generation archive',
    title: 'What the roof made.',
    subtitle: 'Daily harvests, seasonal patterns, and the long arc of production.',
  },
  insights: {
    kicker: 'Performance studio',
    title: 'Read between the watts.',
    subtitle: 'Yield, efficiency, savings, and thermal behavior in one focused workspace.',
  },
  bills: {
    kicker: 'Bills & payback',
    title: 'What the sun paid back.',
    subtitle: 'Each bill against the same months without solar, and how much of the system it has paid off.',
  },
};

function setViewActive(view){
  document.querySelectorAll('.view').forEach(s =>
    s.classList.toggle('active', s.dataset.view === view));
  document.querySelectorAll('[data-nav]').forEach(b =>
    b.classList.toggle('active', b.dataset.nav === view));

  const copy = VIEW_COPY[view];
  if(copy){
    const heading = document.querySelector('.view-heading');
    document.getElementById('viewKicker').textContent = copy.kicker;
    document.getElementById('viewTitle').textContent = copy.title;
    document.getElementById('viewSubtitle').textContent = copy.subtitle;
    document.title = `${copy.title} — Helio`;
    if(heading && !matchMedia('(prefers-reduced-motion: reduce)').matches){
      heading.classList.remove('heading-swap');
      void heading.offsetWidth;
      heading.classList.add('heading-swap');
      clearTimeout(heading._swapTimer);
      heading._swapTimer = setTimeout(() => heading.classList.remove('heading-swap'), 650);
    }
  }

  // Lets visual widgets (e.g. sliding range indicators) re-measure now
  // that their containers left display:none.
  window.dispatchEvent(new CustomEvent('viewchange', { detail: view }));
}

function applyView(view, prev){
  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
  if(prev === null || reduceMotion || mobileUsesLocalTransitions() || !document.startViewTransition){
    setViewActive(view);
    return;
  }
  document.startViewTransition(() => setViewActive(view));
}

// ---------- Powercuts counter ----------
let pcRange = 'today';

async function loadPowercutCount(){
  try{
    document.getElementById('pcCount').textContent = await fetchPowercutCount(pcRange);
  }catch(e){
    console.error('Failed to load powercut count', e);
  }
}

// ---------- Day-mode polling manager ----------
// Daily summary and powercuts only change while the inverter is awake, so
// their intervals run in day mode and are torn down during night mode.
const dayTimers = [];

function startDayPolling(){
  if(dayTimers.length) return; // already running
  dayTimers.push(setInterval(loadDailySummary, DAILY_SUMMARY_REFRESH_MS));
  dayTimers.push(setInterval(loadGenerationSummary, DAILY_SUMMARY_REFRESH_MS));
  dayTimers.push(setInterval(loadImpact, DAILY_SUMMARY_REFRESH_MS));
  dayTimers.push(setInterval(loadYieldStats, DAILY_SUMMARY_REFRESH_MS));
  dayTimers.push(setInterval(loadMonthlyEnergy, DAILY_SUMMARY_REFRESH_MS));
  dayTimers.push(setInterval(loadTemperature, DAILY_SUMMARY_REFRESH_MS));
  dayTimers.push(setInterval(loadWeatherImpact, DAILY_SUMMARY_REFRESH_MS));
  dayTimers.push(setInterval(loadDbHealth, DAILY_SUMMARY_REFRESH_MS));
  dayTimers.push(setInterval(loadPowercutCount, POWERCUTS_REFRESH_MS));
}

function stopDayPolling(){
  dayTimers.forEach(clearInterval);
  dayTimers.length = 0;
}

// ---------- Midnight rollover watcher (always on) ----------
// Day-mode intervals stop overnight, so without this the date-bound copy
// (Today/Yesterday/Week/Month/Year, "best today", powercuts "Today", the
// pace line) would still show yesterday after 12 AM. Fires once per local
// date change regardless of nightMode and reloads every date-dependent
// panel; glance.js also listens for 'datechange' to reset its today peak.
let lastLocalDateKey = localDateKey(new Date());

function localDateKey(d){
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function startMidnightWatcher(){
  setInterval(() => {
    const key = localDateKey(new Date());
    if(key === lastLocalDateKey) return;
    lastLocalDateKey = key;
    window.dispatchEvent(new CustomEvent('datechange', { detail: key }));
    refreshSunInfo();
    loadHistory();
    loadDailySummary();
    loadGenerationSummary();
    loadImpact();
    loadYieldStats();
    loadMonthlyEnergy();
    loadTemperature();
    loadWeatherImpact();
    loadDbHealth();
    loadPowercutCount();
    loadTodayProjection();
    updatePaceTag();
  }, 30000);
}

// ---------- Data loading ----------
// Each range has its own data source and chart view:
//   1h/today -> /api/history (today additionally carries its sun window)
//   7d       -> /api/history/solar-sessions (per-day, normalized to sunrise)
//   all      -> /api/history/solar-profile (long-term normalized profile)
// Peak Production always comes separately from /api/insights/peak, which
// reads MAX(raw DB reading) + its record timestamp -- fully independent of
// the chart aggregation for the active range. Every range additionally
// fetches the today projection (dashed typical-day overlay in the today
// view + the always-on glance pace line, owned by charts.js).
async function loadHistory(){
  try{
    loadPeakProduction();
    if(state.range === '7d'){
      const sessions = await fetchSolarSessions();
      renderSessions(sessions);
      computeInsights(collectSessionReadings(sessions));
    } else if(state.range === 'all'){
      const profile = await fetchSolarProfile();
      renderProfile(profile);
      computeInsights(collectProfileReadings(profile));
    } else {
      const {readings, sun} = await fetchHistory(state.range);
      renderHistory(readings, sun);
      computeInsights(readings);
      // Seed the live-tile sparkline window (it self-trims to ~30 min).
      if(readings.length) seedFromReadings(readings.slice(-120));
    }
    // The glance pace line lives outside the chart now, so today's
    // projection loads in every range (the dashed overlay still only
    // renders in the today view).
    loadTodayProjection();
    updatePaceTag();
  }catch(e){
    console.error('Failed to load history', e);
  }
}

// Session buckets and profile bins only feed the range averages; Peak
// Production never uses them.
function collectSessionReadings(sessions){
  const out = [];
  for(const s of sessions){
    for(const p of s.buckets || []){
      out.push({solar_input: p.s, inverter_power: p.i});
    }
  }
  return out;
}

function collectProfileReadings(profile){
  return (profile.bins || []).map(b => ({
    solar_input: b.s_avg,
    inverter_power: b.i_avg,
  }));
}

// Guarded loader so a slow response from a previous range can't overwrite
// the peak shown for the currently selected one.
let peakReqId = 0;

async function loadPeakProduction(){
  const reqId = ++peakReqId;
  const range = state.range;
  try{
    const peak = await fetchPeakProduction(range);
    if(reqId !== peakReqId || range !== state.range) return;
    renderPeakInsight(peak);
  }catch(e){
    console.error('Failed to load peak production', e);
    if(reqId === peakReqId && range === state.range) renderPeakInsight(null);
  }
}

async function loadDailySummary(){
  try{
    const days = await fetchDailySummary();
    renderDailySummary(days);
    // Same aggregated series feeds the cumulative running-total chart; the
    // extra work is one client-side pass over a few hundred points.
    renderCumulative(days);
    // Year heatmap reuses the same full day series (no extra fetch).
    renderHeatmap(days);
  }catch(e){
    console.error('Failed to load daily summary', e);
  }
}

// Generation KPI strip: refreshed on the same cadence as the daily summary
// (its "today" value comes from the live e_today counter server-side, so a
// few minutes of staleness is fine for these totals).
async function loadGenerationSummary(){
  try{
    renderGenerationSummary(await fetchGenerationSummary());
  }catch(e){
    console.error('Failed to load generation summary', e);
  }
}

// Monthly Energy: one request for the full month series; the 12/24/All
// toggle slices client-side without refetching. Same cadence as the daily
// summary plus an immediate refresh on wake_up.
async function loadMonthlyEnergy(){
  try{
    const json = await fetchGenerationMonthly(MONTHLY_ALL_MONTHS);
    if(json.error) throw new Error(json.error);
    renderMonthly(json);
  }catch(e){
    console.error('Failed to load monthly energy', e);
  }
}

async function loadInitialStatus(){
  try{
    const json = await fetchStatus();
    setMode(json.night_mode);
    if(json.last_reading){
      updateStatCards(json.last_reading);
      updateGauge(json.last_reading.Inverter_Power);
      setLastUpdated(json.last_reading.timestamp);
    }
    // Dimming follows the mode flag, not data presence: at night the
    // inverter is asleep so last_reading is null, yet the gauge must still
    // park on sleeping (and the stats dim) instead of keeping boot state.
    // Live-only tiles are parked on '–' so boot never shows a stale day
    // value as current output.
    dimStatCards(json.night_mode);
    dimGauge(json.night_mode);
    if(json.night_mode){
      clearLiveReadings();
      clearCurrentTemp();
      setNightText(NIGHT_TEXT_DEFAULT);
    }
    if(json.sun){
      updateSunInfo(json.sun);
    }
    setInverterStatus(json.status || (json.night_mode ? 'night' : 'online'), {
      offline_since: json.offline_since,
      last_error: json.last_error,
      last_reading_at: json.last_successful_reading_at,
    });
  }catch(e){
    console.error('Failed to load status', e);
  }
}

// ---------- WebSocket message routing ----------
function handleWSMessage(msg){
  if(msg.type === 'init'){
    setMode(msg.night_mode);
    if(msg.last_reading){
      updateStatCards(msg.last_reading);
      updateGauge(msg.last_reading.Inverter_Power);
      setLastUpdated(msg.last_reading.timestamp);
      updateCurrentTemp(msg.last_reading.Temperature);
    }
    // Same as loadInitialStatus: dim on the mode flag even when the
    // payload carries no reading (fresh server boot at night). Overnight
    // the live-only tiles park on '–' rather than a stale day value.
    dimStatCards(msg.night_mode);
    dimGauge(msg.night_mode);
    if(msg.night_mode){
      clearLiveReadings();
      if(!msg.last_reading) clearCurrentTemp();
      setNightText(NIGHT_TEXT_DEFAULT);
    }
    if(msg.sun){
      updateSunInfo(msg.sun);
    }
    setInverterStatus(msg.status || (msg.night_mode ? 'night' : 'online'), {
      offline_since: msg.offline_since,
      last_error: msg.last_error,
      last_reading_at: msg.last_successful_reading_at,
    });
    // Reconcile polling with the server's current mode (covers reconnects).
    msg.night_mode ? stopDayPolling() : startDayPolling();
    if(!msg.last_error && msg.status !== 'offline') setConn('live');
  }
  else if(msg.type === 'reading'){
    setConn('live');
    setMode(false);
    dimStatCards(false);
    dimGauge(false);
    noteRecovery();
    updateStatCards(msg.data);
    updateGauge(msg.data.Inverter_Power);
    pushAndRender(msg.data);
    setLastUpdated(msg.data.timestamp);
    updateCurrentTemp(msg.data.Temperature);
    appendLivePoint(msg.data);
    // Re-project the pace tag from the fetched typical-day curve (no
    // refetch per tick).
    updatePaceTag(msg.data.E_Today);
    // Successful Modbus reads still happen during a real powercut (the
    // inverter holds up on residual power with both powers at ~0), so the
    // server may flag this reading with status 'offline'. Trust the payload:
    // forcing 'online' here used to flip the card back every poll and kill
    // the offline timer mid-outage.
    setInverterStatus(msg.status || 'online', {
      offline_since: msg.offline_since,
      last_error: '',
      last_reading_at: msg.data.timestamp,
    });
  }
  else if(msg.type === 'night_mode'){
    setMode(true);
    dimStatCards(true);
    dimGauge(true);
    clearLiveReadings();
    clearCurrentTemp();
    // The 1s sun ticker owns the live "resumes HH:MM (HH:MM:SS left)" copy;
    // seeding the generic line here avoids flashing a frozen "~Xh" figure
    // computed once per night by the server.
    setNightText(NIGHT_TEXT_DEFAULT);
    refreshSunInfo();
    setInverterStatus('night');
    stopDayPolling();
    updatePaceTag(); // overnight pace statement, not a daytime projection
  }
  else if(msg.type === 'wake_up'){
    setMode(false);
    dimStatCards(false);
    dimGauge(false);
    setNightText(NIGHT_TEXT_DEFAULT);
    refreshSunInfo();
    // Next poll (seconds away) confirms online vs offline via reading/error.
    if(msg.status) setInverterStatus(msg.status, msg);
    // Fresh data after the long idle stretch, then resume the day cadence.
    loadHistory();
    loadDailySummary();
    loadGenerationSummary();
    loadImpact();
    loadYieldStats();
    loadMonthlyEnergy();
    loadTemperature();
    loadWeatherImpact();
    loadDbHealth();
    loadPowercutCount();
    startDayPolling();
  }
  else if(msg.type === 'error'){
    // Backend already retries; just reflect it isn't fresh data
    setConnText('Retrying…');
    noteError(msg);
    // The server decides the health status: below the powercut error
    // threshold it stays as-is (usually online) and only the Last Error
    // field updates; a confirmed cut arrives with status 'offline'.
    setInverterStatus(msg.status || 'offline', {
      offline_since: msg.offline_since,
      last_error: msg.message ?? msg.last_error,
    });
  }
}

// ---------- Persisted range selections ----------
// Every tab/range group remembers its last user-selected value across page
// reloads via localStorage (prefs.js). Restored BEFORE any data loads so the
// charts' first render already uses the saved view; the active-button sync
// lives here too, replacing the static classes in index.html. Values are
// validated against the options actually present in the markup, so stale or
// corrupted entries fall back to the group's default.
const POWERCUTS_DEFAULT_RANGE = 'today';

function toggleOptions(toggleId){
  return [...document.querySelectorAll(`#${toggleId} button[data-range]`)]
    .map(b => b.dataset.range);
}

function setToggleActive(toggleId, value){
  document.querySelectorAll(`#${toggleId} button[data-range]`)
    .forEach(b => b.classList.toggle('active', b.dataset.range === value));
}

// The cumulative/monthly/powercuts groups keep their state inside their own
// modules/sections with defaults 'all' / '12' / today; restoring through
// their normal setters keeps one mutation path for both boot and clicks.
function restorePersistedRanges(){
  const power = loadPref('powerRange', toggleOptions('rangeToggle'), state.range);
  setRange(power);
  // The Live chart and the Insights panel share one range (and one pref);
  // both segmented controls always mirror it.
  setToggleActive('rangeToggle', power);
  setToggleActive('insightsRangeToggle', power);

  const cumulative = loadPref('cumulativeRange', toggleOptions('cumRangeToggle'), 'all');
  setCumulativeRange(cumulative);
  setToggleActive('cumRangeToggle', cumulative);

  const monthly = loadPref('monthlyRange', toggleOptions('monthlyRangeToggle'), '12');
  setMonthlyRange(monthly);
  setToggleActive('monthlyRangeToggle', monthly);

  const pcSelect = document.getElementById('pcRange');
  pcRange = loadPref(
    'powercutsRange',
    [...pcSelect.options].map(o => o.value),
    POWERCUTS_DEFAULT_RANGE,
  );
  pcSelect.value = pcRange;
}

// The Daily Energy Log's month options only exist after the first
// /api/daily-summary lands, so its saved selection restores separately from
// restorePersistedRanges() (which runs before any data loads). Stale entries
// fall back to the newest month; later refetches keep the selection while
// its month still has data.
function restoreDailyMonth(){
  const months = dailyMonthOptions();
  if(!months.length) return;
  setDailyMonth(loadPref('dailyMonth', months, months[months.length - 1]));
}

// ---------- UI events ----------
// Live chart and Insights panel share the same power range (state.range +
// the 'powerRange' pref); whichever toggle is clicked, both stay in sync.
function setPowerRangeUI(value){
  setToggleActive('rangeToggle', value);
  setToggleActive('insightsRangeToggle', value);
}

document.getElementById('rangeToggle').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-range]');
  if(!btn) return;
  setPowerRangeUI(btn.dataset.range);
  setRange(btn.dataset.range);
  savePref('powerRange', btn.dataset.range);
  loadHistory();
});

document.getElementById('insightsRangeToggle').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-range]');
  if(!btn) return;
  setPowerRangeUI(btn.dataset.range);
  setRange(btn.dataset.range);
  savePref('powerRange', btn.dataset.range);
  loadHistory();
});

document.getElementById('cumRangeToggle').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-range]');
  if(!btn) return;
  setToggleActive('cumRangeToggle', btn.dataset.range);
  setCumulativeRange(btn.dataset.range);
  savePref('cumulativeRange', btn.dataset.range);
});

document.getElementById('monthlyRangeToggle').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-range]');
  if(!btn) return;
  setToggleActive('monthlyRangeToggle', btn.dataset.range);
  setMonthlyRange(btn.dataset.range);
  savePref('monthlyRange', btn.dataset.range);
});

document.getElementById('pcRange').addEventListener('change', (e) => {
  pcRange = e.target.value;
  savePref('powercutsRange', pcRange);
  loadPowercutCount();
});

document.getElementById('dailyMonth').addEventListener('change', (e) => {
  setDailyMonth(e.target.value);
  savePref('dailyMonth', e.target.value);
});

document.getElementById('csvBtn').addEventListener('click', () => {
  window.location.href = csvExportURL(state.range);
  toast(`CSV export for ${state.range === 'all' ? 'all data' : state.range} downloading`, { kind: 'ok' });
});

// ---------- Live pull-to-refresh ----------
// Same loaders as the wake_up path minus the full panel sweep: the polling
// intervals keep the rest fresh anyway.
function refreshLive(){
  return Promise.allSettled([
    loadInitialStatus(),
    loadHistory(),
    loadDailySummary(),
    loadGenerationSummary(),
    loadPowercutCount(),
  ]);
}

// ---------- Boot ----------
(async function init(){
  document.body.classList.add('booting');
  try{
    // Mobile motion quality is measured at runtime; desktop never enters the
    // adaptive path and retains the complete visual stack.
    initMobileMotion();
    // Place live utility controls in the correct responsive header before
    // any state text arrives, preventing a visible jump after first paint.
    initResponsiveHeader();
    // Router first: the restored/deep-linked view becomes active before any
    // data loads, so charts render straight into visible containers.
    document.querySelectorAll('[data-nav]').forEach(b =>
      b.addEventListener('click', () => navigate(b.dataset.nav)));
    initRouter(applyView);
    initTiles();
    // Live output gauge: build the SVG dial (needs no data to render).
    initGauge();
    // Presentation-only loop for reviewing the instrument while the real
    // inverter is asleep. It affects this browser tab only.
    if(new URLSearchParams(window.location.search).get('gaugeDemo') === '1'){
      startGaugeDemo();
    }
    // Sliding indicators for every range toggle (visual only).
    initSegmented();
    // Today-at-a-glance mirror (no data source; observes live stats).
    initGlance();
    // Live-readings strip starts shut so the chart stays visible.
    initStatsToggle();
    // Scroll reveals + entrance choreography gate (progressive enhancement).
    initReveals();
    // Shared liquid press waves for navigation and controls.
    initPressEffects();
    // Fine-pointer desktops get a soft, theme-aware glow that trails the
    // cursor. Touch and reduced-motion devices skip it entirely.
    initLiquidCursorGlow();
    // Theme next: charts read the active palette at creation and on change.
    initTheme(applyChartTheme);
  // Saved tab selections next, strictly before any data fetch: the initial
  // loadHistory()/loadDailySummary()/... below must render the restored
  // views, never the hardcoded defaults.
  restorePersistedRanges();
  // Year heatmap selector restores before the first day series lands.
  initHeatmap();
  await loadInitialStatus();
  await loadHistory();
  await loadDailySummary();
  // Daily month options come from the fetched day series, so the saved
  // month restores here -- right after the first daily summary -- rather
  // than in restorePersistedRanges().
  restoreDailyMonth();
  await loadGenerationSummary();
  await loadImpact();
  await loadMonthlyEnergy();
  initYieldCard();
  await loadYieldStats();
  // Temperature panel: restore the saved lens before the first fetch so it
  // renders straight into the remembered view.
  initTemperature();
  await loadTemperature();
  // Weather Impact panel: same pattern -- saved lens first, then fetch.
  initWeatherImpact();
  await loadWeatherImpact();
  await loadDbHealth();
  await loadPowercutCount();
  // Error history counter (server-side bounded log; WS errors fold in live).
  initErrors();
  connectWebSocket(handleWSMessage);
  // Daily summary + powercuts intervals follow day/night (see
  // startDayPolling/stopDayPolling); the initial /api/status already told us
  // the mode, so only start here when it's day. Sun info keeps its own fixed
  // schedule regardless of mode.
  if(!state.nightMode) startDayPolling();
  // Date-bound panels must still roll over at midnight while night polling
  // is stopped — the watcher runs in both modes (see startMidnightWatcher).
  startMidnightWatcher();
  // Local 1-second countdown tick (no network call), plus a periodic
  // full refresh from the server to stay accurate over long sessions.
  startSunTicker();
  setInterval(refreshSunInfo, SUN_INFO_REFRESH_MS);
  // Weather chip: independent fixed schedule (server caches provider calls).
  initWeather();
  // Touch-only pull gesture on the Live view.
  initPullToRefresh(refreshLive);
  }
  finally{
    // First data pass done (or failed honestly): retire the skeletons.
    document.body.classList.remove('booting');
  }
})();
