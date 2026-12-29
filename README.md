<div align="center">

# ☀️ Solar Dashboard

**A self-hosted, real-time monitoring dashboard for your Modbus TCP solar inverter.**

Live power, solar-day charts, energy history, weather impact and savings,
all stored on your own machine and served from your home network.

![Python](https://img.shields.io/badge/Python-3.10+-3776AB?logo=python&logoColor=white)
![FastAPI](https://img.shields.io/badge/FastAPI-WebSocket-009688?logo=fastapi&logoColor=white)
![SQLite](https://img.shields.io/badge/SQLite-local%20history-003B57?logo=sqlite&logoColor=white)
![Chart.js](https://img.shields.io/badge/Chart.js-vendored-FF6384?logo=chartdotjs&logoColor=white)
![No build step](https://img.shields.io/badge/frontend-no%20build%20step-F7DF1E?logo=javascript&logoColor=black)

[Screenshots](#-screenshots) ·
[Features](#-features) ·
[Quick start](#-quick-start) ·
[Configuration](#%EF%B8%8F-configuration) ·
[How it works](#-how-it-works) ·
[API](#-rest-api)

</div>

---

## 📸 Screenshots

<table>
  <tr>
    <th width="50%">☀️ Daytime · live readings</th>
    <th width="50%">🌙 Nighttime · inverter asleep</th>
  </tr>
  <tr>
    <td><img src="docs/screenshots/day-desktop.png" alt="Desktop Live view during the day, showing live output and today's production"></td>
    <td><img src="docs/screenshots/night-desktop.png" alt="Desktop Live view at night, with the inverter asleep and a countdown to sunrise"></td>
  </tr>
  <tr>
    <td align="center"><img src="docs/screenshots/day-mobile.png" width="300" alt="Mobile Live view during the day"></td>
    <td align="center"><img src="docs/screenshots/night-mobile.png" width="300" alt="Mobile Live view at night"></td>
  </tr>
</table>

<sub>Desktop (1280×800) on top, mobile (393×873) below. Screenshots use simulated inverter data.</sub>

---

## ✨ Features

### ⚡ Live

- **Real-time push.** Every reading (every 5 s by default) is sent to the browser over a WebSocket the moment it arrives.
- **Power Over Time** chart with `1H`, `Today`, `7D` and `All` views, shaped around solar days (sunrise to sunset).
- **"On pace for X kWh"** projection that compares today against your typical day, drawn as a dashed overlay.
- **Live output gauge**, stat tiles with sparklines, and a **sun-path arc** with sunrise/sunset countdowns.
- **Inverter status** (Online / Unreachable / Night) with **power-cut detection** and an error history log.
- **Weather chip** with current conditions, a short forecast and an estimate of tomorrow's yield.

### 📈 Archive

- **Generation summary** for Today, Yesterday, Week, Month, Year and Lifetime, with week-over-week and month-over-month change.
- **Daily Energy Log**, a GitHub-style **year heatmap**, a **cumulative energy** line and **monthly totals** with year-over-year comparison.
- **Weather Impact** panel that shows how much clouds cost your install, based on archived daily weather.

### 💡 Studio

- **Average daily yield** with best and worst day over any date range.
- **Conversion loss** (DC solar input vs AC output) and peak production.
- **Savings & CO₂ avoided**, using a flat tariff or telescopic slab billing.
- **Inverter temperature** analysis, including heat derating at high output.

### 🧩 Everywhere

- Works on phones (bottom tab bar, pull-to-refresh) and desktops (sidebar navigation).
- Light and dark themes. Views have deep links (`#/live`, `#/trends`, `#/insights`).
- **CSV export** of raw readings for any range.

---

## 🤔 Why not just use the vendor app?

| | Vendor app / portal | Solar Dashboard |
|---|---|---|
| **Updates** | Polls on its own schedule, often lags | Pushes every reading live |
| **History** | Limited or aggregated, lives in the cloud | Every reading in a local SQLite file you own |
| **Your data** | Charts and PDF reports | Raw CSV export and a REST API |
| **Internet** | Needed for every view | Not needed; runs entirely on your LAN |
| **Customising** | Wait for vendor updates | Plain Python and HTML you can edit |

This is a monitoring layer. It does not replace the vendor app for remote firmware updates or support tooling.

---

## 🔌 Supported hardware

Built and tested against the **Polycab PSIS-3K6**, a 3.6 kW single-phase on-grid inverter, connected over Modbus TCP.

The register map in `inverter.py` (holding registers from address `4097`, 60 registers) is specific to this model and firmware. Other inverters will likely need their registers remapped; check your inverter's Modbus documentation.

---

## 🚀 Quick start

**1. Install**

```bash
git clone https://github.com/spaulll/polycab-solar-dashboard.git
cd polycab-solar-dashboard
pip install -r requirements.txt
```

**2. Configure**

```bash
cp .env.example .env
nano .env
```

At minimum, set `INVERTER_IP` and your location: `CITY`, `COUNTRY`, `TIMEZONE`, `LATITUDE`, `LONGITUDE`. The location drives the sunrise/sunset logic.

**3. Run**

```bash
python main.py
```

Open **http://localhost:8000**, or `http://<machine-ip>:8000` from your phone on the same network.

The backend also serves the frontend, so there is nothing else to start. The SQLite database (`solar_data.db`) is created automatically on first run.

---

## ⚙️ Configuration

All settings live in `.env` (see [`.env.example`](.env.example) for every option with comments). Real environment variables override `.env`, and `.env` overrides the defaults in `config.py`. `.env` is gitignored, so your inverter IP and home coordinates stay out of version control.

| Setting | Default | Purpose |
|---|---|---|
| `INVERTER_IP`, `MODBUS_PORT` | `192.168.1.100`, `502` | Inverter Modbus TCP address |
| `POLL_DELAY` | `5.0` | Seconds between readings |
| `CITY`, `TIMEZONE`, `LATITUDE`, `LONGITUDE` | New Delhi | Sunrise/sunset night mode and solar-day charts |
| `RETENTION_DAYS` | `60` | Days of full-resolution data kept; older data is rolled up into hourly and daily tables |
| `ELECTRICITY_TARIFF`, `CURRENCY_SYMBOL` | `8.0`, `₹` | Money saved per kWh. Set the tariff to `0` to hide the Savings panel |
| `GRID_CO2_KG_PER_KWH` | `0.72` | Grid emission factor for CO₂ avoided |
| `PLANT_CAPACITY_KWP` | `0` (off) | Installed panel capacity in kWp. Enables kWh/kWp and capacity factor |
| `OPENWEATHER_API_KEY` | empty | Optional. Without a key, the free Open-Meteo API is used |
| `WEATHER_HISTORY_ENABLED` | `true` | Nightly weather archive download for the Weather Impact panel |
| `POWERCUT_CHECK_IP` | empty | An always-on device on the same circuit, used to confirm power cuts |
| `HOST`, `PORT` | `0.0.0.0`, `8000` | Server bind address |

<details>
<summary><b>Power-cut detection tuning</b></summary>

<br>

A power cut is recorded in two situations:

- Modbus fails `POWERCUT_ERROR_THRESHOLD` times in a row (default `5`) **and** both the check IP and the inverter are unreachable.
- The inverter still answers on residual power but reports no production (`≤ POWERCUT_ZERO_POWER_W`, default `5` W) for `POWERCUT_ZERO_THRESHOLD` reads (default `3`) **while** the check IP is down.

A cut closes after `POWERCUT_ONLINE_CONFIRMATIONS` healthy reads (default `3`), so one noisy reading can't end an outage early. Errors at night are ignored. An open outage survives restarts of the dashboard host.

If `POWERCUT_CHECK_IP` is empty, a cut is recorded after the error threshold alone and zero-production detection is off.

</details>

<details>
<summary><b>Slab (telescopic) tariff billing</b></summary>

<br>

Set `TARIFF_TYPE=telescopic` and provide slabs as JSON to estimate this month's bill offset:

```env
TARIFF_TYPE=telescopic
TARIFF_SLABS=[{"upto":34,"rate":5.04},{"upto":60,"rate":6.33},{"upto":100,"rate":7.12},{"upto":200,"rate":7.52},{"upto":300,"rate":7.69},{"upto":null,"rate":9.22}]
```

The example is WBSEDCL Urban A(DM-U) 2025-26. Check the rates against your own bill; fixed charges and fuel surcharges are not included. Empty or invalid slabs fall back to the flat `ELECTRICITY_TARIFF`.

</details>

---

## 🧠 How it works

```mermaid
flowchart LR
    INV["☀️ Inverter<br/>Modbus TCP"] -->|every 5 s| POLL["Polling loop<br/>(asyncio)"]
    POLL -->|queue| DB[("SQLite")]
    POLL -->|push| WS["WebSocket /ws"]
    DB --> API["REST API"]
    WX["Open-Meteo /<br/>OpenWeatherMap"] --> API
    WS --> UI["🖥️ Browser dashboard"]
    API --> UI
```

- **Polling.** A background task reads the inverter every `POLL_DELAY` seconds. At night (computed with `astral` for your location) it sleeps until sunrise instead.
- **Non-blocking.** Modbus reads run in a worker thread, and readings go through a queue to a dedicated SQLite writer thread, so the WebSocket never stalls.
- **Resilient.** If the inverter is unreachable, the error is logged and broadcast, and polling retries after `ERROR_RETRY_DELAY`. Gaps longer than 5 minutes show as breaks in the charts and are never interpolated.
- **Long-term storage.** A nightly maintenance job rolls old raw readings into hourly and daily tables, backfills archived weather, and runs a weekly `VACUUM`.
- **Plain frontend.** Native ES modules, no bundler and no npm. Chart.js is vendored locally, so no CDN is needed. Edit a file and reload the browser.

---

## 📁 Project structure

```
solar-dashboard/
├── main.py              # FastAPI app: WebSocket, REST API, polling loop
├── inverter.py          # Modbus reads, register map, sunrise/sunset night mode
├── database.py          # SQLite schema, background writer, queries, CSV export
├── solar.py             # Solar-day sessions and profiles for the charts
├── weather.py           # Current weather + forecast (OpenWeatherMap / Open-Meteo)
├── weather_history.py   # Nightly archived-weather backfill
├── config.py            # Settings loaded from .env / environment
├── deploy.sh            # Pull, install dependencies, restart the systemd service
├── backup.sh            # Scheduled SQLite backups (interactive setup)
└── frontend/
    ├── index.html
    ├── styles.css
    ├── js/              # One ES module per panel or feature
    └── vendor/          # Chart.js + date adapter
```

---

## 📡 REST API

| Endpoint | Returns |
|---|---|
| `WS /ws` | Live readings and inverter status |
| `GET /api/status` | Inverter state (`online` / `offline` / `night`), last reading and error |
| `GET /api/history?range=1h\|today\|24h\|7d\|all` | Raw readings for a range |
| `GET /api/history/solar-sessions?days=N&bin=60\|300\|900` | Daylight readings bucketed by time after sunrise |
| `GET /api/history/solar-profile?bin_minutes=M` | Long-term average power across the solar day |
| `GET /api/today/projection` | Today's projected final kWh vs a typical day |
| `GET /api/daily-summary` | kWh per day |
| `GET /api/generation/summary` | Today / week / month / year / lifetime kWh, deltas, savings, capacity metrics |
| `GET /api/generation/stats?from=&to=` | Average, best and worst day in a date range |
| `GET /api/generation/monthly?months=N` | kWh per month with year-over-year availability |
| `GET /api/insights/peak?range=1h\|today\|7d\|all` | Peak solar input and when it happened |
| `GET /api/insights/temperature` | Inverter temperature by time of day and by output level |
| `GET /api/weather` | Current weather and short forecast |
| `GET /api/forecast/tomorrow` | Expected kWh for tomorrow |
| `GET /api/weather/correlation` | Production on clear vs cloudy days |
| `GET /api/sun` | Today's sunrise/sunset and countdowns |
| `GET /api/powercuts?range=today\|7d\|30d\|lifetime` | Number of power cuts |
| `GET /api/errors?limit=50` | Recent inverter error episodes |
| `GET /api/db-status` | Database size, row counts, last maintenance |
| `GET /api/export?range=...` | CSV download |

FastAPI also serves interactive docs at **`/docs`**.

---

## 🛠️ Tips

- **Reset all history:** stop the server and delete `solar_data.db`.
- **Run as a service:** `./deploy.sh` on the host pulls the latest code, installs dependencies into a `venv`, and offers to create a systemd unit on first run.
- **Back up the database:** `./backup.sh` runs a setup wizard for scheduled snapshots.

---

## 🔒 Security

The dashboard is built for a single trusted home network. It has **no authentication, no HTTPS and no rate limiting**, and CORS is open (`*`). Don't expose it to the internet directly. If you need remote access, use a VPN or an authenticated reverse proxy.

---

<div align="center">

Built as a hobby project with help from [Claude](https://claude.ai).

</div>
