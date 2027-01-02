"""
Solar Dashboard backend.

Run with (serves the frontend and backend together):
    python main.py

or equivalently:
    uvicorn main:app --host 0.0.0.0 --port 8000

This starts:
- A background asyncio task that polls the inverter over Modbus TCP,
  respects sunrise/sunset night mode, writes readings to SQLite, and
  broadcasts each reading to connected WebSocket clients.
- REST endpoints for historical queries, daily summaries, and CSV export.
- A WebSocket endpoint at /ws for live updates.

Local-network-only tool: no login and no HTTPS. Reads are open (CORS
allows any origin for GET); bill/cost writes need the WRITE_TOKEN header and
are not allowed cross-origin.
"""
import asyncio
import datetime
import json
import secrets
import sqlite3
from contextlib import asynccontextmanager
from typing import Any, Optional

from fastapi import (
    Body, Depends, FastAPI, Header, HTTPException, Path, Query, Request, WebSocket, WebSocketDisconnect,
)
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from starlette.datastructures import UploadFile

import bill_pdf
import bills
import config
import database
import inverter
import solar
import weather
import weather_history


# ---------------------------------------------------------------------------
# WebSocket connection manager
# ---------------------------------------------------------------------------
class ConnectionManager:
    def __init__(self):
        self.active: list[WebSocket] = []

    async def connect(self, ws: WebSocket):
        await ws.accept()
        self.active.append(ws)

    def disconnect(self, ws: WebSocket):
        if ws in self.active:
            self.active.remove(ws)

    async def broadcast(self, message: dict):
        dead = []
        for ws in self.active:
            try:
                await ws.send_json(message)
            except Exception:
                dead.append(ws)
        for ws in dead:
            self.disconnect(ws)


manager = ConnectionManager()

# Latest known state, so newly-connecting clients get something immediately
# instead of waiting up to POLL_DELAY seconds for the next tick.
latest_state: dict = {
    "type": "status",
    "night_mode": False,
    "last_reading": None,
    "last_error": None,
    "status": "online",                 # online | offline | night
    "offline_since": None,              # ISO UTC timestamp or None
    "last_successful_reading_at": None,
    "consecutive_error_count": 0,
    "zero_powercut_confirmations": 0,
    "zero_cut_started_at": None,
    "online_confirmations": 0,
}


async def _ping(host: str) -> bool:
    """
    True if `host` answers a couple of quick ICMP pings. Used to tell a real
    powercut (the whole circuit is down) apart from an inverter/Wi-Fi-dongle
    glitch (the rest of the network still has power).
    """
    try:
        proc = await asyncio.create_subprocess_exec(
            "ping", "-c", "2", "-W", "1", host,
            stdout=asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.DEVNULL,
        )
        return (await proc.wait()) == 0
    except Exception as e:
        print(f"[PING ERROR] {host}: {e}")
        return False


def status_snapshot() -> dict:
    """The inverter-health fields shared by /api/status and WS messages."""
    return {
        "status": latest_state["status"],
        "offline_since": latest_state["offline_since"],
        "last_error": latest_state["last_error"],
        "last_successful_reading_at": latest_state["last_successful_reading_at"],
    }


# ---------------------------------------------------------------------------
# Background polling loop
# ---------------------------------------------------------------------------
async def polling_loop():
    while True:
        seconds_until_sunrise = await asyncio.to_thread(inverter.get_seconds_until_sunrise)

        if seconds_until_sunrise > 0:
            latest_state["type"] = "status"
            latest_state["night_mode"] = True
            latest_state["last_error"] = None
            # Night mode supersedes the offline display; any open powercut row
            # stays open in the DB and is closed by the first post-sunrise read.
            latest_state["status"] = "night"
            latest_state["offline_since"] = None
            await manager.broadcast({
                "type": "night_mode",
                "night_mode": True,
                "seconds_until_sunrise": seconds_until_sunrise,
                "timestamp": datetime.datetime.now(datetime.timezone.utc).isoformat(),
                **status_snapshot(),
            })
            # Close the persistent Modbus connection before a long idle stretch --
            # leaving a socket open for hours risks it going stale, and the
            # inverter itself is asleep anyway. fetch_inverter_data() will
            # transparently reconnect on the first poll after sunrise.
            await asyncio.to_thread(inverter.close_client)
            # Sleep in short increments so we can still react (e.g. if the process
            # needs to shut down) rather than one giant blocking sleep.
            remaining = seconds_until_sunrise
            chunk = 60.0
            while remaining > 0:
                await asyncio.sleep(min(chunk, remaining))
                remaining -= chunk
            latest_state["night_mode"] = False
            if latest_state["status"] == "night":
                # Optimistic: the next poll (seconds away) confirms or corrects.
                latest_state["status"] = "online"
            await manager.broadcast({
                "type": "wake_up",
                "night_mode": False,
                "timestamp": datetime.datetime.now(datetime.timezone.utc).isoformat(),
                **status_snapshot(),
            })
            continue

        # --- Day mode: poll the inverter ---
        try:
            data = await asyncio.to_thread(inverter.fetch_inverter_data)
            now_iso = datetime.datetime.now(datetime.timezone.utc).isoformat()
            reading = {**data, "timestamp": now_iso}

            database.enqueue_reading(reading)

            # A real powercut can show up two ways on a *successful* read:
            # during the inverter's residual-power window Modbus still works
            # but both power values read 0 while everything else looks normal.
            # Only treat that as an outage when the always-on check device is
            # also unreachable (a small non-zero Solar_Input with a zero
            # Inverter_Power -- e.g. low light -- must NOT count here, which is
            # why Active_Power-style OR-sums are deliberately avoided). The
            # condition must hold for POWERCUT_ZERO_THRESHOLD consecutive
            # reads before the cut is recorded, guarding against flaky pings.
            zero_w = config.POWERCUT_ZERO_POWER_W
            solar_zero = reading.get("Solar_Input", 0.0) <= zero_w
            inverter_zero = reading.get("Inverter_Power", 0.0) <= zero_w

            # When True, a successful read must NOT close the open powercut
            # row: the outage looks like it's still in progress.
            zero_production_outage = False
            if solar_zero and inverter_zero and config.POWERCUT_CHECK_IP:
                if await _ping(config.POWERCUT_CHECK_IP):
                    print(f"[{now_iso}] both powers <= {zero_w:g} "
                          f"but check IP reachable -> not a powercut")
                else:
                    # Suppress closing regardless of whether this read is
                    # still counting confirmations or already confirmed. The
                    # counter is capped at the threshold so an ongoing cut
                    # logs "ongoing" instead of "4/3".
                    zero_production_outage = True
                    prev = latest_state["zero_powercut_confirmations"]
                    confirmations = min(prev + 1, config.POWERCUT_ZERO_THRESHOLD)
                    latest_state["zero_powercut_confirmations"] = confirmations
                    if confirmations < config.POWERCUT_ZERO_THRESHOLD:
                        print(f"[{now_iso}] both powers <= {zero_w:g} "
                              f"+ check IP unreachable ({confirmations}/"
                              f"{config.POWERCUT_ZERO_THRESHOLD}) -> waiting")
                    elif prev < config.POWERCUT_ZERO_THRESHOLD:
                        print(f"[{now_iso}] both powers <= {zero_w:g} "
                              f"+ check IP unreachable ({confirmations}/"
                              f"{config.POWERCUT_ZERO_THRESHOLD}) -> recording powercut")
                        database.record_powercut_start(
                            "zero production + check IP unreachable"
                        )
                        latest_state["zero_cut_started_at"] = now_iso
                        # Fresh cut: recovery credit from before must not
                        # auto-close this one on a stray healthy read.
                        latest_state["online_confirmations"] = 0
                    else:
                        print(f"[{now_iso}] ongoing powercut: both powers <= "
                              f"{zero_w:g} + check IP unreachable")
            elif solar_zero and inverter_zero:
                print(f"[{now_iso}] both powers <= {zero_w:g}, "
                      f"no check IP configured -> cannot verify outage")

            # Successful reading after errors: reset the hard-error glitch
            # counter, then decide what happens to powercut bookkeeping:
            #   - The read confirmed/continued an outage (zero powers + dead
            #     check IP): freeze recovery progress; the open row stays open
            #     until production or the network actually come back.
            #   - Already offline: require POWERCUT_ONLINE_CONFIRMATIONS
            #     consecutive healthy reads before closing the row and going
            #     back online. A single noisy/flaky read mid-cut used to wipe
            #     the zero-production confirmations AND close the row, which
            #     truncated its duration and flickered the UI between
            #     Online/Unreachable during the volatile tail of a real cut.
            #   - Plain healthy read outside a cut: immediate close (fast path).
            prev_offline = latest_state["status"] == "offline"
            prev_offline_since = latest_state["offline_since"]
            recovered = False

            latest_state["consecutive_error_count"] = 0
            if zero_production_outage:
                # Borderline-but-still-suspect tick: progress toward recovery
                # resets instead of decaying quietly.
                latest_state["online_confirmations"] = 0
            elif prev_offline:
                latest_state["online_confirmations"] += 1
                oc = latest_state["online_confirmations"]
                if oc >= config.POWERCUT_ONLINE_CONFIRMATIONS:
                    print(f"[{now_iso}] {oc} consecutive healthy reads "
                          f"-> closing powercut")
                    database.close_open_powercut()
                    latest_state["zero_powercut_confirmations"] = 0
                    latest_state["zero_cut_started_at"] = None
                    latest_state["online_confirmations"] = 0
                    recovered = True
                else:
                    print(f"[{now_iso}] healthy read while offline "
                          f"({oc}/{config.POWERCUT_ONLINE_CONFIRMATIONS}) "
                          f"-> waiting before closing powercut")
            else:
                database.close_open_powercut()
                latest_state["zero_powercut_confirmations"] = 0
                latest_state["zero_cut_started_at"] = None
                latest_state["online_confirmations"] = 0

            latest_state["night_mode"] = False
            latest_state["last_reading"] = reading
            latest_state["last_error"] = None
            latest_state["status"] = "online"
            latest_state["offline_since"] = None
            latest_state["last_successful_reading_at"] = now_iso
            still_out = (
                zero_production_outage
                and latest_state["zero_powercut_confirmations"]
                >= config.POWERCUT_ZERO_THRESHOLD
            )
            if still_out or (prev_offline and not recovered):
                # Confirmed ongoing outage, or still inside the recovery grace
                # window: keep the offline UI state -- the generic "success"
                # assignments above would otherwise clear it. The anchor time
                # keeps its original value so the offline timer neither jumps
                # forward nor disappears mid-cut.
                latest_state["status"] = "offline"
                latest_state["offline_since"] = (
                    prev_offline_since or latest_state["zero_cut_started_at"]
                    or now_iso
                )

            await manager.broadcast({
                "type": "reading",
                "night_mode": False,
                "data": reading,
                **status_snapshot(),
            })

        except Exception as e:
            err_msg = str(e)
            now_iso = datetime.datetime.now(datetime.timezone.utc).isoformat()
            print(f"[{now_iso}] Read Error: {err_msg}")
            latest_state["last_error"] = err_msg
            latest_state["consecutive_error_count"] += 1
            # Episode-based history for the sidebar's error counter/popup
            # (consecutive identical failures collapse server-side). Must
            # never take the polling loop down with it.
            try:
                database.log_error(err_msg, now_iso)
            except Exception as log_exc:
                print(f"[{now_iso}] error-log write failed: {log_exc}")

            # Only a run of POWERCUT_ERROR_THRESHOLD consecutive daytime
            # errors counts as a powercut; shorter glitches stay visible via
            # last_error but never flip the status or open a DB row. Before
            # recording we ping both the always-on check device and the
            # inverter itself: the check device answers -> mains are fine
            # (glitch); check device down but inverter still answering ->
            # inverter/dongle issue, keep waiting; both down -> real cut.
            # Re-evaluated on every error past the threshold so the "waiting"
            # case can still resolve once the inverter finally dies.
            if latest_state["status"] != "offline" and (
                latest_state["consecutive_error_count"] >= config.POWERCUT_ERROR_THRESHOLD
            ):
                if config.POWERCUT_CHECK_IP and await _ping(config.POWERCUT_CHECK_IP):
                    # The rest of the circuit still has power: inverter/dongle
                    # glitch, not a powercut.
                    print(f"[{now_iso}] Modbus error, check IP reachable "
                          f"-> not a powercut")
                elif config.INVERTER_IP and await _ping(config.INVERTER_IP):
                    print(f"[{now_iso}] Modbus error, check IP down but "
                          f"inverter still reachable -> waiting")
                else:
                    print(f"[{now_iso}] Modbus error, both unreachable "
                          f"-> recording powercut")
                    database.record_powercut_start(err_msg)
                    latest_state["offline_since"] = now_iso
                    latest_state["status"] = "offline"
                    # Fresh cut: any credit from a prior recovery grace
                    # window must not carry over.
                    latest_state["online_confirmations"] = 0
            await manager.broadcast({
                "type": "error",
                "message": err_msg,
                "timestamp": now_iso,
                **status_snapshot(),
            })
            await asyncio.sleep(config.ERROR_RETRY_DELAY)
            continue

        await asyncio.sleep(config.POLL_DELAY)


# ---------------------------------------------------------------------------
# App lifecycle
# ---------------------------------------------------------------------------
@asynccontextmanager
async def lifespan(app: FastAPI):
    database.init_db()
    database.start_writer_thread()
    # If the previous run died mid-powercut (e.g. the host lost power), the
    # open row tells us we were offline; keep that state until a successful
    # reading closes it.
    open_cut = database.get_open_powercut()
    if open_cut:
        latest_state["status"] = "offline"
        latest_state["offline_since"] = open_cut["started_at"]
        latest_state["last_error"] = open_cut["last_error"]
    # Daily maintenance (downsampling + retention + weekly VACUUM) runs on its
    # own daemon thread so it can never block the async polling loop.
    database.start_maintenance_thread()
    # Weather-history backfill gets a startup pass too: the daily maintenance
    # scheduler would otherwise leave a fresh deploy empty until the next
    # MAINTENANCE_HOUR slot. The run is idempotent and near-free when nothing
    # is missing (one small SQL scan, zero HTTP), so firing it per boot is
    # harmless -- and picks up newly published archive days sooner.
    if config.WEATHER_HISTORY_ENABLED:
        async def _startup_weather_backfill():
            try:
                summary = await asyncio.to_thread(weather_history.backfill)
                if summary.get("chunks_requested"):
                    print(f"[WEATHER HISTORY] startup: {summary}")
            except Exception as e:
                print(f"[WEATHER HISTORY] startup backfill failed: {e}")
        asyncio.create_task(_startup_weather_backfill())
    task = asyncio.create_task(polling_loop())
    try:
        yield
    finally:
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass
        await asyncio.to_thread(inverter.close_client)
        database.stop_writer_thread()
        # join() blocks briefly -- keep it off the event loop.
        await asyncio.to_thread(database.stop_maintenance_thread)


app = FastAPI(title="Solar Dashboard", lifespan=lifespan)

class BillsBodyLimit:
    """
    Caps request bodies on the bills/costs write routes before anything
    reads them: multipart uploads at the PDF limit plus room for the form
    fields, JSON at 256 KB. A missing Content-Length is refused (browsers
    always send it), so an oversize upload is never parsed or spooled.
    """

    JSON_LIMIT = 256 * 1024
    UPLOAD_LIMIT = bill_pdf.MAX_PDF_BYTES + 256 * 1024

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if (scope["type"] == "http" and scope["method"] in ("POST", "PUT")
                and scope["path"].startswith(("/api/bills", "/api/costs"))):
            headers = dict(scope["headers"])
            multipart = headers.get(b"content-type", b"").lower().startswith(b"multipart/")
            limit = self.UPLOAD_LIMIT if multipart else self.JSON_LIMIT
            length = headers.get(b"content-length")
            problem = None
            if length is None:
                if multipart or headers.get(b"transfer-encoding"):
                    problem = (411, "Upload size unknown: Content-Length is required")
            elif not length.isdigit() or int(length) > limit:
                problem = (413, f"The PDF is larger than {bill_pdf.MAX_PDF_BYTES // (1024 * 1024)} MB"
                           if multipart else "Request body too large")
            if problem:
                response = JSONResponse({"detail": problem[1]}, status_code=problem[0])
                await response(scope, receive, send)
                return
        await self.app(scope, receive, send)


app.add_middleware(BillsBodyLimit)

# CORS: any origin may read (GET). Writes need the custom X-Dashboard-Token
# header, which forces a preflight; with only GET allowed (and no custom
# headers) the preflight fails, so other sites can't write even with a token.
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["GET"],
)


# ---------------------------------------------------------------------------
# WebSocket endpoint
# ---------------------------------------------------------------------------
@app.websocket("/ws")
async def websocket_endpoint(websocket: WebSocket):
    await manager.connect(websocket)
    try:
        # Send current state immediately on connect
        sun_info = await asyncio.to_thread(inverter.get_sun_info)
        await websocket.send_json({
            "type": "init",
            "night_mode": latest_state["night_mode"],
            "last_reading": latest_state["last_reading"],
            "last_error": latest_state["last_error"],
            "sun": sun_info,
            **status_snapshot(),
        })
        while True:
            # We don't expect incoming messages, but keep the connection alive
            # and detect disconnects promptly.
            await websocket.receive_text()
    except WebSocketDisconnect:
        manager.disconnect(websocket)
    except Exception:
        manager.disconnect(websocket)


# ---------------------------------------------------------------------------
# REST endpoints
# ---------------------------------------------------------------------------
@app.get("/api/history")
async def api_history(
    range: str = Query("24h", description="1h | today | 24h | 7d | all"),
):
    try:
        if range == "today":
            # Current solar day (sunrise -> now/sunset), not a rolling 24h.
            # The sun window is included so the frontend can bound the chart
            # axis without duplicating sunrise/sunset logic client-side.
            sun_info = await asyncio.to_thread(solar.get_today_window)
            rows = await asyncio.to_thread(
                database.get_history_between, sun_info["since"], None
            )
            return {
                "range": range,
                "count": len(rows),
                "readings": rows,
                "sun": sun_info,
            }
        rows = await asyncio.to_thread(database.get_history, range)
    except ValueError as e:
        return {"error": str(e)}
    return {"range": range, "count": len(rows), "readings": rows}


@app.get("/api/history/solar-sessions")
async def api_solar_sessions(
    days: int = Query(7, ge=1, le=30),
    bin: int = Query(60, description="Bucket width in seconds: 60 | 300 | 900"),
):
    """
    Daylight sessions for the last N local dates, each normalized to its own
    sunrise. Powers the 7D solar-day view; days without data come back with
    an empty bucket list rather than fabricated values. `bin` selects the
    aggregation width (900 = 15-minute buckets for the sequential timeline);
    buckets failing the minimum-coverage rule are omitted.
    """
    try:
        return await asyncio.to_thread(solar.get_solar_sessions, days, bin)
    except ValueError as e:
        return {"error": str(e)}


@app.get("/api/history/solar-profile")
async def api_solar_profile(bin_minutes: int = Query(5, ge=1, le=30)):
    """
    Long-term average power vs position within the solar day, aggregated
    server-side over all historical daylight readings. Deliberately distinct
    from /api/daily-summary (date -> kWh totals).
    """
    return await asyncio.to_thread(solar.get_solar_profile, bin_minutes)


@app.get("/api/insights/peak")
async def api_insights_peak(
    range: str = Query("all", description="1h | today | 7d | all"),
):
    """
    Peak Production insight, computed server-side as MAX(raw solar_input)
    over the full-resolution readings table -- never from chart aggregates.

    1h    -> the last rolling hour (same window as /api/history?range=1h)
    today -> today's solar-session window (sunrise onward)
    7d    -> the last 7 local calendar days
    all   -> entire raw history

    The returned timestamp is the original record time of the maximum row.
    """
    if range == "today":
        since = (await asyncio.to_thread(solar.get_today_window))["since"]
    elif range == "1h":
        # Same rolling cutoff the history endpoint uses for 1h: now - 1 hour.
        since = (
            datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(hours=1)
        ).isoformat()
    elif range == "7d":
        # The 7D view covers the last 7 local dates; start at their midnight.
        since = await asyncio.to_thread(database.local_days_ago_start_utc, 6)
    elif range == "all":
        since = None
    else:
        return {"error": f"Unknown range '{range}'. Use one of: 1h, today, 7d, all."}
    peak = await asyncio.to_thread(database.get_peak_solar_input, since)
    return {"range": range, **(peak or {})}


@app.get("/api/insights/temperature")
async def api_insights_temperature(
    bin_minutes: int = Query(
        15, ge=5, le=60,
        description="Width of the time-of-day temperature bins in minutes",
    ),
):
    """
    Inverter temperature analytics over daylight readings only:

      by_time_of_day  avg/max internal temperature vs seconds-after-sunrise
                      bins (same shape as the solar profile; raw-detail
                      window only)
      by_output       readings banded by DC solar_input (100 W bands) with
                      avg/max temperature, avg AC power and the
                      energy-weighted DC->AC efficiency SUM(P_ac)/SUM(P_dc)
                      per band -- reveals derating at high output + heat
      records         today's max (sunrise cutoff), all-time max and the
                      hottest day on record (readings_daily covers history
                      beyond the raw retention window)

    Cached in-process per bin size for 15 minutes. The temperature register
    is the inverter's internal/heatsink sensor, NOT ambient air.
    """
    return await asyncio.to_thread(solar.get_temperature_analytics, bin_minutes)


@app.get("/api/today/projection")
async def api_today_projection():
    """
    Today's projected finish for the Power Over Time "Today" view: live
    e_today + the expected remainder of the solar day according to the
    long-term average-day profile (cached in-process; see solar.py).

    Returns current/projected/typical kWh totals, pace_ratio against the
    typical day, seconds-after-sunrise of "now", and the typical-day curve
    [{o: seconds after sunrise, w: avg AC watts}] for the dashed chart
    overlay. `day_count` lets the UI degrade honestly: fewer than 3 days of
    history means no meaningful "typical day" yet.
    """
    return await asyncio.to_thread(solar.get_today_projection)


@app.get("/api/daily-summary")
async def api_daily_summary():
    rows = await asyncio.to_thread(database.get_daily_summary)
    return {"days": rows}


@app.get("/api/generation/summary")
async def api_generation_summary():
    """
    Generation KPI strip: kWh totals for today / yesterday / this week
    (Monday-today) / this month / this year, plus both lifetime figures --
    `calculated_total` (sum of stored daily energy) and `inverter_lifetime`
    (the inverter's own e_total counter), which can differ slightly.

    Also carries an `impact` block for the Savings & Impact panel: lifetime
    savings/CO2 follow the inverter's own e_total counter (Inverter
    Lifetime), month/year use the stored day buckets, and all money figures
    apply ELECTRICITY_TARIFF live (CO2 uses GRID_CO2_KG_PER_KWH). When the
    tariff is unset or <= 0 it degrades to `{"enabled": false}` so the UI
    can hide the panel.
    """
    return await asyncio.to_thread(database.get_generation_summary)


@app.get("/api/generation/stats")
async def api_generation_stats(
    from_: Optional[str] = Query(None, alias="from", description="YYYY-MM-DD"),
    to_: Optional[str] = Query(None, alias="to", description="YYYY-MM-DD"),
):
    """
    Range-selectable yield stats: total kWh, average per day and best/worst
    day over [from, to]. Only days that actually have generation data count.
    `to` must be <= today (local) and `from` >= the first day in the
    database; when omitted, the last 30 days ending today are used. Every
    response echoes min_date/max_date -- the full available range -- so the
    frontend can constrain its date pickers.
    """
    try:
        return await asyncio.to_thread(database.get_generation_stats, from_, to_)
    except ValueError as e:
        return {"error": str(e)}


@app.get("/api/generation/monthly")
async def api_generation_monthly(
    months: int = Query(
        24, ge=1, le=1200, description="Return the most recent N months"
    ),
):
    """
    Monthly energy totals (kWh) for the Monthly Energy chart, bucketed from
    the exact same day series as the KPI strip / Daily Energy Log
    (readings_daily.energy_kwh + still-raw recent days grouped on the fly as
    MAX(e_today)). Each month carries days_with_data so gap months can be
    annotated; yoy_available turns true once a same-month-last-year
    comparison exists (>= 13 months of history).
    """
    return await asyncio.to_thread(database.get_generation_monthly, months)


@app.get("/api/weather/correlation")
async def api_weather_correlation():
    """
    Weather <-> production correlation for the Weather Impact panel: daily
    energy (the exact same day series as the KPI strip / Daily Energy Log)
    joined against the archived Open-Meteo weather days that the maintenance
    thread's backfill job stores in readings_weather_daily.

    Returns clear/partly/cloudy class buckets by mean cloud cover
    (clear <25%, partly 25-60%, cloudy >60%) with avg/best/worst per bucket,
    the raw matched-day scatter points [{date, kwh, cloud, rain}], a Pearson
    r between cloud cover and energy, and coverage fields (matched_days vs
    total_generation_days) so the UI can degrade honestly while the backfill
    is young. `enabled` mirrors WEATHER_HISTORY_ENABLED so the UI can hide
    the feature when the archive fetch is opted out.
    """
    payload = await asyncio.to_thread(database.get_weather_correlation)
    payload["enabled"] = config.WEATHER_HISTORY_ENABLED
    return payload


@app.get("/api/db-status")
async def api_db_status():
    """Database health: file size, row counts, last maintenance, retention."""
    return await asyncio.to_thread(database.get_db_status)


@app.get("/api/export")
async def api_export(
    range: str = Query("all", description="1h | today | 24h | 7d | all"),
):
    try:
        if range == "today":
            sun_info = await asyncio.to_thread(solar.get_today_window)
            rows = await asyncio.to_thread(
                database.get_history_between, sun_info["since"], None
            )
            csv_text = await asyncio.to_thread(database.export_rows_to_csv, rows)
        else:
            csv_text = await asyncio.to_thread(database.export_csv, range)
    except ValueError as e:
        return {"error": str(e)}
    filename = f"solar_export_{range}.csv"
    return StreamingResponse(
        iter([csv_text]),
        media_type="text/csv",
        headers={"Content-Disposition": f"attachment; filename={filename}"},
    )


@app.get("/api/status")
async def api_status():
    sun_info = await asyncio.to_thread(inverter.get_sun_info)
    return {
        "night_mode": latest_state["night_mode"],
        "last_reading": latest_state["last_reading"],
        "last_error": latest_state["last_error"],
        **status_snapshot(),
        "connected_clients": len(manager.active),
        "sun": sun_info,
    }


@app.get("/api/powercuts")
async def api_powercuts(
    range: str = Query("lifetime", description="today | 7d | 30d | lifetime"),
):
    """Number of powercut events in the requested window."""
    try:
        count = await asyncio.to_thread(database.get_powercut_count, range)
    except ValueError as e:
        return {"error": str(e)}
    return {"range": range, "count": count}


@app.get("/api/errors")
async def api_errors(
    limit: int = Query(50, ge=1, le=200, description="Max episodes to return"),
):
    """Recent inverter error episodes, newest first (bounded history)."""
    errors = await asyncio.to_thread(database.get_recent_errors, limit)
    return {"errors": errors, "retention_days": database.ERROR_LOG_RETENTION_DAYS}


@app.get("/api/sun")
async def api_sun():
    """Next sunrise/sunset times and countdowns for the configured location."""
    return await asyncio.to_thread(inverter.get_sun_info)


@app.get("/api/weather")
async def api_weather():
    """
    Current weather + a short forecast for the configured location, from a
    normalized provider chain: OpenWeatherMap when OPENWEATHER_API_KEY is
    set (primary), otherwise/automatically Open-Meteo (no key). Cached
    server-side for a few minutes. 502 when every provider fails.
    """
    try:
        return await asyncio.to_thread(weather.get_weather)
    except weather.WeatherUnavailableError as e:
        raise HTTPException(status_code=502, detail=f"Weather unavailable: {e}")


@app.get("/api/forecast/tomorrow")
async def api_forecast_tomorrow():
    """
    Expected tomorrow kWh via provider-agnostic daylight derate of the
    typical day (see weather.get_tomorrow_estimate): works with an OWM key
    set AND unset (Open-Meteo fallback). Daylight-only (tomorrow's
    sunrise->sunset) so night clouds don't dilute; day_count < 3, provider
    fail or empty forecast degrades to expected_kwh None so the UI can hide
    honestly. Cached server-side for 1 hour.
    """
    return await asyncio.to_thread(weather.get_tomorrow_estimate)


# ---------------------------------------------------------------------------
# Bills & payback (see bills.py). Reads follow the to_thread pattern above;
# writes are plain `def` so FastAPI runs them in its threadpool and file /
# DB work never blocks the event loop or the live WebSocket.
# ---------------------------------------------------------------------------
def require_write_token(
    x_dashboard_token: Optional[str] = Header(None, alias="X-Dashboard-Token"),
):
    if not config.WRITE_TOKEN:
        raise HTTPException(status_code=403, detail="Writes are disabled: set WRITE_TOKEN in .env")
    if not x_dashboard_token or not secrets.compare_digest(
        x_dashboard_token.encode("utf-8"), config.WRITE_TOKEN.encode("utf-8")
    ):
        raise HTTPException(status_code=401, detail="Missing or wrong write token")


def _bills_call(fn, *args):
    try:
        return fn(*args)
    except bills.BillsError as e:
        raise HTTPException(status_code=e.status, detail=e.message)
    except sqlite3.OperationalError as e:
        if "locked" in str(e).lower() or "busy" in str(e).lower():
            raise HTTPException(status_code=503, detail="Database is busy, try again in a moment")
        raise


_WRITE = [Depends(require_write_token)]


@app.get("/api/payback")
async def api_payback():
    """Payback summary, per-bill savings, banked units and the Jan-Mar expiry reminder."""
    return await asyncio.to_thread(_bills_call, bills.payback)


@app.get("/api/bills")
async def api_bills():
    """Every bill with computed savings and checks (newest first) plus FY groups."""
    return await asyncio.to_thread(_bills_call, bills.list_bills)


@app.get("/api/bills/{bill_id}")
async def api_bill(bill_id: int):
    return await asyncio.to_thread(_bills_call, bills.get_bill, bill_id)


async def _read_upload(request: Request, fields: tuple) -> tuple[dict, Optional[bytes]]:
    """(text fields, pdf bytes) from a multipart body; the size cap ran in BillsBodyLimit."""
    try:
        form = await request.form(max_files=1, max_fields=len(fields) + 1)
    except Exception:
        raise HTTPException(status_code=400, detail="Couldn't read the upload")
    try:
        values = {k: form.get(k) for k in fields}
        upload = form.get("pdf")
        data = await upload.read(bill_pdf.MAX_PDF_BYTES + 1) if isinstance(upload, UploadFile) else None
    finally:
        await form.close()
    return values, data


async def _read_bill_body(request: Request) -> tuple[Any, Optional[bytes]]:
    """(bill fields, pdf bytes or None) from JSON, or multipart `bill` (JSON) + `pdf`."""
    if request.headers.get("content-type", "").lower().startswith("multipart/form-data"):
        values, data = await _read_upload(request, ("bill",))
        try:
            payload = json.loads(values["bill"]) if isinstance(values["bill"], str) else None
        except ValueError:
            payload = None
        if payload is None:
            raise HTTPException(status_code=400, detail="The upload is missing the bill fields")
        return payload, data
    try:
        return await request.json(), None
    except ValueError:
        raise HTTPException(status_code=400, detail="Expected a JSON object with the bill fields")


# Create, edit and parse read the body themselves (JSON or multipart), so
# they are async; the token dependency runs before any body is read, and
# every blocking step (PDF parsing, file and DB writes) goes to a worker
# thread.
@app.post("/api/bills", status_code=201, dependencies=_WRITE)
async def api_create_bill(request: Request):
    """Create a bill from JSON fields, or multipart: `bill` (JSON fields) + `pdf`."""
    payload, data = await _read_bill_body(request)
    return await asyncio.to_thread(_bills_call, bills.create_bill, payload, data)


@app.put("/api/bills/{bill_id}", dependencies=_WRITE)
async def api_update_bill(bill_id: int, request: Request):
    """Edit a bill (JSON); multipart with a `pdf` also attaches or replaces its PDF."""
    payload, data = await _read_bill_body(request)
    return await asyncio.to_thread(_bills_call, bills.update_bill, bill_id, payload, data)


@app.post("/api/bills/parse", dependencies=_WRITE)
async def api_parse_bill(request: Request, exclude: Optional[int] = Query(None)):
    """
    Multipart `pdf` -> parsed bill fields + warnings for review. Stores
    nothing. `exclude` = the bill being edited (no duplicate warning for it).
    """
    if not request.headers.get("content-type", "").lower().startswith("multipart/form-data"):
        raise HTTPException(status_code=400, detail="Upload the bill PDF as multipart form data")
    _, data = await _read_upload(request, ())
    if data is None:
        raise HTTPException(status_code=400, detail="No PDF in the upload")
    return await asyncio.to_thread(_bills_call, bills.parse_upload, data, exclude)


@app.get("/api/bills/{bill_id}/pdf")
async def api_bill_pdf(bill_id: int):
    """The stored PDF, inline, for the browser's own viewer."""
    path, name = await asyncio.to_thread(_bills_call, bills.pdf_for, bill_id)
    return FileResponse(
        path, media_type="application/pdf", filename=name, content_disposition_type="inline",
        # no-store: the browser must not keep a copy of the bill (it has the
        # consumer's name and address) in its disk cache.
        headers={"X-Content-Type-Options": "nosniff", "Cache-Control": "no-store"},
    )


@app.get("/api/bills/{bill_id}/pdf/pages/{page}")
async def api_bill_pdf_page(bill_id: int, page: int = Path(ge=1, le=500)):
    """
    One page of the stored PDF as a WebP image, for browsers without an
    inline PDF viewer. X-Page-Count tells the page how many pages to ask for.
    """
    image, count = await asyncio.to_thread(_bills_call, bills.pdf_page_image, bill_id, page)
    return Response(
        image, media_type="image/webp",
        # no-store for the same reason as the PDF itself.
        headers={"X-Content-Type-Options": "nosniff", "Cache-Control": "no-store", "X-Page-Count": str(count)},
    )


@app.delete("/api/bills/{bill_id}", dependencies=_WRITE)
def api_delete_bill(bill_id: int):
    return _bills_call(bills.delete_bill, bill_id)


@app.get("/api/costs")
async def api_costs():
    """Manual cost entries (with the default-date rule applied) plus one-off solar charges on bills."""
    return await asyncio.to_thread(_bills_call, bills.list_costs)


@app.get("/api/costs/{cost_id}")
async def api_cost(cost_id: int):
    return await asyncio.to_thread(_bills_call, bills.get_cost, cost_id)


@app.post("/api/costs", status_code=201, dependencies=_WRITE)
def api_create_cost(payload: Any = Body(None)):
    return _bills_call(bills.create_cost, payload)


@app.put("/api/costs/{cost_id}", dependencies=_WRITE)
def api_update_cost(cost_id: int, payload: Any = Body(None)):
    return _bills_call(bills.update_cost, cost_id, payload)


@app.delete("/api/costs/{cost_id}", dependencies=_WRITE)
def api_delete_cost(cost_id: int):
    return _bills_call(bills.delete_cost, cost_id)


# ---------------------------------------------------------------------------
# Serve the frontend
# ---------------------------------------------------------------------------
app.mount("/", StaticFiles(directory="frontend", html=True), name="frontend")


if __name__ == "__main__":
    import uvicorn
    uvicorn.run("main:app", host=config.HOST, port=config.PORT)
