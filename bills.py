"""
Bills & payback service: input validation, tariff loading and the payloads
behind /api/bills, /api/costs and /api/payback, plus the bill-based block of
the Savings & Impact panel (/api/generation/summary -> impact.bills).

The savings math is in billing.py (pure) and every SQL statement in
database.py. Inverter data is used here only for the "since the last bill"
estimate (generation after the newest bill x the learned value per kWh)
and the default cost date.
"""
import hashlib
import json
import math
import os
import re
import threading
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Any, Optional

import bill_pdf
import billing
import config
import database

TARIFF_FILE = Path(__file__).resolve().parent / "tariffs" / "wbsedcl.json"

MAX_UNITS = 1_000_000
MAX_AMOUNT = 100_000_000
MAX_ITEMS = 40
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


class BillsError(Exception):
    """A rejected request: `status` is the HTTP code, `message` is user-facing."""

    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


def writes_enabled() -> bool:
    return bool(config.WRITE_TOKEN)


def today_local() -> date:
    return datetime.now(database._local_tz()).date()


# ---------------------------------------------------------------------------
# Tariff file (cached, reloaded when the file changes)
# ---------------------------------------------------------------------------
_tariff_lock = threading.Lock()
_tariff_cache: dict = {"mtime": None, "schedules": [], "error": None}


def load_tariffs() -> tuple[list, Optional[str]]:
    """(schedules, error). A broken file yields no schedules plus the reason."""
    try:
        mtime = TARIFF_FILE.stat().st_mtime_ns
    except OSError:
        return [], f"Tariff file {TARIFF_FILE.name} is missing"
    with _tariff_lock:
        if _tariff_cache["mtime"] != mtime:
            try:
                raw = json.loads(TARIFF_FILE.read_text(encoding="utf-8"))
                schedules = [billing.validate_schedule(s) for s in raw["schedules"]]
                error = None
            except (OSError, ValueError, KeyError, TypeError) as e:
                schedules, error = [], f"Tariff file {TARIFF_FILE.name} is invalid: {e}"
                print(f"[BILLS] {error}")
            _tariff_cache.update(mtime=mtime, schedules=schedules, error=error)
        return _tariff_cache["schedules"], _tariff_cache["error"]


def _bill_tariff(bill: dict, schedules: list) -> tuple[Optional[dict], Optional[str]]:
    """The bill's frozen snapshot, else a live pick from the file (bill saved before its class existed)."""
    if bill.get("tariff_snapshot"):
        try:
            return json.loads(bill["tariff_snapshot"]), "snapshot"
        except ValueError:
            pass
    tariff = billing.pick_tariff(schedules, bill["tariff_class"], bill["period_end"])
    return tariff, ("file" if tariff else None)


# ---------------------------------------------------------------------------
# Field validation
# ---------------------------------------------------------------------------
def _blank(v) -> bool:
    return v is None or (isinstance(v, str) and not v.strip())


def _text(p: dict, key: str, label: str, max_len: int, required: bool = False) -> Optional[str]:
    v = p.get(key)
    if _blank(v):
        if required:
            raise BillsError(400, f"{label} is required")
        return None
    if not isinstance(v, str):
        raise BillsError(400, f"{label} must be text")
    v = " ".join(v.split()) if max_len <= 80 else v.strip()
    if len(v) > max_len:
        raise BillsError(400, f"{label} is too long (max {max_len} characters)")
    return v


def _date(p: dict, key: str, label: str, required: bool = False) -> Optional[str]:
    v = p.get(key)
    if _blank(v):
        if required:
            raise BillsError(400, f"{label} is required")
        return None
    if not isinstance(v, str) or not _DATE_RE.match(v.strip()):
        raise BillsError(400, f"{label} must be a date (YYYY-MM-DD)")
    try:
        d = date.fromisoformat(v.strip())
    except ValueError:
        raise BillsError(400, f"{label} is not a real date")
    if d.year < 2000:
        raise BillsError(400, f"{label} is too far in the past")
    if d > today_local() + timedelta(days=1):
        raise BillsError(400, f"{label} can't be in the future")
    return d.isoformat()


def _number(p: dict, key: str, label: str, required: bool = False,
            minimum: Optional[float] = None, positive: bool = False,
            maximum: float = MAX_AMOUNT) -> Optional[float]:
    v = p.get(key)
    if _blank(v):
        if required:
            raise BillsError(400, f"{label} is required")
        return None
    if isinstance(v, str):
        try:
            v = float(v.strip().replace(",", ""))
        except ValueError:
            raise BillsError(400, f"{label} must be a number")
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v):
        raise BillsError(400, f"{label} must be a number")
    v = float(v)
    if positive and v <= 0:
        raise BillsError(400, f"{label} must be more than 0")
    if minimum is not None and v < minimum:
        raise BillsError(400, f"{label} can't be negative" if minimum == 0 else f"{label} must be at least {minimum:g}")
    if abs(v) > maximum:
        raise BillsError(400, f"{label} is too large")
    return v


def _units(p: dict, key: str, label: str, required: bool = True) -> Optional[float]:
    return _number(p, key, label, required=required, minimum=0, maximum=MAX_UNITS)


def validate_bill(payload: Any) -> tuple[dict, list]:
    """(row, items) from a create/edit payload; BillsError(400) on bad input."""
    if not isinstance(payload, dict):
        raise BillsError(400, "Expected a JSON object with the bill fields")
    p = payload
    row = {
        "invoice_no": _text(p, "invoice_no", "Invoice number", 40),
        "period_start": _date(p, "period_start", "Period start", required=True),
        "period_end": _date(p, "period_end", "Period end", required=True),
        "bill_date": _date(p, "bill_date", "Bill date"),
        "months_covered": _number(p, "months_covered", "Bill months", required=True, positive=True, maximum=12),
        "tariff_class": _text(p, "tariff_class", "Tariff class", 32, required=True),
        "connected_load_kva": _number(p, "connected_load_kva", "Connected load", required=True,
                                      positive=True, maximum=1000),
        "import_kwh": _units(p, "import_kwh", "Import units"),
        "export_kwh": _units(p, "export_kwh", "Export units"),
        "carried_in_kwh": _units(p, "carried_in_kwh", "Carried-in units", required=False),
        "generation_kwh": _units(p, "generation_kwh", "Generation meter units"),
        "billable_kwh": _units(p, "billable_kwh", "Billable units"),
        "carry_forward_kwh": _units(p, "carry_forward_kwh", "Carry-forward units", required=False) or 0.0,
        "gross_amount": _number(p, "gross_amount", "Gross amount"),
        "amount_paid": _number(p, "amount_paid", "Amount paid", minimum=0),
        "paid_date": _date(p, "paid_date", "Paid date"),
        "notes": _text(p, "notes", "Notes", 1000),
    }
    if row["period_end"] <= row["period_start"]:
        raise BillsError(400, "Period end must be after the period start")

    raw_items = p.get("items")
    if raw_items is None:
        raw_items = []
    if not isinstance(raw_items, list):
        raise BillsError(400, "Charges must be a list")
    if len(raw_items) > MAX_ITEMS:
        raise BillsError(400, f"Too many charges (max {MAX_ITEMS})")
    items = []
    for n, it in enumerate(raw_items, start=1):
        if not isinstance(it, dict):
            raise BillsError(400, f"Charge {n} must be an object")
        kind = it.get("kind")
        if kind not in billing.ITEM_KINDS:
            raise BillsError(400, f"Charge {n}: type must be one of {', '.join(billing.ITEM_KINDS)}")
        items.append({
            "label": _text(it, "label", f"Charge {n} label", 80, required=True),
            "amount": _number(it, "amount", f"Charge {n} amount", required=True),
            "kind": kind,
        })
    return row, items


_COST_SIGN = {
    "install": (1, "An install cost must be more than 0"),
    "fee": (1, "A fee must be more than 0"),
    "repair": (1, "A repair cost must be more than 0"),
    "subsidy": (-1, "A subsidy reduces the cost, so enter it as a negative amount"),
}


def validate_cost(payload: Any) -> dict:
    if not isinstance(payload, dict):
        raise BillsError(400, "Expected a JSON object with the cost fields")
    kind = payload.get("kind")
    if kind not in billing.COST_KINDS:
        raise BillsError(400, f"Type must be one of {', '.join(billing.COST_KINDS)}")
    row = {
        "date": _date(payload, "date", "Date"),
        "label": _text(payload, "label", "Label", 80, required=True),
        "amount": _number(payload, "amount", "Amount", required=True),
        "kind": kind,
        "note": _text(payload, "note", "Note", 500),
    }
    if row["amount"] == 0:
        raise BillsError(400, "Amount can't be 0")
    sign, message = _COST_SIGN.get(kind, (0, ""))
    if sign and (row["amount"] > 0) != (sign > 0):
        raise BillsError(400, message)
    return row


# ---------------------------------------------------------------------------
# Evaluated views
# ---------------------------------------------------------------------------
def _period_text(b: dict) -> str:
    return f"{b['period_start']} – {b['period_end']}"


def _evaluate(rows: list) -> list[dict]:
    """Bills (oldest first) merged with their computed savings and checks."""
    schedules, _ = load_tariffs()
    out, prev = [], None
    for b, (_lapsed, note) in zip(rows, billing.lapse_pass(rows)):
        tariff, source = _bill_tariff(b, schedules)
        ev = billing.evaluate_bill(b, tariff)
        info = []
        if note:
            # Across 1 April the note explains a carried-in surprise; within
            # a year it means the carried-in figure looks wrong.
            if prev is not None and billing.crosses_fy_start(prev["period_end"], b["period_end"]):
                info.append(note)
            else:
                ev["checks"].append({"code": "carried_in", "message": note})
        ev["info"] = info
        ev["tariff"] = {
            "class": b["tariff_class"],
            "found": tariff is not None,
            "source": source,
            "name": tariff.get("name") if tariff else None,
            "effective_from": tariff.get("effective_from") if tariff else None,
        }
        out.append({**b, **ev})
        prev = b
    return out


_PUBLIC_BILL_FIELDS = (
    "id", "invoice_no", "period_start", "period_end", "bill_date", "months_covered",
    "tariff_class", "connected_load_kva", "import_kwh", "export_kwh", "carried_in_kwh",
    "generation_kwh", "billable_kwh", "carry_forward_kwh", "lapsed_kwh", "gross_amount",
    "amount_paid", "paid_date", "notes", "created_at", "updated_at", "items",
    "home_use_kwh", "actual_energy_inr", "without_solar_inr", "saved_inr", "model_inr",
    "self_check_ok", "solar_cost_inr", "other_inr", "days", "fy", "fy_label",
    "checks", "info", "tariff",
)


def _public(b: dict) -> dict:
    out = {k: b.get(k) for k in _PUBLIC_BILL_FIELDS}
    out["has_pdf"] = bool(b.get("pdf_file"))
    return out


def _base() -> dict:
    return {"currency": config.CURRENCY_SYMBOL, "writes_enabled": writes_enabled()}


def list_bills() -> dict:
    evals = _evaluate(database.get_bills())
    _, tariff_error = load_tariffs()
    return {
        **_base(),
        "tariff_error": tariff_error,
        "bills": [_public(b) for b in reversed(evals)],
        "years": billing.group_by_fy(evals),
    }


def get_bill(bill_id: int) -> dict:
    for b in _evaluate(database.get_bills()):
        if b["id"] == bill_id:
            return _public(b)
    raise BillsError(404, "Bill not found")


# ---------------------------------------------------------------------------
# Bill writes
# ---------------------------------------------------------------------------
def _prepare(bill_id: Optional[int], row: dict, items: list, carried_in_given: bool,
             pdf: Optional["_PdfUpload"] = None, files: Optional[dict] = None):
    """
    The save_bill() callback. `files` collects the PDF file move to do once
    the transaction has committed: {"old": stored name, "new": target name}.
    """
    files = {} if files is None else files

    def prepare(existing: list) -> tuple[dict, list]:
        current = next((b for b in existing if b["id"] == bill_id), None)
        others = [b for b in existing if b["id"] != bill_id]
        if pdf is not None:
            for b in others:
                if b.get("pdf_sha256") == pdf.sha256:
                    raise BillsError(409, f"This PDF is already saved with the bill for {_period_text(b)}")
        if row["invoice_no"]:
            for b in others:
                if (b["invoice_no"] or "").lower() == row["invoice_no"].lower():
                    raise BillsError(409, f"Invoice {row['invoice_no']} is already saved ({_period_text(b)})")
        for b in others:
            if row["period_start"] < b["period_end"] and row["period_end"] > b["period_start"]:
                raise BillsError(409, f"This period overlaps the saved bill for {_period_text(b)}")
        if not carried_in_given:
            prev = billing.previous_bill(others, row["period_start"])
            row["carried_in_kwh"] = billing.default_carried_in(prev, row["period_end"])
        # Freeze the tariff on first save; re-pick only when what selects it
        # (class or period end) changes, so later revisions of the tariff
        # file never rewrite past savings.
        keep = (
            current is not None and current.get("tariff_snapshot")
            and billing.normalize_class(current["tariff_class"]) == billing.normalize_class(row["tariff_class"])
            and current["period_end"] == row["period_end"]
        )
        if keep:
            row["tariff_snapshot"] = current["tariff_snapshot"]
        else:
            schedules, _ = load_tariffs()
            tariff = billing.pick_tariff(schedules, row["tariff_class"], row["period_end"])
            row["tariff_snapshot"] = json.dumps(tariff, sort_keys=True) if tariff else None
        # The stored name always follows the bill's period, so an upload or
        # a date change both end with the file at pdf_name(). Periods can't
        # overlap (checked above), so the name is unique.
        target = pdf_name(row["period_start"], row["period_end"])
        old = current.get("pdf_file") if current else None
        if pdf is not None:
            # Every check has passed: stage the upload in BILLS_DIR. It is
            # moved to its name only after the transaction commits.
            pdf.stage()
            row["pdf_file"], row["pdf_sha256"] = target, pdf.sha256
            files.update(old=old, new=target)
        elif old:
            row["pdf_file"], row["pdf_sha256"] = target, current.get("pdf_sha256")
            files.update(old=old, new=target)
        else:
            row["pdf_file"] = row["pdf_sha256"] = None
        return row, items

    return prepare


# ---------------------------------------------------------------------------
# PDF storage: BILLS_DIR/FY<yyyy-yy>/wbsedcl_<period start>_to_<period end>.pdf
# Readable, date-sorted names, one folder per financial year (the same
# grouping as the Bills tab). Duplicates are caught by the sha256 column.
# ---------------------------------------------------------------------------
PDF_PREFIX = "wbsedcl"
_PDF_NAME_RE = re.compile(
    r"(?:FY\d{4}-\d{2}/[a-z0-9]+_\d{4}-\d{2}-\d{2}_to_\d{4}-\d{2}-\d{2}"
    r"|[0-9a-f]{64})\.pdf"         # second form: <sha256>.pdf from before readable names
)


def bills_dir() -> Path:
    return Path(config.BILLS_DIR)


def pdf_name(period_start: str, period_end: str) -> str:
    """Stored name (relative to BILLS_DIR) for a bill's PDF, from its period."""
    folder = billing.fy_label(period_end).replace(" ", "")      # "FY 2026-27" -> "FY2026-27"
    return f"{folder}/{PDF_PREFIX}_{period_start}_to_{period_end}.pdf"


def _pdf_path(name: Optional[str]) -> Optional[Path]:
    # Only names this module produces map to a path, so a tampered row can
    # never point outside BILLS_DIR.
    if not name or not _PDF_NAME_RE.fullmatch(name):
        return None
    return bills_dir() / name


def _prune_dir(folder: Path) -> None:
    """Remove a financial-year folder once its last PDF is gone."""
    if folder != bills_dir() and bills_dir() in folder.parents:
        try:
            folder.rmdir()
        except OSError:
            pass                         # not empty (or already gone)


class _PdfUpload:
    def __init__(self, data: bytes):
        try:
            bill_pdf.open_pdf(data)
        except bill_pdf.PdfError as e:
            raise BillsError(400, str(e))
        self.data = data
        self.sha256 = hashlib.sha256(data).hexdigest()
        self.tmp: Optional[Path] = None

    def stage(self) -> None:
        """Write the upload to a temp file in BILLS_DIR (same filesystem as its target)."""
        folder = bills_dir()
        folder.mkdir(parents=True, exist_ok=True)
        self.tmp = folder / f".upload-{self.sha256[:16]}-{os.getpid()}-{threading.get_ident()}.tmp"
        with open(self.tmp, "wb") as f:
            f.write(self.data)
            f.flush()
            os.fsync(f.fileno())

    def commit_to(self, dest: Path) -> None:
        dest.parent.mkdir(parents=True, exist_ok=True)
        os.replace(self.tmp, dest)       # atomic; replaces an earlier PDF of the same bill
        self.tmp = None

    def discard(self) -> None:
        if self.tmp is not None:
            try:
                self.tmp.unlink()
            except FileNotFoundError:
                pass
            self.tmp = None


def _finish_files(files: dict, pdf: Optional[_PdfUpload]) -> None:
    """After the commit: move the upload in, or rename the stored PDF to the new period."""
    new, old = files.get("new"), files.get("old")
    dest = _pdf_path(new)
    if dest is None:
        return
    try:
        if pdf is not None:
            pdf.commit_to(dest)
            if old and old != new:
                _remove_pdf(old)
        elif old and old != new:
            src = _pdf_path(old)
            if src is not None and src.is_file():
                dest.parent.mkdir(parents=True, exist_ok=True)
                os.replace(src, dest)
                _prune_dir(src.parent)
    except OSError as e:
        print(f"[BILLS] could not store {dest}: {e}")


def _remove_pdf(name: Optional[str]) -> None:
    path = _pdf_path(name)
    if path is None:
        return
    try:
        path.unlink()
    except FileNotFoundError:
        pass
    except OSError as e:
        print(f"[BILLS] could not delete {path}: {e}")
        return
    _prune_dir(path.parent)


def parse_upload(data: bytes, exclude_id: Optional[int] = None) -> dict:
    """
    Parse an uploaded bill PDF for review. Stores nothing. `exclude_id` is
    the bill being edited: it is left out of the duplicate warnings.
    """
    try:
        out = bill_pdf.parse_pdf(data)
    except bill_pdf.PdfError as e:
        raise BillsError(400, str(e))
    sha = hashlib.sha256(data).hexdigest()
    invoice = (out["bill"].get("invoice_no") or "").lower()
    for b in database.get_bills():
        if b["id"] == exclude_id:
            continue
        if b.get("pdf_sha256") == sha:
            out["warnings"].insert(0, f"This PDF is already saved with the bill for {_period_text(b)}")
        elif invoice and (b["invoice_no"] or "").lower() == invoice:
            out["warnings"].insert(0, f"Invoice {out['bill']['invoice_no']} is already saved ({_period_text(b)})")
    out["pdf"] = {"sha256": sha, "size": len(data)}
    return out


def pdf_for(bill_id: int) -> tuple[Path, str]:
    """(path, download name) of a bill's stored PDF; BillsError(404) otherwise."""
    b = database.get_bill(bill_id)
    if b is None:
        raise BillsError(404, "Bill not found")
    path = _pdf_path(b.get("pdf_file"))
    if path is None or not path.is_file():
        raise BillsError(404, "No PDF stored for this bill")
    return path, Path(pdf_name(b["period_start"], b["period_end"])).name


def pdf_page_image(bill_id: int, page: int) -> tuple[bytes, int]:
    """(WebP image, page count) of page `page` (1-based) of a bill's stored PDF."""
    path, _ = pdf_for(bill_id)
    try:
        return bill_pdf.render_page(path.read_bytes(), page - 1)
    except IndexError:
        raise BillsError(404, f"The PDF has no page {page}")
    except bill_pdf.RenderUnavailable as e:
        raise BillsError(501, str(e))
    except bill_pdf.PdfError as e:
        raise BillsError(422, str(e))


def create_bill(payload: Any, pdf_data: Optional[bytes] = None) -> dict:
    row, items = validate_bill(payload)
    pdf = _PdfUpload(pdf_data) if pdf_data is not None else None
    given = row["carried_in_kwh"] is not None
    files: dict = {}
    try:
        new_id = database.save_bill(None, _prepare(None, row, items, given, pdf, files))
    except BaseException:
        if pdf is not None:
            pdf.discard()
        raise
    _finish_files(files, pdf)
    return get_bill(new_id)


def update_bill(bill_id: int, payload: Any, pdf_data: Optional[bytes] = None) -> dict:
    """
    Edit a bill; with `pdf_data` the PDF is attached, replacing any earlier
    one. A stored PDF is renamed when the bill's period changes.
    """
    row, items = validate_bill(payload)
    pdf = _PdfUpload(pdf_data) if pdf_data is not None else None
    given = row["carried_in_kwh"] is not None
    files: dict = {}
    try:
        saved = database.save_bill(bill_id, _prepare(bill_id, row, items, given, pdf, files))
    except BaseException:
        if pdf is not None:
            pdf.discard()
        raise
    if saved is None:
        if pdf is not None:
            pdf.discard()
        raise BillsError(404, "Bill not found")
    _finish_files(files, pdf)
    return get_bill(bill_id)


def delete_bill(bill_id: int) -> dict:
    deleted = database.delete_bill(bill_id)
    if deleted is None:
        raise BillsError(404, "Bill not found")
    _remove_pdf(deleted.get("pdf_file"))
    return {"deleted": bill_id}


# ---------------------------------------------------------------------------
# Costs
# ---------------------------------------------------------------------------
def _default_date(rows: list) -> dict:
    first_bill = rows[0]["period_start"] if rows else None
    return billing.default_cost_date(database.get_first_generation_day(), first_bill)


def _public_cost(c: dict, default: dict) -> dict:
    out = dict(c)
    if c["date"]:
        out["effective_date"], out["date_source"] = c["date"], "entered"
    else:
        out["effective_date"], out["date_source"] = default["date"], default["source"]
    return out


def list_costs() -> dict:
    rows = database.get_bills()
    costs = database.get_costs()
    default = _default_date(rows)
    bill_costs = [
        {"bill_id": b["id"], "label": i["label"], "amount": i["amount"],
         "date": b["bill_date"] or b["period_end"], "period_start": b["period_start"],
         "period_end": b["period_end"]}
        for b in rows for i in b["items"] if i["kind"] == "solar_cost"
    ]
    manual = billing.money(sum(c["amount"] for c in costs))
    from_bills = billing.money(sum(c["amount"] for c in bill_costs))
    return {
        **_base(),
        "costs": [_public_cost(c, default) for c in costs],
        "bill_costs": bill_costs,
        "default_date": default,
        "totals": {"manual_inr": manual, "bills_inr": from_bills,
                   "net_inr": billing.money(manual + from_bills)},
    }


def get_cost(cost_id: int) -> dict:
    c = database.get_cost(cost_id)
    if c is None:
        raise BillsError(404, "Cost entry not found")
    return _public_cost(c, _default_date(database.get_bills()))


def create_cost(payload: Any) -> dict:
    return get_cost(database.save_cost(None, validate_cost(payload)))


def update_cost(cost_id: int, payload: Any) -> dict:
    if database.save_cost(cost_id, validate_cost(payload)) is None:
        raise BillsError(404, "Cost entry not found")
    return get_cost(cost_id)


def delete_cost(cost_id: int) -> dict:
    if not database.delete_cost(cost_id):
        raise BillsError(404, "Cost entry not found")
    return {"deleted": cost_id}


# ---------------------------------------------------------------------------
# Payback
# ---------------------------------------------------------------------------
def payback(today: Optional[date] = None) -> dict:
    today = today or today_local()
    evals = _evaluate(database.get_bills())
    costs = database.get_costs()
    summary = billing.payback_summary(evals, sum(c["amount"] for c in costs))
    latest = evals[-1] if evals else None
    vpk = billing.value_per_kwh(evals)
    _, tariff_error = load_tariffs()
    return {
        **_base(),
        "today": today.isoformat(),
        "tariff_error": tariff_error,
        "has_bills": bool(evals),
        "has_costs": bool(costs),
        "summary": summary,
        "value_per_kwh": round(vpk, 4) if vpk is not None else None,
        "per_bill": [
            {"id": b["id"], "period_start": b["period_start"], "period_end": b["period_end"],
             "fy_label": b["fy_label"], "generation_kwh": b["generation_kwh"],
             "actual_energy_inr": b["actual_energy_inr"], "without_solar_inr": b["without_solar_inr"],
             "saved_inr": b["saved_inr"], "checks": len(b["checks"])}
            for b in reversed(evals)
        ],
        "banked": {
            "units": float(latest["carry_forward_kwh"] or 0) if latest else 0.0,
            "as_of": latest["period_end"] if latest else None,
            "lapsed_total_kwh": round(sum(float(b["lapsed_kwh"] or 0) for b in evals), 2),
        },
        "expiry": billing.banked_expiry(latest, today),
    }


def impact_block(series: dict, month_kwh: float, year_kwh: float, today: date) -> Optional[dict]:
    """
    Bill-based Savings & Impact figures, or None while no bill has savings.
    Lifetime = per-bill savings + generation after the newest bill with
    savings x the learned value per kWh; month/year use the same value.
    `series` maps date -> kWh (the generation summary's day series).
    """
    rows = database.get_bills()
    if not rows:
        return None
    evals = _evaluate(rows)
    vpk = billing.value_per_kwh(evals)
    if vpk is None:
        return None
    costs = database.get_costs()
    summary = billing.payback_summary(evals, sum(c["amount"] for c in costs))
    last_end = max(billing.as_date(b["period_end"]) for b in evals if b["saved_inr"] is not None)
    since_kwh = sum(kwh for d, kwh in series.items() if last_end < d <= today)
    since_inr = since_kwh * vpk
    projection = summary["projection"] or {}
    return {
        "count": summary["bills_counted"],
        "saved_inr": summary["recovered_inr"],
        "value_per_kwh": round(vpk, 4),
        "last_bill_end": last_end.isoformat(),
        "since_kwh": round(since_kwh, 2),
        "since_inr": billing.money(since_inr),
        "lifetime_inr": billing.money(summary["recovered_inr"] + since_inr),
        "this_month_inr": billing.money((month_kwh or 0) * vpk),
        "this_year_inr": billing.money((year_kwh or 0) * vpk),
        "payback": {
            "has_costs": bool(costs),
            "net_cost_inr": summary["net_cost_inr"],
            "recovered_inr": summary["recovered_inr"],
            "remaining_inr": summary["remaining_inr"],
            "recovered_pct": summary["recovered_pct"],
            "paid_back": summary["paid_back"],
            "date": projection.get("date"),
            "rough": projection.get("rough"),
            "per_day": projection.get("per_day"),
        },
    }
