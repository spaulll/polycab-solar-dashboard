"""
WBSEDCL bill PDF reader: pulls the billing figures off page 1 of a
net-metering bill so the add-bill form can be pre-filled for review.

Only labelled billing fields are read: reading/billing dates, bill months,
tariff class, connected load, the meter table (import, E-meter export,
generation meter), the solar details row, the breakup of charges and the
gross amount. The consumer block (name, address, phone, consumer ID,
account number) is never matched, and the result is a fixed set of
fields, so nothing else from the page can leak into it.

Text PDFs only: a scanned or photographed bill yields no text, and the
caller falls back to manual entry. Nothing here touches the database or
the disk; storage is bills.py's job.

render_page() draws one page as a WebP image for browsers that can't show
PDFs inline (Chrome on Android).
"""
import io
import logging
import re
import threading
from datetime import date
from typing import Optional

import pypdf

MAX_PDF_BYTES = 5 * 1024 * 1024
DAYS_PER_MONTH = 30.44

# Page images: 1600 px wide keeps the bill's smallest print readable when
# zoomed on a phone (an A4 page is ~225 KB as WebP at quality 80). The pixel
# cap keeps an odd page shape (a long receipt) from eating memory, and
# WebP can't go past 16383 px on a side.
PAGE_IMAGE_WIDTH = 1600
PAGE_IMAGE_MAX_PIXELS = 12_000_000
PAGE_IMAGE_MAX_SIDE = 16_000
PAGE_IMAGE_QUALITY = 80
# PDFium isn't thread-safe, not even across documents, and the endpoints run
# in a thread pool: one render at a time.
_PDFIUM_LOCK = threading.Lock()

# pypdf logs every recoverable quirk of a PDF; the caller only needs errors.
logging.getLogger("pypdf").setLevel(logging.ERROR)

_NUM = r"-?[\d,]+(?:\.\d+)?"
_DATE = r"(\d{2})\.(\d{2})\.(\d{4})"

# Breakup-of-charges labels -> kind. energy = recurring supply charges
# (compared with the without-solar model); solar_cost = one-offs tied to the
# solar connection, added to the investment. Anything else becomes "other"
# with a warning so the user decides.
_CHARGE_KINDS = (
    (re.compile(r"^(energy charge|fixed|demand|minimum charge|meter rent|mvca)", re.I), "energy"),
    (re.compile(r"subsidy|duty", re.I), "energy"),
    (re.compile(r"^(sd|scn)\b", re.I), "solar_cost"),
)

# The only keys a parse can return under "bill" (mirrors the bill form).
BILL_KEYS = (
    "invoice_no", "period_start", "period_end", "bill_date", "months_covered",
    "tariff_class", "connected_load_kva", "import_kwh", "export_kwh",
    "carried_in_kwh", "generation_kwh", "billable_kwh", "carry_forward_kwh",
    "gross_amount", "items",
)
REQUIRED = (
    ("period_start", "the previous reading date"),
    ("period_end", "the present reading date"),
    ("tariff_class", "the tariff class"),
    ("connected_load_kva", "the connected load"),
    ("import_kwh", "the import units"),
    ("export_kwh", "the E meter export"),
    ("generation_kwh", "the generation meter units"),
    ("billable_kwh", "the billable units"),
)


class PdfError(ValueError):
    """The upload isn't a readable PDF; the message is user-facing."""


def _num(s: str) -> float:
    return float(s.replace(",", ""))


def _date(m) -> Optional[str]:
    try:
        return date(int(m.group(3)), int(m.group(2)), int(m.group(1))).isoformat()
    except ValueError:
        return None


def _first(pattern: str, text: str, flags: int = 0):
    return re.search(pattern, text, flags)


def _units(n: float) -> str:
    return f"{n:g}"


def open_pdf(data: bytes) -> pypdf.PdfReader:
    """Upload rules: size cap, %PDF- header, must open in pypdf with a page."""
    if not data:
        raise PdfError("The file is empty")
    if len(data) > MAX_PDF_BYTES:
        raise PdfError(f"The PDF is larger than {MAX_PDF_BYTES // (1024 * 1024)} MB")
    if not data.startswith(b"%PDF-"):
        raise PdfError("That file isn't a PDF")
    try:
        reader = pypdf.PdfReader(io.BytesIO(data))
        if reader.is_encrypted and not reader.decrypt(""):
            raise PdfError("The PDF is password-protected")
        if len(reader.pages) < 1:
            raise PdfError("The PDF has no pages")
    except PdfError:
        raise
    except Exception:
        raise PdfError("The PDF couldn't be opened; it may be damaged")
    return reader


def _charge_kind(label: str) -> Optional[str]:
    for pattern, kind in _CHARGE_KINDS:
        if pattern.search(label):
            return kind
    return None


def _meter_row(line: str):
    """(time, previous, present, mf, units) from one meter table row."""
    m = re.match(rf"\s*\S+\s+([A-Z])\s+({_NUM})\s+({_NUM})\s+({_NUM})\s+({_NUM})", line)
    if not m:
        return None
    return (m.group(1),) + tuple(_num(g) for g in m.groups()[1:])


def parse_text(text: str) -> dict:
    """
    {"bill": {...form fields...}, "warnings": [...], "meta": {...}} from
    page-1 text. Missing figures are None; every problem is a warning.
    """
    bill: dict = {k: None for k in BILL_KEYS}
    bill["items"] = []
    warnings: list[str] = []
    meta: dict = {"text_found": bool(text and text.strip()), "bill_months": [],
                  "months_source": None, "billing_type": None}
    if not meta["text_found"]:
        warnings.append("No text found in this PDF (scanned or photographed?). Enter the figures by hand.")
        return {"bill": bill, "warnings": warnings, "meta": meta}

    m = _first(r"Invoice No\.?\s*:\s*([A-Za-z0-9/-]+)", text)
    bill["invoice_no"] = m.group(1) if m else None
    for key, label in (("period_start", r"Prev\.?\s*Reading Date"),
                       ("period_end", r"Present Reading Date"),
                       ("bill_date", r"Billing Date")):
        m = _first(rf"{label}\s*:\s*{_DATE}", text)
        bill[key] = _date(m) if m else None
    m = _first(r"Tariff Class\s*:\s*([A-Z][A-Z0-9()\-/]*)", text)
    bill["tariff_class"] = m.group(1) if m else None
    m = _first(rf"Connected Load\s*:\s*({_NUM})\s*KVA", text, re.I)
    bill["connected_load_kva"] = _num(m.group(1)) if m else None
    m = _first(r"Solar Bil+ing Type\s*:\s*([^\n]+?)\s*$", text, re.M)
    meta["billing_type"] = m.group(1).strip() if m else None
    if meta["billing_type"] and "net" not in meta["billing_type"].lower():
        warnings.append(f"Billing type is “{meta['billing_type']}”; only net metering is supported")

    # Meter table: the import (N) and export (E) meter rows come before the
    # "Generation Meter" line, the generation meter row right after it.
    lines = text.splitlines()
    gen_at = next((i for i, l in enumerate(lines) if re.match(r"\s*Generation\s+Meter\b", l)), None)
    head_at = next((i for i, l in enumerate(lines) if re.search(r"Meter No\s+Time\s+Previous", l)), None)
    export_row = None
    if head_at is not None:
        for l in lines[head_at + 1:gen_at if gen_at is not None else len(lines)]:
            row = _meter_row(l)
            if row and row[0] == "E":
                export_row = row
    if export_row:
        _, prev, present, mf, consumed = export_row
        bill["export_kwh"] = round((present - prev) * mf, 2)
        if abs(bill["export_kwh"] - consumed) > 0.5:
            warnings.append(
                f"E meter: present − previous gives {_units(bill['export_kwh'])} units, "
                f"the bill prints {_units(consumed)}"
            )
    if gen_at is not None:
        row = next((r for r in (_meter_row(l) for l in lines[gen_at + 1:gen_at + 4]) if r), None)
        if row:
            _, prev, present, mf, consumed = row
            bill["generation_kwh"] = round((present - prev) * mf, 2)
            if abs(bill["generation_kwh"] - consumed) > 0.5:
                warnings.append(
                    f"Generation meter: present − previous gives {_units(bill['generation_kwh'])} "
                    f"units, the bill prints {_units(consumed)}"
                )

    # Solar details: header "... Import  Export+Carried forward  Billable
    # Carry Forward", then "Units : import  export+cf  billable  cf".
    export_plus_cf = None
    hdr = next((i for i, l in enumerate(lines) if re.search(r"Billable\s+Carry\s*Forward", l, re.I)), None)
    if hdr is not None:
        for l in lines[hdr + 1:hdr + 3]:
            m = re.match(rf"\s*Units\s*:\s*({_NUM})\s+({_NUM})\s+({_NUM})\s+({_NUM})", l)
            if m:
                bill["import_kwh"], export_plus_cf, bill["billable_kwh"], bill["carry_forward_kwh"] = (
                    _num(g) for g in m.groups())
                break
    if export_plus_cf is not None and bill["export_kwh"] is not None:
        carried = round(export_plus_cf - bill["export_kwh"], 2)
        if carried < -0.5:
            warnings.append(
                f"Export + carried forward ({_units(export_plus_cf)}) is less than the E meter "
                f"export ({_units(bill['export_kwh'])})"
            )
            carried = 0.0
        bill["carried_in_kwh"] = max(carried, 0.0)

    # Bill months: one column per month covered ("OCT,2026  NOV,2026 ...").
    m = _first(r"^\s*Bill Month\s+(.+)$", text, re.M)
    months = re.findall(r"\b[A-Z]{3},\s?\d{4}\b", m.group(1)) if m else []
    meta["bill_months"] = months
    days = None
    if bill["period_start"] and bill["period_end"]:
        days = (date.fromisoformat(bill["period_end"]) - date.fromisoformat(bill["period_start"])).days
    if months:
        bill["months_covered"] = float(len(months))
        meta["months_source"] = "bill_months"
        if days is not None and abs(days / DAYS_PER_MONTH - len(months)) > 0.75:
            warnings.append(
                f"The bill lists {len(months)} bill month{'s' if len(months) != 1 else ''} for a "
                f"{days}-day period: check the bill months"
            )
    elif days is not None and days > 0:
        bill["months_covered"] = float(max(1, round(days / DAYS_PER_MONTH)))
        meta["months_source"] = "period_length"
        warnings.append(
            f"No bill months found: using {_units(bill['months_covered'])} from the {days}-day "
            "period. Check it against the bill."
        )

    # Breakup of charges, up to the gross amount.
    m = re.search(rf"Breakup of Charges(.*?)Gross Amount\s*\(Rs\.?\)\S*\s+({_NUM})", text, re.S | re.I)
    if m:
        bill["gross_amount"] = _num(m.group(2))
        for l in m.group(1).splitlines():
            row = re.match(rf"\s*(.+?)\s*\(Rs\.?\)\S*\s+({_NUM})\s*$", l)
            if not row:
                continue
            label = " ".join(row.group(1).split())
            kind = _charge_kind(label)
            if kind is None:
                kind = "other"
                warnings.append(f"Unknown charge “{label}” added as Other: check what it is")
            bill["items"].append({"label": label, "amount": _num(row.group(2)), "kind": kind})
    if bill["items"] and bill["gross_amount"] is not None:
        total = round(sum(i["amount"] for i in bill["items"]), 2)
        if abs(total - bill["gross_amount"]) > 0.01:
            warnings.append(f"Charges add up to {total:,.2f}, gross amount is {bill['gross_amount']:,.2f}")
    elif not bill["items"]:
        warnings.append("Couldn't read the breakup of charges")

    if None not in (bill["import_kwh"], bill["export_kwh"], bill["billable_kwh"],
                    bill["carry_forward_kwh"], bill["carried_in_kwh"]):
        net = bill["import_kwh"] - bill["export_kwh"] - bill["carried_in_kwh"]
        if abs(max(net, 0) - bill["billable_kwh"]) > 0.5 or abs(max(-net, 0) - bill["carry_forward_kwh"]) > 0.5:
            warnings.append("Import − export − carried in doesn't match billable and carry forward")

    missing = [label for key, label in REQUIRED if bill[key] is None]
    if missing:
        warnings.append("Couldn't read " + ", ".join(missing))
    return {"bill": bill, "warnings": warnings, "meta": meta}


def parse_pdf(data: bytes) -> dict:
    """open_pdf() + parse_text() of page 1. Raises PdfError for bad uploads."""
    reader = open_pdf(data)
    try:
        text = reader.pages[0].extract_text() or ""
    except Exception:
        text = ""
    out = parse_text(text)
    out["meta"]["pages"] = len(reader.pages)
    return out


class RenderUnavailable(RuntimeError):
    """pypdfium2 or Pillow isn't installed, so pages can't be drawn."""


def render_page(data: bytes, index: int) -> tuple[bytes, int]:
    """
    (WebP image, page count) of page `index` (0-based) of a PDF, drawn
    PAGE_IMAGE_WIDTH px wide. IndexError for a page the PDF doesn't have,
    PdfError when PDFium can't open or draw it.
    """
    try:
        import pypdfium2 as pdfium    # imported here: a missing wheel only disables page images
        import PIL.Image  # noqa: F401  (pypdfium2's to_pil() needs Pillow)
    except ImportError as e:
        raise RenderUnavailable(f"Page images need {e.name}") from e
    with _PDFIUM_LOCK:
        try:
            doc = pdfium.PdfDocument(data)
        except pdfium.PdfiumError:
            raise PdfError("The PDF couldn't be opened; it may be damaged")
        try:
            count = len(doc)
            if not 0 <= index < count:
                raise IndexError(index)
            page = doc[index]
            try:
                width, height = page.get_size()     # points, page rotation applied
                if width <= 0 or height <= 0:
                    raise PdfError("The page has no size")
                scale = min(PAGE_IMAGE_WIDTH / width,
                            (PAGE_IMAGE_MAX_PIXELS / (width * height)) ** 0.5,
                            PAGE_IMAGE_MAX_SIDE / height)
                image = page.render(scale=scale).to_pil()
            except pdfium.PdfiumError:
                raise PdfError("The page couldn't be drawn")
            finally:
                page.close()
            out = io.BytesIO()
            image.save(out, "WEBP", quality=PAGE_IMAGE_QUALITY)
        finally:
            doc.close()
    return out.getvalue(), count
