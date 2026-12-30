"""
Bills & payback engine: pure functions, no I/O.

Models a WBSEDCL-style net-metering bill from a tariff schedule
(tariffs/wbsedcl.json) and derives, per bill, what the same period would
have cost without solar and therefore what the bill saved. On top of that:
banked-unit lapses at the 1 April reset, financial-year totals, the learned
value per generated kWh and the payback projection.

Every per-period value (slab widths, fixed charge, fixed subsidy, minimum
charge, meter rent) scales by the bill's `months_covered`, so quarterly,
monthly and odd transition bills (e.g. 1.5 months) share one code path.

Conventions:
  - Dates are local calendar dates, passed as datetime.date or
    "YYYY-MM-DD" strings.
  - Money is rupees, rounded half-up to the paisa per line, the way the
    bill prints it (`money`).
  - A bill is a dict with the `bills` table columns plus `items`, a list of
    {label, amount, kind} where kind is energy | solar_cost | other.
"""
import math
from datetime import date, timedelta
from decimal import Decimal, ROUND_HALF_UP
from typing import Optional

ITEM_KINDS = ("energy", "solar_cost", "other")
COST_KINDS = ("install", "subsidy", "fee", "repair", "other")

# Model vs bill energy charges may differ by rounding; beyond this the
# tariff (or the bill) has probably changed.
SELF_CHECK_TOLERANCE_INR = 1.0
# Meter units are whole numbers; anything closer than this is "equal".
UNIT_TOLERANCE_KWH = 0.5
# Bill months needed before the payback rate stops being labelled rough.
FULL_YEAR_MONTHS = 12
# Average month length, only used to sanity-check months_covered.
DAYS_PER_MONTH = 30.44

_SCHEDULE_NUMBERS = (
    "fixed_charge_per_kva_month",
    "fixed_subsidy_per_kva_month",
    "minimum_charge_per_kva_month",
    "meter_rent_per_month",
)


# ---------------------------------------------------------------------------
# Small helpers
# ---------------------------------------------------------------------------
def money(value) -> float:
    """Round rupees half-up to the paisa (float binary noise removed)."""
    return float(Decimal(repr(float(value))).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP))


def as_date(value) -> Optional[date]:
    if value is None or isinstance(value, date):
        return value
    return date.fromisoformat(str(value))


def period_days(bill) -> int:
    return (as_date(bill["period_end"]) - as_date(bill["period_start"])).days


def fy_start(value) -> date:
    """1 April that opens the financial year containing `value`."""
    d = as_date(value)
    return date(d.year if d.month >= 4 else d.year - 1, 4, 1)


def fy_label(value) -> str:
    start = fy_start(value).year
    return f"FY {start}-{(start + 1) % 100:02d}"


def crosses_fy_start(prev_end, end) -> bool:
    """True when a 1 April falls after `prev_end` and on or before `end`."""
    return fy_start(end) > as_date(prev_end)


# ---------------------------------------------------------------------------
# Tariff schedules
# ---------------------------------------------------------------------------
def _validate_slabs(slabs, where: str) -> list:
    if not isinstance(slabs, list) or not slabs:
        raise ValueError(f"{where}: must be a non-empty list")
    out, prev = [], 0.0
    for i, slab in enumerate(slabs):
        if not isinstance(slab, dict):
            raise ValueError(f"{where}[{i}]: must be an object")
        rate = slab.get("rate")
        if isinstance(rate, bool) or not isinstance(rate, (int, float)) or rate < 0:
            raise ValueError(f"{where}[{i}]: rate must be a number >= 0")
        upto = slab.get("upto")
        last = i == len(slabs) - 1
        if upto is None:
            if not last:
                raise ValueError(f"{where}[{i}]: only the last slab may be open (upto null)")
        else:
            if isinstance(upto, bool) or not isinstance(upto, (int, float)) or upto <= prev:
                raise ValueError(f"{where}[{i}]: upto must increase")
            if last:
                raise ValueError(f"{where}: the last slab must be open (upto null)")
            prev = float(upto)
        out.append({"upto": None if upto is None else float(upto), "rate": float(rate)})
    return out


def validate_schedule(raw) -> dict:
    """Normalize one tariff schedule; ValueError says what is wrong."""
    if not isinstance(raw, dict):
        raise ValueError("schedule must be an object")
    cls = raw.get("tariff_class")
    if not isinstance(cls, str) or not cls.strip():
        raise ValueError("tariff_class is required")
    where = cls.strip()
    try:
        eff = as_date(raw.get("effective_from")).isoformat()
    except (TypeError, ValueError, AttributeError):
        raise ValueError(f"{where}: effective_from must be YYYY-MM-DD")
    out = dict(raw)
    out["tariff_class"] = where
    out["effective_from"] = eff
    out["energy_slabs"] = _validate_slabs(raw.get("energy_slabs"), f"{where} energy_slabs")
    out["subsidy_slabs"] = _validate_slabs(raw.get("subsidy_slabs"), f"{where} subsidy_slabs")
    for key in _SCHEDULE_NUMBERS:
        val = raw.get(key)
        if isinstance(val, bool) or not isinstance(val, (int, float)) or val < 0:
            raise ValueError(f"{where}: {key} must be a number >= 0")
        out[key] = float(val)
    return out


def normalize_class(tariff_class) -> str:
    return "".join(str(tariff_class or "").split()).upper()


def pick_tariff(schedules: list, tariff_class, on_date) -> Optional[dict]:
    """
    The schedule for `tariff_class` with the latest effective_from on or
    before `on_date` (the bill's period end), or None.
    """
    want = normalize_class(tariff_class)
    day = as_date(on_date).isoformat()
    best = None
    for s in schedules:
        if normalize_class(s["tariff_class"]) != want or s["effective_from"] > day:
            continue
        if best is None or s["effective_from"] > best["effective_from"]:
            best = s
    return best


# ---------------------------------------------------------------------------
# Bill model
# ---------------------------------------------------------------------------
def slab_charge(units: float, slabs: list, months: float) -> float:
    """Telescopic charge: each monthly slab width is multiplied by `months`."""
    total, lo = 0.0, 0.0
    for slab in slabs:
        hi = math.inf if slab["upto"] is None else slab["upto"] * months
        if units > lo:
            total += (min(units, hi) - lo) * slab["rate"]
        if units <= hi:
            break
        lo = hi
    return total


def model_breakdown(units: float, months: float, kva: float, tariff: dict) -> dict:
    """
    One modelled bill: energy (telescopic) + fixed charge, floored at the
    minimum charge, minus the state subsidy (energy slabs + fixed part),
    plus meter rent.
    """
    units = max(float(units), 0.0)
    energy = money(slab_charge(units, tariff["energy_slabs"], months))
    fixed = money(tariff["fixed_charge_per_kva_month"] * kva * months)
    minimum = money(tariff["minimum_charge_per_kva_month"] * kva * months)
    minimum_applied = energy + fixed < minimum
    supply = minimum if minimum_applied else money(energy + fixed)
    energy_subsidy = money(slab_charge(units, tariff["subsidy_slabs"], months))
    fixed_subsidy = money(tariff["fixed_subsidy_per_kva_month"] * kva * months)
    meter_rent = money(tariff["meter_rent_per_month"] * months)
    return {
        "units": units,
        "months": months,
        "energy": energy,
        "fixed": fixed,
        "minimum": minimum,
        "minimum_applied": minimum_applied,
        "subsidy": money(energy_subsidy + fixed_subsidy),
        "meter_rent": meter_rent,
        "total": money(supply - energy_subsidy - fixed_subsidy + meter_rent),
    }


def model_bill(units: float, months: float, kva: float, tariff: dict) -> float:
    return model_breakdown(units, months, kva, tariff)["total"]


def home_use(bill) -> float:
    """What the house consumed: import + generation - export."""
    return float(bill["import_kwh"]) + float(bill["generation_kwh"]) - float(bill["export_kwh"])


def items_total(bill, kind: str) -> float:
    return money(sum(float(i["amount"]) for i in bill.get("items") or [] if i["kind"] == kind))


def bill_savings(bill, tariff: Optional[dict]) -> Optional[float]:
    """Model(home use) minus the bill's actual energy-related charges."""
    if tariff is None:
        return None
    without = model_bill(home_use(bill), bill["months_covered"], bill["connected_load_kva"], tariff)
    return money(without - items_total(bill, "energy"))


def _fmt(n) -> str:
    return f"{n:,.2f}"


def _units(n) -> str:
    return f"{n:g}"


def evaluate_bill(bill, tariff: Optional[dict]) -> dict:
    """
    Computed view of one bill: home use, actual / without-solar / saved,
    the self-check against the bill's own energy charges and data checks.
    Each check is {code, message}; any check means "look at this bill".
    """
    months = float(bill["months_covered"])
    kva = float(bill["connected_load_kva"])
    use = home_use(bill)
    actual = items_total(bill, "energy")
    out = {
        "home_use_kwh": round(use, 2),
        "actual_energy_inr": actual,
        "solar_cost_inr": items_total(bill, "solar_cost"),
        "other_inr": items_total(bill, "other"),
        "days": period_days(bill),
        "fy": fy_start(bill["period_end"]).year,
        "fy_label": fy_label(bill["period_end"]),
        "without_solar_inr": None,
        "saved_inr": None,
        "model_inr": None,
        "self_check_ok": None,
    }
    checks = []

    if tariff is None:
        checks.append({"code": "no_tariff", "message": f"No tariff for {bill['tariff_class']}"})
    else:
        without = model_bill(use, months, kva, tariff)
        model = model_bill(bill["billable_kwh"], months, kva, tariff)
        out["without_solar_inr"] = without
        out["saved_inr"] = money(without - actual)
        out["model_inr"] = model
        out["self_check_ok"] = abs(model - actual) <= SELF_CHECK_TOLERANCE_INR
        if not out["self_check_ok"]:
            checks.append({
                "code": "self_check",
                "message": (
                    f"Tariff may have changed: the model gives {_fmt(model)}, "
                    f"the bill's energy charges are {_fmt(actual)}"
                ),
            })

    if use < 0:
        checks.append({"code": "home_use", "message": "Home use is negative: check import, export and generation"})

    net = float(bill["import_kwh"]) - float(bill["export_kwh"]) - float(bill.get("carried_in_kwh") or 0)
    if (abs(max(net, 0.0) - float(bill["billable_kwh"])) > UNIT_TOLERANCE_KWH
            or abs(max(-net, 0.0) - float(bill.get("carry_forward_kwh") or 0)) > UNIT_TOLERANCE_KWH):
        checks.append({
            "code": "units",
            "message": "Import − export − carried in doesn't match billable and carry forward",
        })

    items = bill.get("items") or []
    if not any(i["kind"] == "energy" for i in items):
        checks.append({"code": "no_energy_items", "message": "No energy charges entered"})
    gross = bill.get("gross_amount")
    if gross is not None and items:
        total = money(sum(float(i["amount"]) for i in items))
        if abs(total - float(gross)) > 0.01:
            checks.append({
                "code": "gross",
                "message": f"Line items add up to {_fmt(total)}, gross amount is {_fmt(float(gross))}",
            })

    expected_months = out["days"] / DAYS_PER_MONTH
    if abs(expected_months - months) > 0.6:
        checks.append({
            "code": "months",
            "message": f"{_units(months)} bill months for a {out['days']}-day period",
        })

    out["checks"] = checks
    return out


# ---------------------------------------------------------------------------
# Banked units (1 April reset)
# ---------------------------------------------------------------------------
def lapsed_units(prev_bill, bill) -> tuple:
    """
    (lapsed_kwh, note) for `bill` given the bill before it. Banked units are
    reset on 1 April. On the first bill of a new financial year, units the
    previous bill banked but this bill didn't carry in are lapsed. Carried
    in after all: nothing lapses and the bill gets a note. Within a year a
    carried-in figure that differs from the previous carry forward also
    gets a note.
    """
    if prev_bill is None:
        return 0.0, None
    banked = float(prev_bill.get("carry_forward_kwh") or 0)
    carried = float(bill.get("carried_in_kwh") or 0)
    if crosses_fy_start(prev_bill["period_end"], bill["period_end"]):
        if banked <= UNIT_TOLERANCE_KWH:
            return 0.0, None
        if carried <= UNIT_TOLERANCE_KWH:
            return banked, None
        lapsed = max(banked - carried, 0.0)
        if lapsed > UNIT_TOLERANCE_KWH:
            return lapsed, (
                f"{_units(carried)} of {_units(banked)} banked units were carried "
                "into the new financial year"
            )
        return 0.0, (
            f"{_units(carried)} banked units were carried into the new financial "
            "year, so nothing lapsed"
        )
    if abs(carried - banked) > UNIT_TOLERANCE_KWH:
        return 0.0, (
            f"Carried in {_units(carried)} units, but the previous bill banked "
            f"{_units(banked)}"
        )
    return 0.0, None


def default_carried_in(prev_bill, period_end) -> float:
    """Manual entry default: 0 on the first bill after 1 April, else the previous carry forward."""
    if prev_bill is None or crosses_fy_start(prev_bill["period_end"], period_end):
        return 0.0
    return float(prev_bill.get("carry_forward_kwh") or 0)


def previous_bill(bills: list, period_start, exclude_id=None):
    """The latest bill ending on or before `period_start`."""
    start = as_date(period_start)
    best = None
    for b in bills:
        if exclude_id is not None and b.get("id") == exclude_id:
            continue
        end = as_date(b["period_end"])
        if end <= start and (best is None or end > as_date(best["period_end"])):
            best = b
    return best


def lapse_pass(bills: list) -> list:
    """[(lapsed_kwh, note)] for bills sorted oldest first."""
    out, prev = [], None
    for b in bills:
        out.append(lapsed_units(prev, b))
        prev = b
    return out


def banked_expiry(latest_bill, today) -> Optional[dict]:
    """January-March reminder: the latest bill's banked units lapse on 31 March."""
    if latest_bill is None:
        return None
    today = as_date(today)
    units = float(latest_bill.get("carry_forward_kwh") or 0)
    if today.month > 3 or units <= UNIT_TOLERANCE_KWH:
        return None
    if fy_start(latest_bill["period_end"]) != fy_start(today):
        return None
    return {"units": units, "date": date(today.year, 3, 31).isoformat()}


# ---------------------------------------------------------------------------
# Totals, learned value, payback
# ---------------------------------------------------------------------------
def group_by_fy(evaluated: list) -> list:
    """
    Financial-year groups, newest first, each with its bills (newest first)
    and totals. `evaluated` entries are bill dicts merged with
    evaluate_bill() output.
    """
    groups: dict = {}
    for b in evaluated:
        groups.setdefault(b["fy"], []).append(b)
    out = []
    for fy in sorted(groups, reverse=True):
        rows = sorted(groups[fy], key=lambda b: b["period_end"], reverse=True)
        with_savings = [b for b in rows if b["saved_inr"] is not None]

        def total(key, rows=rows):
            return round(sum(float(b[key] or 0) for b in rows), 2)

        out.append({
            "fy": fy,
            "label": fy_label(date(fy, 4, 1)),
            "start": date(fy, 4, 1).isoformat(),
            "end": date(fy + 1, 3, 31).isoformat(),
            "bill_ids": [b["id"] for b in rows],
            "totals": {
                "bills": len(rows),
                "import_kwh": total("import_kwh"),
                "export_kwh": total("export_kwh"),
                "generation_kwh": total("generation_kwh"),
                "home_use_kwh": total("home_use_kwh"),
                "lapsed_kwh": total("lapsed_kwh"),
                "actual_energy_inr": money(sum(b["actual_energy_inr"] for b in rows)),
                "without_solar_inr": (
                    money(sum(b["without_solar_inr"] for b in with_savings)) if with_savings else None
                ),
                "saved_inr": money(sum(b["saved_inr"] for b in with_savings)) if with_savings else None,
                "bills_without_savings": len(rows) - len(with_savings),
            },
        })
    return out


def value_per_kwh(evaluated: list) -> Optional[float]:
    """Rupees saved per generation-meter kWh across bills with savings."""
    rows = [b for b in evaluated if b["saved_inr"] is not None and float(b["generation_kwh"] or 0) > 0]
    kwh = sum(float(b["generation_kwh"]) for b in rows)
    if kwh <= 0:
        return None
    return sum(b["saved_inr"] for b in rows) / kwh


def projection_window(evaluated: list) -> list:
    """Newest bills with savings until they cover a full year of bill months."""
    rows = sorted(
        (b for b in evaluated if b["saved_inr"] is not None),
        key=lambda b: b["period_end"], reverse=True,
    )
    window, months = [], 0.0
    for b in rows:
        if months >= FULL_YEAR_MONTHS:
            break
        window.append(b)
        months += float(b["months_covered"])
    return window


def payback_summary(evaluated: list, manual_costs_total: float) -> dict:
    """
    Net cost = manual cost entries + one-off solar charges on bills.
    Recovered = sum of per-bill savings. The projected date extends the
    savings rate (per day) of the last 12 bill months (all bills if fewer)
    from the newest bill's period end; it is rough until 12 months exist.
    """
    with_savings = [b for b in evaluated if b["saved_inr"] is not None]
    bill_costs = money(sum(b["solar_cost_inr"] for b in evaluated))
    net_cost = money(float(manual_costs_total) + bill_costs)
    recovered = money(sum(b["saved_inr"] for b in with_savings))
    remaining = money(net_cost - recovered)
    total_months = sum(float(b["months_covered"]) for b in with_savings)

    projection = None
    window = projection_window(evaluated)
    if window:
        days = sum(period_days(b) for b in window)
        saved = sum(b["saved_inr"] for b in window)
        per_day = saved / days if days > 0 else 0.0
        anchor = as_date(window[0]["period_end"])
        projection = {
            "per_day": round(per_day, 2),
            "basis_bills": len(window),
            "basis_days": days,
            "basis_months": round(sum(float(b["months_covered"]) for b in window), 2),
            "basis_from": min(b["period_start"] for b in window),
            "basis_to": anchor.isoformat(),
            "rough": total_months < FULL_YEAR_MONTHS,
            "days_left": None,
            "date": None,
        }
        if net_cost > 0 and remaining > 0 and per_day > 0:
            days_left = math.ceil(remaining / per_day)
            projection["days_left"] = days_left
            projection["date"] = (anchor + timedelta(days=days_left)).isoformat()

    return {
        "manual_costs_inr": money(manual_costs_total),
        "bill_costs_inr": bill_costs,
        "net_cost_inr": net_cost,
        "recovered_inr": recovered,
        "remaining_inr": remaining,
        "recovered_pct": round(recovered / net_cost * 100, 1) if net_cost > 0 else None,
        "paid_back": net_cost > 0 and remaining <= 0,
        "bills_counted": len(with_savings),
        "bills_without_savings": len(evaluated) - len(with_savings),
        "bill_months": round(total_months, 2),
        "projection": projection,
    }


def default_cost_date(first_reading_day, first_bill_start) -> dict:
    """
    Date used for a cost entry without one: the first inverter reading or
    the first bill's start, whichever is earlier.
    """
    candidates = [
        (as_date(d), source)
        for d, source in ((first_reading_day, "first inverter reading"), (first_bill_start, "first bill"))
        if d
    ]
    if not candidates:
        return {"date": None, "source": None}
    d, source = min(candidates, key=lambda c: c[0])
    return {"date": d.isoformat(), "source": source}
