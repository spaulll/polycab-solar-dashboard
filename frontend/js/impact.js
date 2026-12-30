// Savings & Impact sidebar panel: rupee savings and CO2 avoided, derived
// server-side in the `impact` block of /api/generation/summary. Same fetch
// lifecycle as the KPI strip: once on load, refreshed on the daily-summary
// cadence (day mode only) and on wake_up -- the wiring lives in main.js --
// plus after every Bills write.
//
// Two modes:
//   - No bills yet: lifetime follows the inverter's e_total counter and
//     month/year the stored day buckets, all x the flat tariff ("Estimate").
//   - With bills (impact.bills): lifetime = per-bill savings + generation
//     since the last bill x the value per kWh learned from the bills;
//     month/year use the same value. The slab bill-offset row gives way to
//     the payback row.

import { fetchGenerationSummary } from './api.js';
import { fmtEnergy, fmtMoney, fmtCO2 } from './format.js';
import { swapText } from './motion.js';

const el = id => document.getElementById(id);
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// "2026-12-26" -> "26 Dec" (local calendar day, never parsed as UTC).
function shortDay(iso){
  const [, m, d] = String(iso).split('-').map(Number);
  return `${d} ${MONTHS[m - 1]}`;
}

function monthYear(iso){
  const [y, m] = String(iso).split('-').map(Number);
  return `${MONTHS[m - 1]} ${y}`;
}

function renderBillBased(impact, b){
  const cur = impact.currency || '';
  const rate = `${cur}${Number(b.value_per_kwh).toFixed(2)}/kWh`;
  swapText(el('impactMode'), 'From bills');
  swapText(el('impactLifetime'), fmtMoney(b.lifetime_inr, cur));
  swapText(el('impactBasis'),
    `${b.count} bill${b.count === 1 ? '' : 's'} + estimate since ${shortDay(b.last_bill_end)} @ ${rate}`);
  el('impactPrimary').title =
    `What ${b.count} bill${b.count === 1 ? '' : 's'} actually saved against the same months ` +
    `without solar, plus generation since ${shortDay(b.last_bill_end)} × ${rate} ` +
    '(rupees saved per generation-meter kWh across your bills).';
  swapText(el('impactMonth'), fmtMoney(b.this_month_inr, cur));
  swapText(el('impactYear'), fmtMoney(b.this_year_inr, cur));

  el('billRow').hidden = true;
  el('paybackRow').hidden = false;
  const p = b.payback;
  const link = el('impactPayback');
  let text;
  if(!p.has_costs) text = 'add the costs';
  else if(p.paid_back) text = 'paid back';
  else{
    const when = p.date ? `${p.rough ? '~' : ''}${monthYear(p.date)}` : null;
    text = [p.recovered_pct !== null ? `${p.recovered_pct}%` : null, when].filter(Boolean).join(' · ') || '–';
  }
  swapText(link, text);
  link.title = p.has_costs
    ? `${fmtMoney(p.recovered_inr, cur)} of ${fmtMoney(p.net_cost_inr, cur)} recovered` +
      (p.date ? `; projected ${p.rough ? '(rough) ' : ''}${monthYear(p.date)}` : '') + '. Open Bills for details.'
    : 'Add the install cost and subsidy in Bills to see the payback.';
}

function render(summary){
  const impact = summary?.impact;
  const panel = el('impactPanel');
  // No tariff configured: hide the whole panel rather than imply ₹0 saved.
  if(!impact || impact.enabled !== true){
    panel.hidden = true;
    return;
  }
  panel.hidden = false;

  if(impact.bills){
    renderBillBased(impact, impact.bills);
    renderCO2(impact);
    return;
  }

  const cur = impact.currency || '';
  swapText(el('impactMode'), 'Estimate');
  el('paybackRow').hidden = true;
  swapText(el('impactLifetime'), fmtMoney(impact.lifetime_inr, cur));

  // Basis line under the primary figure: what was generated and at which
  // rate -- savings are always kWh x current tariff, never stored history.
  const kwh = fmtEnergy(impact.lifetime_kwh);
  swapText(el('impactBasis'),
    (kwh ? `${kwh[0]} ${kwh[1]} generated` : 'lifetime') +
    ` · @ ${cur}${Number(impact.tariff)}/kWh`);
  el('impactPrimary').title =
    'Figures are estimated from generated energy × the current flat tariff ' +
    `(${cur}${Number(impact.tariff)}/kWh). Changing the tariff recomputes ` +
    'every figure — past rates are not stored.';

  swapText(el('impactMonth'), fmtMoney(impact.this_month_inr, cur));
  swapText(el('impactYear'), fmtMoney(impact.this_year_inr, cur));

  // Slab bill estimate for this month's kWh (telescopic engine when
  // configured, else flat). Tooltip states rates are user-configured.
  const bill = impact.bill_estimate;
  const billRow = el('billRow');
  if(bill && bill.rs !== null && bill.rs !== undefined && bill.kwh !== null){
    if(billRow) billRow.hidden = false;
    const mode = bill.using_slabs ? '@ slabs' : '@ flat';
    swapText(el('impactBill'), `${fmtMoney(bill.rs, cur)} (${Number(bill.kwh).toFixed(1)} kWh ${mode})`);
    el('impactBill').title =
      'Estimated bill offset for this month’s generation, from the ' +
      'TARIFF_SLABS energy rates in .env (or the flat tariff). Use the slabs ' +
      'for the tariff class printed on your bill; fixed charge, meter rent, ' +
      'MVCA and the state subsidy are not included.';
  }else{
    if(billRow) billRow.hidden = true;
  }

  renderCO2(impact);
}

function renderCO2(impact){
  const co2 = fmtCO2(impact.lifetime_co2_kg);
  swapText(el('impactCO2'), co2 ? `${co2[0]} ${co2[1]}` : '–');
}

async function loadImpact(){
  try{
    render(await fetchGenerationSummary());
  }catch(e){
    console.error('Failed to load savings & impact', e);
  }
}

export { loadImpact };
