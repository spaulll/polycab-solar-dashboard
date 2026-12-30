"""
Configuration for the Solar Dashboard backend.

Values are loaded from (in order of precedence):
  1. Real environment variables (e.g. set by systemd, docker, or your shell)
  2. A `.env` file in the project root, if present (see `.env.example`)
  3. The hardcoded defaults below

Copy `.env.example` to `.env` and fill in your real values -- `.env` is
gitignored so your actual inverter IP and home coordinates never get
committed or published alongside this code.
"""
import os
from pathlib import Path

from dotenv import load_dotenv

# Load .env from the project root (same directory as this file) without
# overriding any variables already set in the real environment.
load_dotenv(dotenv_path=Path(__file__).resolve().parent / ".env", override=False)


def _env_float(name: str, default: float) -> float:
    return float(os.environ.get(name, default))


def _env_tariff(name: str, default: float) -> float:
    """
    Electricity-tariff parser with a deliberate sentinel for the savings
    feature: an absent key falls back to the built-in default, while an
    explicit empty or unparseable value counts as "no tariff configured"
    (0.0 -> /api/generation/summary reports impact as disabled). Negative
    values are clamped to 0.0 for the same effect.
    """
    raw = os.environ.get(name)
    if raw is None:
        return default
    raw = raw.strip()
    if not raw:
        return 0.0
    try:
        value = float(raw)
    except ValueError:
        return 0.0
    return value if value > 0 else 0.0


def _env_int(name: str, default: int) -> int:
    return int(os.environ.get(name, default))


def _env_bool(name: str, default: bool) -> bool:
    return os.environ.get(name, str(default)).strip().lower() in ("1", "true", "yes", "on")


def _env_slabs(name: str):
    """
    Telescopic slab parser for TARIFF_SLABS JSON env, e.g.
    [{"upto":34,"rate":5.04},{"upto":60,"rate":6.33},{"upto":null,"rate":9.22}].
    Returns a normalized list [{upto: float|None, rate: float}] or None when
    empty/invalid (caller falls back to flat ELECTRICITY_TARIFF). Rules:
    non-empty list, each rate > 0, upto null only on the final slab, numeric
    uptos strictly increasing.
    """
    import json as _json
    raw = os.environ.get(name, "")
    if raw is None:
        return None
    raw = raw.strip()
    if not raw:
        return None
    try:
        data = _json.loads(raw)
    except Exception:
        return None
    if not isinstance(data, list) or not data:
        return None
    out = []
    prev_upto = 0.0
    for i, entry in enumerate(data):
        if not isinstance(entry, dict):
            return None
        upto = entry.get("upto")
        rate = entry.get("rate")
        try:
            rate_f = float(rate)
        except (TypeError, ValueError):
            return None
        if not (rate_f > 0):
            return None
        is_last = (i == len(data) - 1)
        if upto is None:
            if not is_last:
                return None
            upto_f = None
        else:
            try:
                upto_f = float(upto)
            except (TypeError, ValueError):
                return None
            if not (upto_f > prev_upto):
                return None
            prev_upto = upto_f
        out.append({"upto": upto_f, "rate": rate_f})
    return out


# --- Modbus / Inverter connection ---
INVERTER_IP: str = os.environ.get("INVERTER_IP", "192.168.1.100")
MODBUS_PORT: int = _env_int("MODBUS_PORT", 502)
MODBUS_SLAVE_ID: int = _env_int("MODBUS_SLAVE_ID", 1)
MODBUS_TIMEOUT: float = _env_float("MODBUS_TIMEOUT", 3.0)

# Register map (matches original script)
REGISTER_ADDRESS: int = _env_int("REGISTER_ADDRESS", 4097)
REGISTER_COUNT: int = _env_int("REGISTER_COUNT", 60)

# --- Polling ---
POLL_DELAY: float = _env_float("POLL_DELAY", 5.0)  # seconds between reads during the day
ERROR_RETRY_DELAY: float = _env_float("ERROR_RETRY_DELAY", 5.0)  # seconds to wait after a read error

# --- Powercut detection ---
# Consecutive daytime read errors required before a powercut is even
# considered -- short glitches (Wi-Fi dongle hiccups etc.) stay below this
# and are never recorded.
POWERCUT_ERROR_THRESHOLD: int = _env_int("POWERCUT_ERROR_THRESHOLD", 5)
# Consecutive successful reads with both power values ~0 AND the check IP
# unreachable required before a zero-production powercut is recorded -- guards
# against a single flaky ping opening a bogus row.
POWERCUT_ZERO_THRESHOLD: int = _env_int("POWERCUT_ZERO_THRESHOLD", 3)
# Width of the "no power" band in watts: Solar_Input and Inverter_Power at or
# below this count as zero production. The Modbus registers resolve to 0.1 W,
# so anything narrower than a couple of LSBs lets a single noisy tick both
# evade detection and (worse) reset an in-progress outage.
POWERCUT_ZERO_POWER_W: float = _env_float("POWERCUT_ZERO_POWER_W", 5.0)
# Consecutive healthy daytime reads required before an open powercut row is
# closed and the status flips back to online. Recovery hysteresis: a single
# noise/glitch read during an ongoing cut must not wipe the confirmations or
# truncate the recorded outage.
POWERCUT_ONLINE_CONFIRMATIONS: int = _env_int("POWERCUT_ONLINE_CONFIRMATIONS", 3)
# Optional: IP of an always-on device on the same power circuit (e.g. a
# Wi-Fi extender). Used for both powercut detection paths:
#   - Zero-production path: if a successful Modbus read reports both power
#     values as ~0, this IP is pinged -- unreachable here means a real cut.
#   - Error path: after N consecutive Modbus errors, a powercut is recorded
#     only when this IP AND the inverter IP are both unreachable.
# Leave empty to treat N consecutive errors as a powercut unconditionally
# (the zero-production path is then disabled entirely).
POWERCUT_CHECK_IP: str = os.environ.get("POWERCUT_CHECK_IP", "").strip()

# --- Storage ---
DB_PATH: str = os.environ.get("DB_PATH", "solar_data.db")

# --- Long-term data management ---
# Full-resolution readings older than this (in days) are downsampled into
# hourly/daily aggregate tables and then deleted from `readings`.
RETENTION_DAYS: int = _env_int("RETENTION_DAYS", 60)
# Local hour of day when the daily maintenance task runs (aggregation,
# retention cleanup, weekly VACUUM).
MAINTENANCE_HOUR: int = _env_int("MAINTENANCE_HOUR", 3)
# Whether the weekly VACUUM/ANALYZE pass is allowed to run.
ENABLE_VACUUM: bool = _env_bool("ENABLE_VACUUM", True)

# --- Location (for sunrise/sunset night-mode logic) ---
# NOTE: set these to YOUR location for accurate sunrise/sunset timing.
# The values below are just placeholders (New Delhi) -- if you're sharing
# this repo/config publicly, don't commit your real coordinates.
CITY: str = os.environ.get("CITY", "New Delhi")
COUNTRY: str = os.environ.get("COUNTRY", "India")
TIMEZONE: str = os.environ.get("TIMEZONE", "Asia/Kolkata")
LATITUDE: float = _env_float("LATITUDE", 28.6139)
LONGITUDE: float = _env_float("LONGITUDE", 77.2090)

# --- Weather ---
# Optional OpenWeatherMap API key (https://openweathermap.org/api). When set
# it is used as the primary provider for /api/weather; when missing or empty
# the dashboard falls back to Open-Meteo, which needs no key at all.
OPENWEATHER_API_KEY: str = os.environ.get("OPENWEATHER_API_KEY", "").strip()
# Historical weather backfill (Weather Impact panel): fetches daily
# cloud/rain/temp/sunshine from the free Open-Meteo Archive API during the
# nightly maintenance pass and stores one row per day. Set to false to opt
# out entirely -- no archive requests are made and the panel reports the
# feature as disabled.
WEATHER_HISTORY_ENABLED: bool = _env_bool("WEATHER_HISTORY_ENABLED", True)

# --- Savings & impact (money saved + CO2 avoided) ---
# Flat electricity tariff in currency units per kWh used to estimate money
# saved from generated solar energy (v1 is flat-rate only; tiered slabs are
# a possible future option). Figures are always computed live from
# kWh x this rate -- no tariff history is stored, so changing the value
# recomputes every savings figure. Set it to 0 (or empty) to disable and
# hide the Savings & Impact panel entirely.
ELECTRICITY_TARIFF: float = _env_tariff("ELECTRICITY_TARIFF", 8.0)
# Currency symbol shown next to savings figures.
CURRENCY_SYMBOL: str = os.environ.get("CURRENCY_SYMBOL", "₹").strip() or "₹"
# Grid CO2 intensity (kg CO2 per kWh) used for the offset estimate. Default
# approximates the CEA Indian grid emission factor; keep it configurable so
# it can track future revisions.
GRID_CO2_KG_PER_KWH: float = _env_float("GRID_CO2_KG_PER_KWH", 0.72)

# --- Plant capacity (specific yield + capacity factor) ---
# Installed DC capacity in kWp, e.g. 3.125 for 5 x 625 W panels. 0/unset
# hides the yield metrics entirely (no fabricated numbers).
PLANT_CAPACITY_KWP: float = _env_float("PLANT_CAPACITY_KWP", 0.0)

# --- Slab tariff (WBSEDCL generic telescopic engine) ---
# TARIFF_SLABS is a JSON array of monthly {upto, rate} slabs for the "Est.
# bill offset" row, e.g. domestic rural A(DM-R) 2025-26 (WBERC order dated
# 20.03.2025, eff. 01.04.2025) -- use the slabs for the tariff class printed
# on your bill:
# [{"upto":34,"rate":5.00},{"upto":60,"rate":6.24},{"upto":100,"rate":6.89},
#  {"upto":200,"rate":7.44},{"upto":300,"rate":7.61},{"upto":null,"rate":9.22}]
# Rates are the energy charge before the state subsidy; fixed charge, meter
# rent, MVCA and the subsidy are not included. (Bill-based savings use the
# full tariff schedules in tariffs/wbsedcl.json instead.)
# Empty/invalid -> flat ELECTRICITY_TARIFF fallback. TARIFF_TYPE selects the
# engine; only "telescopic" (incremental per-slab) is supported — any other
# or empty value also falls back to flat.
TARIFF_TYPE: str = os.environ.get("TARIFF_TYPE", "telescopic").strip().lower() or "telescopic"
TARIFF_SLABS = _env_slabs("TARIFF_SLABS")

# --- Bills & payback ---
# Shared secret for every bill/cost write (create, edit, delete, upload).
# The dashboard sends it in the X-Dashboard-Token header and keeps it in
# the browser's localStorage after the first prompt. Empty/unset disables
# writes entirely; reads stay open like the rest of the API. Generate one
# with: python3 -c "import secrets; print(secrets.token_urlsafe(32))"
WRITE_TOKEN: str = os.environ.get("WRITE_TOKEN", "").strip()
# Where uploaded bill PDFs are stored: one folder per financial year, named
# after the bill period, e.g. FY2026-27/wbsedcl_2026-07-04_to_2026-09-30.pdf
# (the uploaded file name is never used). Relative paths resolve against
# this project directory. Not covered by backup.sh: back it up separately.
BILLS_DIR: str = str(
    (Path(__file__).resolve().parent / os.environ.get("BILLS_DIR", "data/bills").strip()).resolve()
)

# --- Server ---
HOST: str = os.environ.get("HOST", "0.0.0.0")
PORT: int = _env_int("PORT", 8000)
