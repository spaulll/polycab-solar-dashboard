// Bills view (#/bills): payback card, banked units, the bill ledger grouped
// by financial year, cost entries, and the add/edit dialogs.
//
// Data lifecycle: everything loads when the tab opens (the router's
// 'viewchange' event) and again after a successful write -- there is no
// polling. Figures are computed server-side (/api/bills, /api/payback,
// /api/costs); this module only renders them and collects form input.
// Writes send the WRITE_TOKEN header; the token is asked for on the first
// save and kept in localStorage once the server has accepted it.
//
// Adding a bill starts from the PDF: it's parsed server-side (nothing is
// stored), the form opens pre-filled with any warnings for review, and the
// PDF is uploaded with the reviewed fields on save. "Enter manually" opens
// the same form without a PDF.

import { fetchBills, fetchPayback, fetchCosts, writeBillsData } from './api.js';
import { fmtMoneyExact } from './format.js';
import { swapText, prefersReducedMotion, rollText } from './motion.js';
import { toast } from './toast.js';
import { loadImpact } from './impact.js';
import { loadPref, savePref } from './prefs.js';

const el = id => document.getElementById(id);
const view = document.querySelector('.view[data-view="bills"]');

const TOKEN_KEY = 'polycab.dashboard.writeToken';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const ITEM_KINDS = [['energy', 'Energy-related'], ['solar_cost', 'Solar one-off'], ['other', 'Other']];
const COST_KINDS = [['install', 'Installation'], ['subsidy', 'Subsidy'], ['fee', 'Fee'], ['repair', 'Repair'], ['other', 'Other']];
const COST_KIND_LABEL = Object.fromEntries(COST_KINDS);
// Kinds whose amount is entered as a positive number and signed here:
// a subsidy reduces the cost, everything else in this list adds to it.
const COST_SIGN = { install: 1, fee: 1, repair: 1, subsidy: -1 };
// Typical WBSEDCL charge lines, offered (without amounts) on a new manual bill.
const DEFAULT_CHARGES = ['Energy Charge', 'Fixed/Demand Charge', 'Government Subsidy', 'Meter Rent'];
const MAX_PDF_BYTES = 5 * 1024 * 1024;   // same cap as the server
// Parsed fields copied into the form (items are handled separately).
const PARSED_FIELDS = ['invoice_no', 'period_start', 'period_end', 'bill_date', 'months_covered',
  'tariff_class', 'connected_load_kva', 'import_kwh', 'export_kwh', 'carried_in_kwh',
  'generation_kwh', 'billable_kwh', 'carry_forward_kwh', 'gross_amount'];
const FIELD_LABELS = {
  invoice_no: 'Invoice number', period_start: 'Period start', period_end: 'Period end',
  bill_date: 'Bill date', months_covered: 'Bill months', tariff_class: 'Tariff class',
  connected_load_kva: 'Connected load', import_kwh: 'Import', export_kwh: 'Export',
  carried_in_kwh: 'Carried in', generation_kwh: 'Generation meter', billable_kwh: 'Billable',
  carry_forward_kwh: 'Carry forward', gross_amount: 'Gross amount',
};
const TEXT_FIELDS = new Set(['invoice_no', 'period_start', 'period_end', 'bill_date', 'tariff_class']);

let data = null;        // { bills, payback, costs } from the last load
let loadSeq = 0;

// ---------- Formatting ----------
function esc(s){
  return String(s ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function cur(){ return data?.bills?.currency || data?.payback?.currency || ''; }
function money(n, digits = 2){ return fmtMoneyExact(n, cur(), digits); }
function moneyAuto(n){ return fmtMoneyExact(n, cur(), 'auto'); }

function units(n){
  if(n === null || n === undefined || Number.isNaN(Number(n))) return '–';
  return Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 });
}

// Bill dates are local calendar days ("YYYY-MM-DD"); never parse them as UTC.
function parseDay(iso){
  const [y, m, d] = String(iso).split('-').map(Number);
  return { y, m, d };
}
function fmtDay(iso, withYear = true){
  if(!iso) return '–';
  const { y, m, d } = parseDay(iso);
  return `${d} ${MONTHS[m - 1]}${withYear ? ' ' + y : ''}`;
}
function fmtMonthYear(iso){
  const { y, m } = parseDay(iso);
  return `${MONTHS[m - 1]} ${y}`;
}
function fmtPeriod(start, end){
  const sameYear = parseDay(start).y === parseDay(end).y;
  return `${fmtDay(start, !sameYear)} – ${fmtDay(end)}`;
}
function plural(n, word){ return `${units(n)} ${word}${Number(n) === 1 ? '' : 's'}`; }

function todayISO(){
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// ---------- Write token + writes ----------
function getToken(){
  try{ return localStorage.getItem(TOKEN_KEY) || ''; }catch(e){ return ''; }
}
function setToken(token){
  try{
    if(token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  }catch(e){ /* storage unavailable: the token is asked for again next time */ }
}

/**
 * Run one write with the stored token, asking for it when missing or
 * rejected (401). Resolves with the response, or null when the user
 * cancels the token prompt. Other failures reject with the server message.
 */
async function write(method, path, body){
  let token = getToken();
  let note = null;
  for(;;){
    if(!token){
      token = await askToken(note);
      if(!token) return null;
    }
    try{
      const res = await writeBillsData(method, path, body, token);
      setToken(token);
      return res;
    }catch(e){
      if(e.status !== 401) throw e;
      setToken('');
      token = '';
      note = 'That token was not accepted. Check WRITE_TOKEN in the server’s .env.';
    }
  }
}

// ---------- Dialogs (weather/error-history overlay + bottom sheet) ----------
const openDialogs = [];

function makeDialog(overlayId, dragId, { canDismiss = () => true, onClose = null } = {}){
  const overlay = el(overlayId);
  const card = overlay.querySelector('.weather-card');
  const handle = el(dragId);
  card.tabIndex = -1;
  const d = { overlay, card, opener: null, timer: 0, canDismiss, onClose };

  d.open = focusTarget => {
    clearTimeout(d.timer);
    d.opener = document.activeElement;
    overlay.hidden = false;
    if(!openDialogs.includes(d)) openDialogs.push(d);
    requestAnimationFrame(() => requestAnimationFrame(() => overlay.classList.add('open')));
    // Fine pointers get the first field focused; on touch that would pop
    // the keyboard over a sheet the user hasn't looked at yet.
    const fine = matchMedia('(hover: hover) and (pointer: fine)').matches;
    requestAnimationFrame(() => ((fine && focusTarget) || card).focus({ preventScroll: true }));
  };
  d.close = () => {
    if(overlay.hidden) return;
    overlay.classList.remove('open');
    const i = openDialogs.indexOf(d);
    if(i >= 0) openDialogs.splice(i, 1);
    d.timer = setTimeout(() => { overlay.hidden = true; }, 360); // spring fade-out
    if(d.onClose) d.onClose();
    if(d.opener && d.opener.isConnected) d.opener.focus({ preventScroll: true });
  };

  overlay.addEventListener('click', e => {
    if(e.target === overlay && d.canDismiss()) d.close();
  });

  // Touch drag on the handle, same as the weather / error sheets.
  let active = false, startY = 0, dy = 0;
  handle.addEventListener('pointerdown', e => {
    if(!overlay.classList.contains('open')) return;
    active = true;
    startY = e.clientY;
    dy = 0;
    card.style.transition = 'none';
    handle.setPointerCapture(e.pointerId);
  });
  handle.addEventListener('pointermove', e => {
    if(!active) return;
    dy = Math.max(0, e.clientY - startY);
    card.style.transform = `translateY(${dy}px)`;
    card.style.opacity = String(Math.max(0.55, 1 - dy / 400));
  });
  const release = () => {
    if(!active) return;
    active = false;
    card.style.transition = '';
    card.style.opacity = '';
    card.style.transform = '';
    if(dy > 90 && d.canDismiss()) d.close();
  };
  handle.addEventListener('pointerup', release);
  handle.addEventListener('pointercancel', release);
  return d;
}

document.addEventListener('keydown', e => {
  const top = openDialogs[openDialogs.length - 1];
  if(!top) return;
  if(e.key === 'Escape'){
    e.preventDefault();
    if(top.canDismiss()) top.close();
    else toast('Unsaved changes: press Cancel to discard them');
    return;
  }
  if(e.key !== 'Tab') return;
  // Keep keyboard focus inside the top dialog.
  const items = [...top.card.querySelectorAll('button, input, select, textarea, a[href]')]
    .filter(n => !n.disabled && !n.hidden && n.offsetParent !== null);
  if(!items.length) return;
  const first = items[0], last = items[items.length - 1];
  if(e.shiftKey && (document.activeElement === first || document.activeElement === top.card)){
    e.preventDefault();
    last.focus();
  }else if(!e.shiftKey && document.activeElement === last){
    e.preventDefault();
    first.focus();
  }
});

// ---------- Token prompt ----------
let tokenResolve = null;
const tokenDialog = makeDialog('tokenOverlay', 'tokenDrag', {
  onClose: () => { if(tokenResolve){ tokenResolve(null); tokenResolve = null; } },
});

function askToken(note){
  el('tokenSub').textContent = note
    || 'Saving needs the WRITE_TOKEN from the server’s .env. It is kept in this browser after the first save.';
  el('tokenSub').classList.toggle('warn', Boolean(note));
  el('tokenInput').value = '';
  el('tokenInput').removeAttribute('aria-invalid');
  return new Promise(resolve => {
    tokenResolve = resolve;
    tokenDialog.open(el('tokenInput'));
  });
}

el('tokenForm').addEventListener('submit', e => {
  e.preventDefault();
  const token = el('tokenInput').value.trim();
  if(!token){
    el('tokenInput').setAttribute('aria-invalid', 'true');
    toast('Enter the write token', { kind: 'warn' });
    el('tokenInput').focus();
    return;
  }
  const resolve = tokenResolve;
  tokenResolve = null;
  tokenDialog.close();
  if(resolve) resolve(token);
});
el('tokenCancel').addEventListener('click', () => tokenDialog.close());
el('tokenClose').addEventListener('click', () => tokenDialog.close());

// ---------- PDF viewer ----------
// The browser's own PDF viewer in an iframe inside the shared sheet, with
// Download and Open-in-new-tab. The page fetches the PDF itself and shows
// it from an in-memory blob: URL. Download-manager extensions (IDM and
// similar) grab page and frame loads of PDFs and turn them into downloads,
// which left the frame blank; a page's own fetch and a blob: URL aren't
// grabbed. Download stays a plain link to the server, so a download manager
// may take that one, as it should. Browsers that can't show PDFs inline
// (navigator.pdfViewerEnabled === false, e.g. Chrome on Android) get the
// pages as images drawn by the server instead, fetched the same way; a tap
// on a page zooms in on that spot and a second tap zooms back out.
let pdfObjectUrl = null;   // blob: URL of the PDF last shown (kept for an open tab's reload)
let pdfLoad = null;        // AbortController of the fetch in flight
let pageUrls = [];         // blob: URLs of the page images on show

function releasePdf(){
  if(pdfObjectUrl){
    URL.revokeObjectURL(pdfObjectUrl);
    pdfObjectUrl = null;
  }
}

function releasePages(){
  pageUrls.forEach(u => URL.revokeObjectURL(u));
  pageUrls = [];
}
window.addEventListener('pagehide', () => { releasePdf(); releasePages(); });

const pdfDialog = makeDialog('pdfOverlay', 'pdfDrag', {
  onClose: () => {
    if(pdfLoad){ pdfLoad.abort(); pdfLoad = null; }
    setTimeout(() => {
      if(!el('pdfOverlay').hidden) return;
      el('pdfBody').replaceChildren();
      releasePages();
    }, 400);
  },
});
el('pdfClose').addEventListener('click', () => pdfDialog.close());

function pdfMessage(title, text, cls = 'pdf-fallback'){
  return `<div class="${cls}" role="status"><p class="parse-title">${esc(title)}</p>${text ? `<p>${esc(text)}</p>` : ''}</div>`;
}

async function openPdf(id){
  const bill = data?.bills?.bills.find(b => b.id === id);
  if(!bill || !bill.has_pdf) return;
  const url = `/api/bills/${id}/pdf`;
  const period = fmtPeriod(bill.period_start, bill.period_end);
  el('pdfTitle').textContent = period;
  el('pdfOpen').href = url;                 // until the in-memory copy is ready
  el('pdfDownload').href = url;
  el('pdfDownload').setAttribute('download', `wbsedcl_${bill.period_start}_to_${bill.period_end}.pdf`);
  const body = el('pdfBody');
  body.innerHTML = pdfMessage('Loading the PDF…', '', 'pdf-fallback pdf-loading');
  pdfDialog.open(null);

  if(pdfLoad) pdfLoad.abort();
  const load = pdfLoad = new AbortController();
  let blob;
  try{
    const res = await fetch(url, { signal: load.signal });
    if(!res.ok) throw new Error(res.status === 404 ? 'No PDF is stored for this bill' : `The server answered ${res.status}`);
    blob = new Blob([await res.arrayBuffer()], { type: 'application/pdf' });
  }catch(err){
    if(load.signal.aborted) return;           // closed or replaced meanwhile
    pdfLoad = null;
    body.innerHTML = pdfMessage('The PDF couldn’t be loaded', `${err.message || 'Network error'}. Download it or open it in a new tab.`);
    return;
  }
  if(load !== pdfLoad || el('pdfOverlay').hidden) return;
  pdfLoad = null;
  releasePdf();
  pdfObjectUrl = URL.createObjectURL(blob);
  el('pdfOpen').href = pdfObjectUrl;
  if(navigator.pdfViewerEnabled === false){
    showPages(id, period);
  }else{
    const frame = document.createElement('iframe');
    frame.className = 'pdf-frame';
    frame.title = `Bill PDF, ${period}`;
    frame.src = `${pdfObjectUrl}#view=FitH`;
    body.replaceChildren(frame);
  }
}

// One page image from the server: a decoded <img> plus the PDF's page count.
async function fetchPage(id, n, signal){
  const res = await fetch(`/api/bills/${id}/pdf/pages/${n}`, { signal });
  if(!res.ok){
    let detail = null;
    try{ detail = (await res.json()).detail; }catch(e){ /* not JSON */ }
    throw new Error(typeof detail === 'string' ? detail : `The server answered ${res.status}`);
  }
  const count = Number(res.headers.get('X-Page-Count')) || 1;
  const url = URL.createObjectURL(await res.blob());
  pageUrls.push(url);
  const img = new Image();
  img.src = url;
  await img.decode();                        // sized before it goes in: no collapsed frame
  img.width = img.naturalWidth;
  img.height = img.naturalHeight;
  return { img, count };
}

function pageButton(img, n, count, period){
  img.alt = count > 1 ? `Bill ${period}, page ${n} of ${count}` : `Bill ${period}`;
  img.draggable = false;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'pdf-page';
  btn.setAttribute('aria-pressed', 'false');
  btn.title = 'Zoom in';
  btn.append(img);
  return btn;
}

async function showPages(id, period){
  const body = el('pdfBody');
  releasePages();
  body.innerHTML = pdfMessage('Loading the bill…', '', 'pdf-fallback pdf-loading');
  const load = pdfLoad = new AbortController();
  const current = () => load === pdfLoad && !el('pdfOverlay').hidden;
  let box;
  try{
    const first = await fetchPage(id, 1, load.signal);
    if(!current()) return;
    box = document.createElement('div');
    box.className = 'pdf-pages';
    box.tabIndex = 0;                        // arrow keys scroll it once zoomed
    box.setAttribute('role', 'group');
    box.setAttribute('aria-label', 'Bill pages. Select a page to zoom in or out.');
    box.append(pageButton(first.img, 1, first.count, period));
    body.replaceChildren(box);
    for(let n = 2; n <= first.count; n++){
      const page = await fetchPage(id, n, load.signal);
      if(!current()) return;
      box.append(pageButton(page.img, n, first.count, period));
    }
  }catch(err){
    if(load.signal.aborted || !current()) return;
    const text = `${err.message || 'Network error'}. Open it in a new tab or download it.`;
    if(box){
      box.insertAdjacentHTML('beforeend', pdfMessage('The rest of the bill couldn’t be loaded', text, 'pdf-fallback pdf-pages-error'));
    }else{
      body.innerHTML = pdfMessage('The bill couldn’t be shown here', text);
    }
  }finally{
    if(load === pdfLoad) pdfLoad = null;
  }
}

// Zoom toggles for every page at once, keeping the tapped spot (or, from
// the keyboard, the middle of the view) where it was.
el('pdfBody').addEventListener('click', e => {
  const btn = e.target.closest('.pdf-page');
  const box = btn?.closest('.pdf-pages');
  if(!box) return;
  const view = box.getBoundingClientRect();
  const keyboard = e.detail === 0;
  const ax = keyboard ? view.left + view.width / 2 : e.clientX;
  const ay = keyboard ? view.top + view.height / 2 : e.clientY;
  const before = btn.getBoundingClientRect();
  const fx = Math.min(1, Math.max(0, (ax - before.left) / before.width));
  const fy = Math.min(1, Math.max(0, (ay - before.top) / before.height));
  const zoom = box.classList.toggle('zoomed');
  box.querySelectorAll('.pdf-page').forEach(b => {
    b.setAttribute('aria-pressed', String(zoom));
    b.title = zoom ? 'Zoom out' : 'Zoom in';
  });
  const after = btn.getBoundingClientRect();
  box.scrollLeft += after.left + fx * after.width - ax;
  box.scrollTop += after.top + fy * after.height - ay;
});

// ---------- Form dialog (bills and costs share one sheet) ----------
let form = null;        // { type: 'bill' | 'cost', id, record }
let formDirty = false;
let saving = false;
let deleteArmed = 0;

const formDialog = makeDialog('billFormOverlay', 'billFormDrag', {
  canDismiss: () => !formDirty && !saving,
  onClose: () => { form = null; disarmDelete(); },
});

el('billFormBody').addEventListener('change', e => {
  if(e.target.id === 'bf-attach' && e.target.files[0]) attachPdf(e.target.files[0]);
});
el('billFormBody').addEventListener('input', () => {
  formDirty = true;
  if(form?.type === 'bill') updateChargeTotals();
});
el('billFormClose').addEventListener('click', () => { if(!saving) formDialog.close(); });
el('billFormCancel').addEventListener('click', () => { if(!saving) formDialog.close(); });

function field({ key, label, type = 'number', value = '', required = false, hint = '', wide = false,
                 placeholder = '', min = null, signed = false, options = null }){
  const id = `bf-${key}`;
  const req = required ? ' required aria-required="true"' : '';
  let control;
  if(options){
    control = `<select id="${id}" name="${key}"${req}>${options.map(([v, t]) =>
      `<option value="${esc(v)}"${String(v) === String(value) ? ' selected' : ''}>${esc(t)}</option>`).join('')}</select>`;
  }else if(type === 'textarea'){
    control = `<textarea id="${id}" name="${key}" rows="2" maxlength="1000">${esc(value)}</textarea>`;
  }else{
    // Units are never negative, so they get the decimal keypad; signed
    // amounts (subsidies, credits) need a minus key, so they don't.
    const numeric = type === 'number'
      ? ` step="any"${min !== null ? ` min="${min}"` : ''}${signed ? '' : ' inputmode="decimal"'}` : '';
    control = `<input id="${id}" name="${key}" type="${type}" value="${esc(value)}"${numeric}${req}`
      + `${placeholder ? ` placeholder="${esc(placeholder)}"` : ''}${type === 'text' ? ' autocomplete="off"' : ''}>`;
  }
  return `<label class="field${wide ? ' field-wide' : ''}" for="${id}"><span class="field-label">${esc(label)}${required ? '' : ' <i>optional</i>'}</span>${control}${hint ? `<span class="field-hint">${esc(hint)}</span>` : ''}</label>`;
}

function section(title, body, extra = ''){
  return `<fieldset class="form-section"><legend class="form-legend">${esc(title)}${extra}</legend><div class="form-grid">${body}</div></fieldset>`;
}

function chargeRow(item = {}){
  const kind = item.kind || 'energy';
  return `<div class="charge-row">
    <input class="charge-label" type="text" aria-label="Charge label" maxlength="80" autocomplete="off" value="${esc(item.label || '')}" placeholder="Label">
    <input class="charge-amount" type="number" step="any" aria-label="Amount" value="${item.amount ?? ''}" placeholder="0.00">
    <select class="charge-kind" aria-label="Counts as">${ITEM_KINDS.map(([v, t]) =>
      `<option value="${v}"${v === kind ? ' selected' : ''}>${t}</option>`).join('')}</select>
    <button class="charge-remove" type="button" data-action="remove-charge" aria-label="Remove charge">×</button>
  </div>`;
}

function latestBill(){
  return data?.bills?.bills?.[0] || null;   // newest first
}

function newBillDefaults(){
  const prev = latestBill();
  return {
    period_start: prev ? prev.period_end : '',
    months_covered: prev ? prev.months_covered : '',
    tariff_class: prev ? prev.tariff_class : '',
    connected_load_kva: prev ? prev.connected_load_kva : '',
    items: DEFAULT_CHARGES.map(label => ({ label, kind: 'energy' })),
  };
}

function pdfStepHTML(){
  return `<div class="pdf-step" id="pdfStep">
      <label class="pdf-drop" id="pdfDrop" for="bf-pdf">
        <input class="pdf-input" id="bf-pdf" type="file" accept="application/pdf,.pdf" aria-describedby="pdfDropSub">
        <svg viewBox="0 0 24 24" aria-hidden="true"><use href="#i-receipt"/></svg>
        <span class="pdf-drop-title"><span class="on-fine">Drop the bill PDF here</span><span class="on-touch">Choose the bill PDF</span></span>
        <span class="pdf-drop-sub" id="pdfDropSub"><span class="on-fine">or click to choose it · </span>text PDFs up to 5 MB; the figures are read for you to check</span>
      </label>
      <button class="export-link pdf-manual" type="button" data-action="manual-entry">Enter manually</button>
    </div>`;
}

function billFieldsHTML(v){
  const val = k => (v[k] === null || v[k] === undefined) ? '' : v[k];
  const c = cur();
  return section('Period',
      field({ key: 'period_start', label: 'Period start', type: 'date', value: val('period_start'), required: true, hint: 'Previous reading date' })
      + field({ key: 'period_end', label: 'Period end', type: 'date', value: val('period_end'), required: true, hint: 'Present reading date' })
      + field({ key: 'months_covered', label: 'Bill months', value: val('months_covered'), required: true, min: 0, hint: '3 quarterly, 1 monthly; decimals for a transition bill' })
      + field({ key: 'bill_date', label: 'Bill date', type: 'date', value: val('bill_date') }))
    + section('Connection',
      field({ key: 'tariff_class', label: 'Tariff class', type: 'text', value: val('tariff_class'), required: true, placeholder: 'As printed on the bill' })
      + field({ key: 'connected_load_kva', label: 'Connected load (kVA)', value: val('connected_load_kva'), required: true, min: 0 })
      + field({ key: 'invoice_no', label: 'Invoice number', type: 'text', value: val('invoice_no'), wide: true }))
    + section('Units (kWh)',
      field({ key: 'import_kwh', label: 'Import', value: val('import_kwh'), required: true, min: 0 })
      + field({ key: 'export_kwh', label: 'Export', value: val('export_kwh'), required: true, min: 0, hint: 'E meter, without carried-in units' })
      + field({ key: 'generation_kwh', label: 'Generation meter', value: val('generation_kwh'), required: true, min: 0 })
      + field({ key: 'carried_in_kwh', label: 'Carried in', value: val('carried_in_kwh'), min: 0, placeholder: 'Auto', hint: 'Empty: the previous carry forward, 0 after 1 April' })
      + field({ key: 'billable_kwh', label: 'Billable', value: val('billable_kwh'), required: true, min: 0 })
      + field({ key: 'carry_forward_kwh', label: 'Carry forward', value: val('carry_forward_kwh'), min: 0 }))
    + `<fieldset class="form-section"><legend class="form-legend">Charges (${esc(c || '₹')})</legend>
        <p class="field-hint form-note">Energy-related lines are compared with the without-solar model. Solar one-offs (SD, SCN) count toward the system cost. Rows without an amount are left out.</p>
        <div class="charges" id="billCharges">${(v.items || []).map(chargeRow).join('')}</div>
        <div class="charges-foot"><button class="export-link" type="button" data-action="add-charge">+ Add charge</button><span class="charge-totals" id="chargeTotals"></span></div>
      </fieldset>`
    + section('Payment',
      field({ key: 'gross_amount', label: `Gross amount (${c})`, value: val('gross_amount'), signed: true })
      + field({ key: 'amount_paid', label: `Amount paid (${c})`, value: val('amount_paid'), min: 0 })
      + field({ key: 'paid_date', label: 'Paid date', type: 'date', value: val('paid_date') })
      + field({ key: 'notes', label: 'Notes', type: 'textarea', value: val('notes'), wide: true }));
}

function openBillForm(bill = null){
  form = { type: 'bill', id: bill ? bill.id : null, record: bill, pdfFile: null, pdfParse: null, pdfDiff: [] };
  el('billFormKicker').textContent = bill ? 'Edit bill' : 'New bill';
  el('billFormTitle').textContent = bill ? fmtPeriod(bill.period_start, bill.period_end) : 'Add a bill';
  el('billFormSub').textContent = bill
    ? 'Changes recompute this bill’s savings and the payback.'
    : 'Start from the bill PDF, or enter the figures by hand.';
  el('billFormBody').innerHTML = bill
    ? `<div class="pdf-panel" id="pdfReview"></div>${billFieldsHTML(bill)}`
    : pdfStepHTML() + `<div class="bill-fields" id="billFields" hidden><div class="pdf-panel" id="pdfReview"></div>${billFieldsHTML(newBillDefaults())}</div>`;
  el('billFormDelete').hidden = !bill;
  el('billFormSave').textContent = bill ? 'Save changes' : 'Save bill';
  el('billFormSave').hidden = !bill;
  prepareForm();
  updateChargeTotals();
  if(bill) renderPdfPanel();
  else el('bf-pdf').addEventListener('change', e => { if(e.target.files[0]) readPdf(e.target.files[0]); });
  formDialog.open(el(bill ? 'bf-period_start' : 'bf-pdf'));
}

// Show the form fields (after a PDF was read, or for manual entry).
function showBillFields(focus = true){
  el('pdfStep')?.remove();
  el('billFields').hidden = false;
  renderPdfPanel();
  el('billFormSave').hidden = false;
  el('billFormSub').textContent = form.pdfFile
    ? 'Check every figure against the bill, then save.'
    : 'Copy the figures from the bill. Required fields are marked; the rest are optional.';
  el('billFormBody').scrollTop = 0;
  if(focus) el('bf-period_start').focus({ preventScroll: true });
}

function fmtSize(bytes){
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function attachButton(text){
  return `<label class="btn pdf-attach-btn" for="bf-attach">${esc(text)}<input class="pdf-attach-input" id="bf-attach" type="file" accept="application/pdf,.pdf"></label>`;
}

// The PDF row above the fields: a pending upload with its review notes, the
// PDF already stored with the bill (View / Replace), or none yet (Attach).
function renderPdfPanel(){
  const host = el('pdfReview');
  if(!host || !form) return;
  const file = form.pdfFile;
  if(file){
    const warnings = form.pdfParse?.warnings || [];
    const notes = warnings.length
      ? `<div class="parse-notes warn" role="status"><p class="parse-title">Check before saving</p><ul>${warnings.map(w => `<li>${esc(w)}</li>`).join('')}</ul></div>`
      : '<div class="parse-notes ok" role="status"><p class="parse-title">Read from the PDF with no problems found</p><p>Still compare the figures with the bill before saving.</p></div>';
    const diff = form.pdfDiff || [];
    const diffHTML = diff.length
      ? `<div class="pdf-diff"><p class="parse-title">The PDF reads differently from the form</p><ul>${diff.map(d =>
          `<li><b>${esc(d.label)}</b>: PDF ${esc(d.pdf)} · form ${esc(d.form)}</li>`).join('')}</ul>
          <button class="btn" type="button" data-action="use-pdf">Use the PDF’s figures</button></div>`
      : '';
    host.innerHTML = `${notes}${diffHTML}<p class="pdf-attached"><span>PDF: <b>${esc(file.name)}</b> · ${fmtSize(file.size)}, saved with the bill</span><button class="export-link" type="button" data-action="remove-pdf">Remove</button></p>`;
    return;
  }
  const rec = form.record;
  host.innerHTML = rec?.has_pdf
    ? `<p class="pdf-attached"><span>PDF attached · <a class="form-link" href="/api/bills/${rec.id}/pdf" target="_blank" rel="noopener" data-action="view-pdf" data-id="${rec.id}">View</a></span>${attachButton('Replace PDF')}</p>`
    : `<p class="pdf-attached"><span>No PDF attached</span>${attachButton('Attach PDF')}</p>`;
}

// Parsed values that differ from what's in the form (empty PDF values ignored).
function pdfDifferences(parsed){
  const out = [];
  for(const key of PARSED_FIELDS){
    const pdfVal = parsed[key];
    const input = el(`bf-${key}`);
    if(pdfVal === null || pdfVal === undefined || !input) continue;
    const formVal = input.value.trim();
    const same = TEXT_FIELDS.has(key)
      ? formVal.toLowerCase() === String(pdfVal).toLowerCase()
      : formVal !== '' && Math.abs(Number(formVal) - Number(pdfVal)) < 0.005;
    if(!same){
      const show = v => (/^\d{4}-\d{2}-\d{2}$/.test(String(v)) ? fmtDay(v) : String(v));
      out.push({ label: FIELD_LABELS[key], pdf: show(pdfVal), form: formVal === '' ? 'empty' : show(formVal) });
    }
  }
  const items = Array.isArray(parsed.items) ? parsed.items : [];
  if(items.length){
    const key = list => list.map(i => `${i.label.toLowerCase()}|${Number(i.amount).toFixed(2)}|${i.kind}`).sort().join(';');
    const current = readCharges().filter(c => c.amountInput.value.trim() !== '')
      .map(c => ({ label: c.label, amount: c.amountInput.valueAsNumber, kind: c.kind }));
    if(key(items) !== key(current)){
      out.push({ label: 'Charges', pdf: `${items.length} line${items.length === 1 ? '' : 's'}, ${money(items.reduce((a, i) => a + Number(i.amount), 0))}`,
                 form: `${current.length} line${current.length === 1 ? '' : 's'}, ${money(current.reduce((a, i) => a + (Number.isFinite(i.amount) ? i.amount : 0), 0))}` });
    }
  }
  return out;
}

function applyParsed(parsed){
  for(const key of PARSED_FIELDS) setValue(key, parsed[key]);
  if(Array.isArray(parsed.items) && parsed.items.length){
    el('billCharges').innerHTML = parsed.items.map(chargeRow).join('');
  }
  updateChargeTotals();
}

function checkPdfFile(file, input){
  const isPdf = /\.pdf$/i.test(file.name) || file.type === 'application/pdf';
  const problem = !isPdf ? 'Choose a PDF file' : file.size > MAX_PDF_BYTES ? 'The PDF is larger than 5 MB' : null;
  if(problem){
    toast(problem, { kind: 'warn' });
    if(input) input.value = '';
  }
  return !problem;
}

// Attach (or replace) a PDF on a bill being edited or entered by hand: read
// it for warnings and differences, upload it with the fields on save.
async function attachPdf(file){
  const current = form;
  const input = el('bf-attach');
  if(!current || current.type !== 'bill' || !checkPdfFile(file, input)) return;
  const label = input.closest('label');
  label.setAttribute('aria-busy', 'true');
  label.firstChild.textContent = 'Reading…';
  const fd = new FormData();
  fd.append('pdf', file, file.name);
  let res;
  try{
    res = await write('POST', `/api/bills/parse${current.id !== null ? `?exclude=${current.id}` : ''}`, fd);
  }catch(err){
    toast(err.message, { kind: 'warn', timeout: 6000 });
  }
  if(form !== current || !el('pdfReview')) return;
  if(!res){ renderPdfPanel(); return; }
  current.pdfFile = file;
  current.pdfParse = res;
  current.pdfDiff = pdfDifferences(res.bill || {});
  formDirty = true;
  renderPdfPanel();
  // The notes and any differences sit above the fields: bring them into view.
  el('billFormBody').scrollTo({ top: 0, behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
}

function setValue(key, value){
  const input = el(`bf-${key}`);
  if(!input || value === null || value === undefined) return;
  input.value = String(value);
}

async function readPdf(file){
  const current = form;
  if(!current || current.type !== 'bill' || !checkPdfFile(file, el('bf-pdf'))) return;
  const drop = el('pdfDrop');
  drop.setAttribute('aria-busy', 'true');
  el('pdfDropSub').textContent = `Reading ${file.name}…`;
  const fd = new FormData();
  fd.append('pdf', file, file.name);
  let res;
  try{
    res = await write('POST', '/api/bills/parse', fd);
  }catch(err){
    toast(err.message, { kind: 'warn', timeout: 6000 });
  }
  if(form !== current || !el('pdfDrop')) return;   // dialog closed or reopened meanwhile
  drop.removeAttribute('aria-busy');
  el('bf-pdf').value = '';
  if(!res){
    el('pdfDropSub').textContent = 'Text PDFs up to 5 MB; the figures are read for you to check';
    return;
  }
  form.pdfFile = file;
  form.pdfParse = res;
  form.pdfDiff = [];
  applyParsed(res.bill || {});
  formDirty = true;
  showBillFields();
}

function openCostForm(cost = null, presetKind = null){
  const kind = cost ? cost.kind : (presetKind || 'install');
  const amount = cost ? (COST_SIGN[cost.kind] ? Math.abs(cost.amount) : cost.amount) : '';
  const defaultDate = data?.costs?.default_date;
  const dateHint = defaultDate?.date
    ? `Empty: uses ${fmtDay(defaultDate.date)} (${defaultDate.source})`
    : 'Empty: uses the earliest inverter reading or bill';
  form = { type: 'cost', id: cost ? cost.id : null, record: cost };
  el('billFormKicker').textContent = cost ? 'Edit cost' : 'New cost';
  el('billFormTitle').textContent = cost ? cost.label : 'Add a cost';
  el('billFormSub').textContent = 'What the system cost: installation, the subsidy received, fees and repairs.';
  el('billFormBody').innerHTML = section('Entry',
    field({ key: 'kind', label: 'Type', value: kind, required: true, options: COST_KINDS })
    + field({ key: 'label', label: 'Label', type: 'text', value: cost ? cost.label : (presetKind ? COST_KIND_LABEL[presetKind] : ''), required: true })
    + field({ key: 'amount', label: `Amount (${cur()})`, value: amount, required: true, signed: true, hint: 'Added to the cost.' })
    + field({ key: 'date', label: 'Date', type: 'date', value: cost?.date || '', hint: dateHint })
    + field({ key: 'note', label: 'Note', type: 'textarea', value: cost?.note || '', wide: true }));
  el('billFormDelete').hidden = !cost;
  el('billFormSave').hidden = false;
  el('billFormSave').textContent = cost ? 'Save changes' : 'Save cost';
  prepareForm();
  updateCostHint();
  el('bf-kind').addEventListener('change', updateCostHint);
  formDialog.open(el(cost || presetKind ? 'bf-amount' : 'bf-kind'));
}

function updateCostHint(){
  const kind = el('bf-kind').value;
  const hint = el('bf-amount').parentElement.querySelector('.field-hint');
  hint.textContent = kind === 'subsidy' ? 'The amount received; it is subtracted from the cost.'
    : kind === 'other' ? 'Negative for a refund.'
    : 'Added to the cost.';
  el('bf-amount').min = COST_SIGN[kind] ? '0' : '';
}

function prepareForm(){
  formDirty = false;
  saving = false;
  disarmDelete();
  setSaving(false);
  const today = todayISO();
  el('billFormBody').querySelectorAll('input[type="date"]').forEach(i => { i.max = today; });
  el('billFormBody').scrollTop = 0;
}

function setSaving(on){
  saving = on;
  el('billFormSave').disabled = on;
  el('billFormCancel').disabled = on;
  el('billFormDelete').disabled = on;
  el('billForm').setAttribute('aria-busy', on ? 'true' : 'false');
}

function disarmDelete(){
  clearTimeout(deleteArmed);
  deleteArmed = 0;
  const b = el('billFormDelete');
  b.classList.remove('armed');
  b.textContent = 'Delete';
}

// ---------- Charges editor ----------
function readCharges(){
  return [...el('billCharges').querySelectorAll('.charge-row')].map(row => ({
    row,
    label: row.querySelector('.charge-label').value.trim(),
    amountInput: row.querySelector('.charge-amount'),
    kind: row.querySelector('.charge-kind').value,
  }));
}

function updateChargeTotals(){
  const out = el('chargeTotals');
  if(!out) return;
  const sums = { energy: 0, solar_cost: 0, other: 0 };
  for(const c of readCharges()){
    const n = c.amountInput.valueAsNumber;
    if(Number.isFinite(n)) sums[c.kind] += n;
  }
  const total = sums.energy + sums.solar_cost + sums.other;
  rollText(out, `Energy ${money(sums.energy)} · total ${money(total)}`);
}

view.addEventListener('click', onAction);
el('billFormOverlay').addEventListener('click', onAction);

// Drag and drop onto the PDF zone (the file input under it takes the drop
// natively); anywhere else in the sheet a dropped file must not replace
// the page.
el('billFormOverlay').addEventListener('dragover', e => {
  const zone = e.target.closest?.('#pdfDrop');
  if(zone) zone.classList.add('drag');
  else e.preventDefault();
});
el('billFormOverlay').addEventListener('dragleave', e => {
  const zone = e.target.closest?.('#pdfDrop');
  if(zone && !zone.contains(e.relatedTarget)) zone.classList.remove('drag');
});
el('billFormOverlay').addEventListener('drop', e => {
  el('pdfDrop')?.classList.remove('drag');
  if(!e.target.closest?.('#pdfDrop')) e.preventDefault();
});

// ---------- Validation + submit ----------
class FormError extends Error {
  constructor(message, input){ super(message); this.input = input; }
}

function readValue(key, { label, required = false, type = 'number', min = null, positive = false, max = null } = {}){
  const input = el(`bf-${key}`);
  input.removeAttribute('aria-invalid');
  if(type === 'number'){
    if(input.validity.badInput) throw new FormError(`${label} must be a number`, input);
    const raw = input.value.trim();
    if(raw === ''){
      if(required) throw new FormError(`${label} is required`, input);
      return null;
    }
    const n = Number(raw);
    if(!Number.isFinite(n)) throw new FormError(`${label} must be a number`, input);
    if(positive && n <= 0) throw new FormError(`${label} must be more than 0`, input);
    if(min !== null && n < min) throw new FormError(`${label} can't be negative`, input);
    if(max !== null && n > max) throw new FormError(`${label} is too large`, input);
    return n;
  }
  const raw = input.value.trim();
  if(raw === ''){
    if(required) throw new FormError(`${label} is required`, input);
    return null;
  }
  if(type === 'date'){
    if(!/^\d{4}-\d{2}-\d{2}$/.test(raw)) throw new FormError(`${label} must be a date`, input);
    if(raw > todayISO()) throw new FormError(`${label} can't be in the future`, input);
  }
  return raw;
}

function collectBill(){
  const u = (key, label, required = true) => readValue(key, { label, required, min: 0 });
  const body = {
    period_start: readValue('period_start', { label: 'Period start', type: 'date', required: true }),
    period_end: readValue('period_end', { label: 'Period end', type: 'date', required: true }),
    months_covered: readValue('months_covered', { label: 'Bill months', required: true, positive: true, max: 12 }),
    bill_date: readValue('bill_date', { label: 'Bill date', type: 'date' }),
    tariff_class: readValue('tariff_class', { label: 'Tariff class', type: 'text', required: true }),
    connected_load_kva: readValue('connected_load_kva', { label: 'Connected load', required: true, positive: true }),
    invoice_no: readValue('invoice_no', { label: 'Invoice number', type: 'text' }),
    import_kwh: u('import_kwh', 'Import units'),
    export_kwh: u('export_kwh', 'Export units'),
    generation_kwh: u('generation_kwh', 'Generation meter units'),
    carried_in_kwh: u('carried_in_kwh', 'Carried-in units', false),
    billable_kwh: u('billable_kwh', 'Billable units'),
    carry_forward_kwh: u('carry_forward_kwh', 'Carry-forward units', false),
    gross_amount: readValue('gross_amount', { label: 'Gross amount' }),
    amount_paid: readValue('amount_paid', { label: 'Amount paid', min: 0 }),
    paid_date: readValue('paid_date', { label: 'Paid date', type: 'date' }),
    notes: readValue('notes', { label: 'Notes', type: 'text' }),
    items: [],
  };
  if(body.period_end <= body.period_start){
    throw new FormError('Period end must be after the period start', el('bf-period_end'));
  }
  readCharges().forEach((c, i) => {
    c.amountInput.removeAttribute('aria-invalid');
    const n = c.amountInput.valueAsNumber;
    if(c.amountInput.validity.badInput) throw new FormError(`Charge ${i + 1} amount must be a number`, c.amountInput);
    if(c.amountInput.value.trim() === '') return;          // left out, as the hint says
    if(!c.label) throw new FormError(`Charge ${i + 1} needs a label`, c.row.querySelector('.charge-label'));
    body.items.push({ label: c.label, amount: n, kind: c.kind });
  });
  return body;
}

function collectCost(){
  const kind = el('bf-kind').value;
  const sign = COST_SIGN[kind];
  const amount = readValue('amount', { label: 'Amount', required: true, min: sign ? 0 : null });
  if(amount === 0) throw new FormError('Amount can’t be 0', el('bf-amount'));
  return {
    kind,
    label: readValue('label', { label: 'Label', type: 'text', required: true }),
    amount: sign ? sign * Math.abs(amount) : amount,
    date: readValue('date', { label: 'Date', type: 'date' }),
    note: readValue('note', { label: 'Note', type: 'text' }),
  };
}

el('billForm').addEventListener('submit', async e => {
  e.preventDefault();
  if(!form || saving) return;
  let body;
  try{
    body = form.type === 'bill' ? collectBill() : collectCost();
  }catch(err){
    if(!(err instanceof FormError)) throw err;
    err.input?.setAttribute('aria-invalid', 'true');
    err.input?.focus();
    toast(err.message, { kind: 'warn' });
    return;
  }
  const base = form.type === 'bill' ? '/api/bills' : '/api/costs';
  const editing = form.id !== null;
  const what = form.type === 'bill' ? 'Bill' : 'Cost';
  let payload = body;
  if(form.type === 'bill' && form.pdfFile){
    payload = new FormData();
    payload.append('bill', JSON.stringify(body));
    payload.append('pdf', form.pdfFile, form.pdfFile.name);
  }
  setSaving(true);
  el('billFormSave').textContent = 'Saving…';
  try{
    const res = await write(editing ? 'PUT' : 'POST', editing ? `${base}/${form.id}` : base, payload);
    if(res === null) return;                      // token prompt cancelled; keep the form
    formDirty = false;
    setSaving(false);
    formDialog.close();
    toast(`${what} ${editing ? 'updated' : 'saved'}`, { kind: 'ok' });
    afterWrite(what === 'Bill' ? res.id : null);
  }catch(err){
    toast(err.message, { kind: 'warn', timeout: 6000 });
  }finally{
    if(form){
      setSaving(false);
      el('billFormSave').textContent = editing ? 'Save changes' : `Save ${what.toLowerCase()}`;
    }
  }
});

el('billFormDelete').addEventListener('click', async () => {
  if(!form || form.id === null || saving) return;
  const b = el('billFormDelete');
  if(!deleteArmed){
    b.classList.add('armed');
    b.textContent = 'Tap again to delete';
    deleteArmed = setTimeout(disarmDelete, 4000);
    return;
  }
  disarmDelete();
  const what = form.type === 'bill' ? 'Bill' : 'Cost';
  const path = `${form.type === 'bill' ? '/api/bills' : '/api/costs'}/${form.id}`;
  setSaving(true);
  try{
    const res = await write('DELETE', path);
    if(res === null) return;
    formDirty = false;
    setSaving(false);
    formDialog.close();
    toast(`${what} deleted`, { kind: 'ok' });
    afterWrite();
  }catch(err){
    toast(err.message, { kind: 'warn', timeout: 6000 });
  }finally{
    if(form) setSaving(false);
  }
});

function afterWrite(highlightBillId = null){
  load().then(() => { if(highlightBillId) showBill(highlightBillId, false); });
  // The Studio panel's bill-based figures ride on the generation summary.
  loadImpact();
}

// ---------- Actions (event delegation) ----------
function onAction(e){
  const btn = e.target.closest('[data-action]');
  if(!btn || btn.disabled) return;
  const id = Number(btn.dataset.id);
  switch(btn.dataset.action){
    case 'add-bill': openBillForm(); break;
    case 'edit-bill': {
      const bill = data?.bills?.bills.find(b => b.id === id);
      if(bill) openBillForm(bill);
      break;
    }
    case 'add-cost': openCostForm(null, btn.dataset.kind || null); break;
    case 'edit-cost': {
      const cost = data?.costs?.costs.find(c => c.id === id);
      if(cost) openCostForm(cost);
      break;
    }
    case 'show-bill': showBill(id); break;
    case 'view-pdf': {
      // Ctrl/Cmd/Shift-click keeps the browser's own "open in new tab".
      if(e.ctrlKey || e.metaKey || e.shiftKey) return;
      e.preventDefault();
      openPdf(id);
      break;
    }
    case 'manual-entry': showBillFields(); break;
    case 'remove-pdf': {
      form.pdfFile = null;
      form.pdfParse = null;
      form.pdfDiff = [];
      renderPdfPanel();
      break;
    }
    case 'use-pdf': {
      applyParsed(form.pdfParse?.bill || {});
      form.pdfDiff = [];
      formDirty = true;
      renderPdfPanel();
      toast('Filled in from the PDF: check the figures, then save');
      break;
    }
    case 'add-charge': {
      el('billCharges').insertAdjacentHTML('beforeend', chargeRow());
      const rows = el('billCharges').querySelectorAll('.charge-label');
      rows[rows.length - 1].focus();
      formDirty = true;
      break;
    }
    case 'remove-charge': {
      btn.closest('.charge-row').remove();
      formDirty = true;
      updateChargeTotals();
      break;
    }
  }
}

function showBill(id, scroll = true){
  const row = el(`bill-${id}`);
  if(!row) return;
  if(scroll) row.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'center' });
  row.classList.remove('flash');
  void row.offsetWidth;
  row.classList.add('flash');
  setTimeout(() => row.classList.remove('flash'), 1600);
}

// ---------- Rendering ----------
function renderNotice(){
  const n = el('billsNotice');
  const msgs = [];
  if(data.bills.writes_enabled === false){
    msgs.push('Writes are disabled: set WRITE_TOKEN in the server’s .env to add or edit bills.');
  }
  if(data.bills.tariff_error) msgs.push(data.bills.tariff_error);
  n.hidden = !msgs.length;
  n.textContent = msgs.join(' ');
  const off = data.bills.writes_enabled === false;
  view.querySelectorAll('[data-action^="add-"], [data-action^="edit-"]').forEach(b => {
    b.disabled = off;
    b.title = off ? 'Writes are disabled on the server' : '';
  });
}

function renderPayback(){
  const p = data.payback;
  const s = p.summary;
  const proj = s.projection;
  const ready = p.has_bills && p.has_costs;
  const card = el('paybackCard');
  card.classList.toggle('is-setup', !ready);

  const steps = el('paybackSteps');
  steps.hidden = ready;
  const kinds = new Set((data.costs?.costs || []).map(c => c.kind));
  steps.querySelector('[data-step="install"]').classList.toggle('done', kinds.has('install'));
  steps.querySelector('[data-step="subsidy"]').classList.toggle('done', kinds.has('subsidy'));
  steps.querySelector('[data-step="bills"]').classList.toggle('done', p.has_bills);

  swapText(el('paybackLabel'), s.paid_back ? 'Paid back' : 'Recovered');
  swapText(el('paybackRecovered'), p.has_bills ? moneyAuto(s.recovered_inr) : '–');
  swapText(el('paybackOf'), ready
    ? `of ${moneyAuto(s.net_cost_inr)}${s.recovered_pct !== null ? ` · ${s.recovered_pct}%` : ''}`
    : p.has_bills
      ? `saved by ${plural(s.bills_counted, 'bill')} · add the costs to see the payback`
      : p.has_costs ? `of ${moneyAuto(s.net_cost_inr)} · add a bill to start` : 'Add the costs and a bill to start');

  const pct = ready && s.recovered_pct !== null ? Math.max(0, Math.min(100, s.recovered_pct)) : 0;
  el('paybackFill').style.transform = `scaleX(${pct / 100})`;
  el('paybackBar').setAttribute('aria-valuenow', String(pct));

  swapText(el('paybackRemaining'), ready ? moneyAuto(Math.max(0, s.remaining_inr)) : '–');
  const date = el('paybackDate');
  if(s.paid_back){
    swapText(date, 'Done');
    date.title = '';
  }else if(ready && proj?.date){
    swapText(date, `${proj.rough ? '~' : ''}${fmtMonthYear(proj.date)}`);
    date.title = `Projected ${fmtDay(proj.date)}`;
  }else{
    swapText(date, '–');
    date.title = '';
  }
  swapText(el('paybackRate'), proj ? `${money(proj.per_day)}/day` : '–');

  const basis = el('paybackBasis');
  if(ready && proj){
    const span = fmtPeriod(proj.basis_from, proj.basis_to);
    basis.textContent = proj.rough
      ? `Rough: ${plural(proj.basis_bills, 'bill')} over ${proj.basis_days} days (${span}). Firms up after 12 months of bills.`
      : `Based on the last ${units(proj.basis_months)} bill months: ${plural(proj.basis_bills, 'bill')}, ${proj.basis_days} days (${span}).`;
    if(s.bills_without_savings) basis.textContent += ` ${plural(s.bills_without_savings, 'bill')} without a tariff left out.`;
    basis.hidden = false;
  }else{
    basis.hidden = true;
  }
}

function renderBank(){
  const p = data.payback;
  const has = p.has_bills;
  swapText(el('bankUnits'), has ? `${units(p.banked.units)} kWh` : '–');
  swapText(el('bankAsOf'), has ? `as of ${fmtDay(p.banked.as_of)}` : 'after the first bill');
  swapText(el('bankLapsed'), has ? `${units(p.banked.lapsed_total_kwh)} kWh` : '–');
  const vpk = p.value_per_kwh;
  swapText(el('bankValue'), vpk !== null ? `${cur()}${vpk.toFixed(2)}` : '–');
  const gen = p.per_bill.filter(b => b.saved_inr !== null).reduce((a, b) => a + Number(b.generation_kwh || 0), 0);
  swapText(el('bankValueSub'), vpk !== null
    ? `${moneyAuto(p.summary.recovered_inr)} saved ÷ ${units(gen)} kWh generated`
    : 'saved per generated kWh');
  const exp = el('bankExpiry');
  exp.hidden = !p.expiry;
  if(p.expiry) exp.textContent = `${units(p.expiry.units)} banked units expire on ${fmtDay(p.expiry.date)}.`;
}

function editButton(action, id, label, extraClass = ''){
  return `<button class="icon-btn${extraClass ? ' ' + extraClass : ''}" type="button" data-action="${action}" data-id="${id}" aria-label="${esc(label)}" title="Edit">`
    + '<svg viewBox="0 0 24 24" aria-hidden="true"><use href="#i-edit"/></svg></button>';
}

function cell(cls, label, body){
  return `<div class="bill-cell ${cls}"><span class="cell-label">${label}</span>${body}</div>`;
}

// Short names in the table, meter names on the cards (the other is display:none).
function unitsLine(i, x, g){
  const u = (v, short, long) => `<span><b>${units(v)}</b> <span class="u-table">${short}</span><span class="u-card">${long}</span></span>`;
  return `<span class="bill-units">${u(i, 'in', 'import')}${u(x, 'out', 'export')}${u(g, 'gen', 'generated')}</span>`;
}

function homeUse(h){
  return `<span class="bill-sub bill-home"><span>home use</span> <b>${units(h)}</b></span>`;
}

// Card-only bar: the whole (neutral) track is the bill without solar, the
// accent fill what was actually charged, so the unfilled rest is the saving.
// Sized from the saving, not the actual charge: a year total's actual also
// counts bills without a tariff, which have no "without solar" figure.
function savingsBar(saved, without){
  const s = Number(saved), w = Number(without);
  if(saved == null || without == null || !Number.isFinite(s) || !Number.isFinite(w) || w <= 0) return '';
  const paid = Math.min(100, Math.max(0, (1 - s / w) * 100));
  return `<div class="bill-bar${s < 0 ? ' over' : ''}" aria-hidden="true"><span style="width:${paid.toFixed(1)}%"></span></div>`;
}

function kwh(n){
  return `${units(n)}<span class="u-card"> kWh</span>`;
}

function billRow(b){
  const checks = b.checks || [];
  const period = fmtPeriod(b.period_start, b.period_end);
  const badge = checks.length
    ? ` <span class="tag warn" title="${esc(checks.map(c => c.message).join('\n'))}">Check</span>` : '';
  const sub = [`${b.days} days`, plural(b.months_covered, 'month'), b.invoice_no ? `#${esc(b.invoice_no)}` : null]
    .filter(Boolean).join(' · ');
  const notes = [
    ...checks.map(c => `<li class="warn">${esc(c.message)}</li>`),
    ...(b.info || []).map(m => `<li>${esc(m)}</li>`),
  ];
  const lapsed = Number(b.lapsed_kwh) > 0
    ? `<span class="bill-sub warn">${units(b.lapsed_kwh)} lapsed</span>` : '<span class="bill-sub">none lapsed</span>';
  // U+2011 (non-breaking hyphen): a narrow cell wraps before "one‑off", never inside it.
  const oneOff = Number(b.solar_cost_inr) ? `<span class="bill-sub">+ ${money(b.solar_cost_inr)} one\u2011off</span>` : '';
  const pdf = b.has_pdf
    ? `<a class="export-link" href="/api/bills/${b.id}/pdf" target="_blank" rel="noopener" data-action="view-pdf" data-id="${b.id}">PDF</a>` : '';
  return `<article class="bill-row" id="bill-${b.id}" aria-label="Bill ${esc(period)}">
    ${cell('cell-period', 'Period', `<strong class="bill-period">${esc(period)}${badge}</strong><span class="bill-sub">${sub}</span>`)}
    ${cell('cell-units', 'Units (kWh)', `${unitsLine(b.import_kwh, b.export_kwh, b.generation_kwh)}${homeUse(b.home_use_kwh)}`)}
    ${cell('cell-actual', 'Actual', `<span class="bill-num">${money(b.actual_energy_inr)}</span>${oneOff}`)}
    ${cell('cell-without', 'Without solar', `<span class="bill-num">${money(b.without_solar_inr)}</span>`)}
    ${cell('cell-saved', 'Saved', `<span class="bill-num accent${b.saved_inr == null ? ' none' : ''}">${money(b.saved_inr)}</span>`)}
    ${cell('cell-bank', 'Banked', `<span class="bill-num">${kwh(b.carry_forward_kwh)}</span>${lapsed}`)}
    <div class="bill-cell cell-actions">${pdf}${editButton('edit-bill', b.id, `Edit bill ${period}`)}</div>
    ${savingsBar(b.saved_inr, b.without_solar_inr)}
    ${notes.length ? `<ul class="bill-notes">${notes.join('')}</ul>` : ''}
  </article>`;
}

function fyTotalRow(y){
  const t = y.totals;
  const missing = t.bills_without_savings ? `<span class="bill-sub">${plural(t.bills_without_savings, 'bill')} without a tariff</span>` : '';
  return `<div class="bill-row fy-total">
    ${cell('cell-period', 'Year', `<strong class="bill-period">${esc(y.label)} total</strong><span class="bill-sub">${plural(t.bills, 'bill')}</span>`)}
    ${cell('cell-units', 'Units (kWh)', `${unitsLine(t.import_kwh, t.export_kwh, t.generation_kwh)}${homeUse(t.home_use_kwh)}`)}
    ${cell('cell-actual', 'Actual', `<span class="bill-num">${money(t.actual_energy_inr)}</span>`)}
    ${cell('cell-without', 'Without solar', `<span class="bill-num">${money(t.without_solar_inr)}</span>`)}
    ${cell('cell-saved', 'Saved', `<span class="bill-num accent${t.saved_inr == null ? ' none' : ''}">${money(t.saved_inr)}</span>${missing}`)}
    ${cell('cell-bank', 'Lapsed', `<span class="bill-num">${kwh(t.lapsed_kwh)}</span>`)}
    <div class="bill-cell cell-actions"></div>
    ${savingsBar(t.saved_inr, t.without_solar_inr)}
  </div>`;
}

// ---------- Ledger layout: grid of cards (default) or table ----------
// Phones always get the grid: the table's seven columns don't fit.
const LAYOUTS = ['grid', 'table'];
const LAYOUT_KEY = 'billsLayout';
const phoneQuery = matchMedia('(max-width: 620px)');
let ledgerLayout = loadPref(LAYOUT_KEY, LAYOUTS, 'grid');

function applyLayout(){
  el('billsLedger').classList.toggle('ledger-grid', ledgerLayout === 'grid' || phoneQuery.matches);
  el('ledgerLayout').querySelectorAll('button[data-layout]').forEach(b => {
    const on = b.dataset.layout === ledgerLayout;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', String(on));
  });
}

// The picked layout's icon plays once (CSS .play). The class comes off
// afterwards: left on, the animation would replay whenever the Bills view
// is shown again.
function playIcon(btn){
  if(prefersReducedMotion()) return;
  clearTimeout(btn._playTimer);
  btn.classList.remove('play');
  void btn.offsetWidth;                      // restart a run still in progress
  btn.classList.add('play');
  btn._playTimer = setTimeout(() => btn.classList.remove('play'), 700);
}

el('ledgerLayout').addEventListener('click', e => {
  const btn = e.target.closest('button[data-layout]');
  if(!btn || btn.dataset.layout === ledgerLayout) return;
  ledgerLayout = btn.dataset.layout;
  savePref(LAYOUT_KEY, ledgerLayout);
  applyLayout();
  playIcon(btn);
});
phoneQuery.addEventListener('change', applyLayout);
applyLayout();

function renderLedger(){
  const host = el('billsLedger');
  const { bills, years } = data.bills;
  if(!bills.length){
    host.innerHTML = '<p class="bills-empty">No bills yet. Add one to see what it saved against the same months without solar.</p>';
    return;
  }
  const byId = new Map(bills.map(b => [b.id, b]));
  host.innerHTML = `<div class="ledger-cols" aria-hidden="true"><span>Period</span><span>Units (kWh)</span><span>Actual</span><span>Without solar</span><span>Saved</span><span>Banked</span><span></span></div>`
    + years.map(y => `<section class="fy-group" aria-label="${esc(y.label)}">
        <h4 class="fy-label">${esc(y.label)}<span>${fmtDay(y.start, false)} – ${fmtDay(y.end)}</span></h4>
        ${y.bill_ids.map(id => billRow(byId.get(id))).join('')}
        ${fyTotalRow(y)}
      </section>`).join('');
}

function costDateText(c){
  if(c.date_source === 'entered') return fmtDay(c.date);
  if(!c.effective_date) return 'date not set';
  return `date not set, using ${fmtDay(c.effective_date)} (${esc(c.date_source)})`;
}

function renderCosts(){
  const host = el('costsList');
  const { costs, bill_costs, totals } = data.costs;
  if(!costs.length && !bill_costs.length){
    host.innerHTML = '<p class="bills-empty">No costs yet. Add the install cost and the subsidy received.</p>';
    return;
  }
  const kindTag = c => {
    const kind = COST_KIND_LABEL[c.kind] || c.kind;
    return kind.toLowerCase() === String(c.label).trim().toLowerCase() ? '' : ` <span class="tag">${esc(kind)}</span>`;
  };
  const rows = costs.map(c => `<div class="cost-row">
      <div class="cost-main"><span class="cost-label">${esc(c.label)}${kindTag(c)}</span><span class="cost-sub${c.date_source === 'entered' ? '' : ' muted'}">${costDateText(c)}${c.note ? ` · ${esc(c.note)}` : ''}</span></div>
      ${editButton('edit-cost', c.id, `Edit ${c.label}`, 'cost-action')}
      <span class="cost-amount">${moneyAuto(c.amount)}</span>
    </div>`);
  const billRows = bill_costs.map(c => `<div class="cost-row from-bill">
      <div class="cost-main"><span class="cost-label">${esc(c.label)} <span class="tag">On bill</span></span><button class="cost-link" type="button" data-action="show-bill" data-id="${c.bill_id}">Bill ${esc(fmtPeriod(c.period_start, c.period_end))}</button></div>
      <span class="cost-action" aria-hidden="true"></span>
      <span class="cost-amount">${moneyAuto(c.amount)}</span>
    </div>`);
  host.innerHTML = `<div class="cost-rows">${rows.concat(billRows).join('')}</div>
    <dl class="meta-list cost-totals">
      <div class="meta-row"><dt>Entered</dt><dd>${moneyAuto(totals.manual_inr)}</dd></div>
      <div class="meta-row"><dt>One-offs on bills</dt><dd>${moneyAuto(totals.bills_inr)}</dd></div>
      <div class="meta-row net"><dt>Net cost</dt><dd>${moneyAuto(totals.net_inr)}</dd></div>
    </dl>`;
}

function render(){
  renderPayback();
  renderBank();
  renderLedger();
  renderCosts();
  renderNotice();
}

function renderLoadError(message){
  const msg = `<p class="bills-empty warn">Couldn’t load: ${esc(message)}</p>`;
  if(!data){
    el('billsLedger').innerHTML = msg;
    el('costsList').innerHTML = msg;
  }
}

// ---------- Loading ----------
async function load(){
  const seq = ++loadSeq;
  view.setAttribute('aria-busy', 'true');
  try{
    const [bills, payback, costs] = await Promise.all([fetchBills(), fetchPayback(), fetchCosts()]);
    if(seq !== loadSeq) return;
    data = { bills, payback, costs };
    render();
  }catch(e){
    if(seq !== loadSeq) return;
    console.error('Failed to load bills', e);
    toast(`Couldn’t load bills: ${e.message}`, { kind: 'warn' });
    renderLoadError(e.message);
  }finally{
    if(seq === loadSeq) view.removeAttribute('aria-busy');
  }
}

window.addEventListener('viewchange', e => {
  if(e.detail === 'bills') load();
});
