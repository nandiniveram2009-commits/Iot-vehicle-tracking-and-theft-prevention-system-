# IoT Vehicle Tracking & Theft Prevention System

A real-time GPS vehicle telematics, geofencing, and remote engine immobilization system powered by **ESP32**, **NEO-6M GPS**, **MQTT**, and a **live browser dashboard** (with a built-in **Browser Hardware Simulator** so you can test live map tracking, geofence alerts, and remote engine locking directly in the browser without needing physical hardware connected).

---

# iot-vehicle-tracking-system/
├── firmware/
│   └── esp32_tracker.ino
├── frontend/
│   ├── index.html
│   ├── style.css
│   └── app.js
└── README.md


## Key Features

- **Live GPS Tracking:** Streams latitude, longitude, speed (km/h), and satellite count over MQTT.
- **Remote Engine Lock / Unlock:** Controls an ignition/starter relay remotely from the web dashboard.
- **Speed-Safety Interlock:** Prevents cutting the engine while moving (`> 5.0 km/h`), queueing the lock until the vehicle comes to a safe stop.
- **Geofence & Theft Alerts:** Calculates exact Haversine distance from the parked base (200 m default) and triggers visual/audio/buzzer alarms on unauthorized movement.
- **Zero-Hardware Browser Simulator Mode:** Built right into `frontend/`—toggle **Simulator Mode** in the dashboard to test live route animation, geofence breaches, and remote engine lock/unlock over live MQTT WebSockets (`wss://`) with zero hardware attached.
- **Optional GSM Fallback:** Supports SIM800L 2G SMS alerts when Wi-Fi is unavailable.

---

## Hardware Component Table

| Component | Recommended Model | Function | Operating Specs |
| :--- | :--- | :--- | :--- |
| **Microcontroller** | ESP32 DevKit V1 (30/38-pin) | Parses GPS NMEA data, runs safety logic, connects to Wi-Fi/MQTT | 3.3V logic (5V via VIN/USB), 3x Hardware UART |
| **GPS Receiver** | u-blox NEO-6M (with patch antenna) | Outputs Latitude, Longitude, Speed, and UTC time | 3.3V–5V supply, 9600 bps UART |
| **Relay Module** | 1-Channel 5V Optocoupler Relay | Switches starter/ignition control circuit (pilot relay for 12V 30A car relay) | 5V coil, COM / NO / NC contacts |
| **Buzzer** | 5V/3.3V Active Piezo Buzzer | Local audible alarm during theft or lock/unlock events | GPIO-driven (use BC547 if >20 mA) |
| **Status LED** | 5 mm Red LED + 220 Ω Resistor | Visual indicator for Engine Locked state | 3.3V GPIO + current-limiting resistor |
| **GSM Backup** *(Opt.)* | SIM800L (2G) | Sends offline SMS theft alerts with Google Maps URL | **3.7V–4.2V @ 2A peak** + 1000 µF cap |
| **Power & Protection** | LM2596 12V→5V Buck + 2A Blade Fuse + 1N4007 Diode | Steps down car battery (12V–14.4V) safely without overheating | 2A inline fuse near 12V battery tap |

---

## Step-by-Step GPIO Wiring Guide

### 1. NEO-6M GPS Module → ESP32 (Hardware UART2)
| NEO-6M Pin | ESP32 Pin | Notes |
| :--- | :--- | :--- |
| `VCC` | `3.3V` *(or `VIN` 5V)* | Use `VIN` (5V) if onboard 3.3V LDO struggles indoors |
| `GND` | `GND` | Common ground |
| `TX` | `GPIO 16` (`RX2`) | Crossover: GPS Transmit → ESP32 Receive |
| `RX` | `GPIO 17` (`TX2`) | Crossover: ESP32 Transmit → GPS Receive |

### 2. Relay Module → ESP32 & Ignition/Test Load
| Relay Pin | Connect To | Notes |
| :--- | :--- | :--- |
| `VCC` | `5V` / `VIN` | Requires stable 5V rail to energize relay coil |
| `GND` | `GND` | Common ground |
| `IN` | `GPIO 25` | Safe output GPIO (not a boot-strapping pin) |
| `COM` | `+V` Power Source | Bench test: 5V/12V supply. Vehicle: Starter solenoid line |
| `NO` | Load `+` (Motor / Starter) | Normally Open: energized by ESP32 when unlocked |

> **Safety Note:** For bench testing, switch a small DC motor or 12V LED bulb with a `1N4007` flyback diode across the motor terminals. For a real vehicle, wire via a heavy-duty **12V 30A/40A automotive relay** on the starter trigger wire—never cut a moving vehicle's main ignition at high speed.

### 3. Buzzer & Status LED → ESP32
| Component | ESP32 Pin | Notes |
| :--- | :--- | :--- |
| Active Buzzer `+` | `GPIO 26` | Connect `-` to `GND` |
| Status LED Anode `+` | `GPIO 27` | Put a **220 Ω resistor** in series; Cathode `-` to `GND` |

### 4. Optional SIM800L GSM Module → ESP32 (Hardware UART1)
| SIM800L Pin | Connect To | Notes |
| :--- | :--- | :--- |
| `VCC` | Dedicated `4.0V` (2A) Buck | **Do NOT power from ESP32 3.3V/5V pins.** Add 1000 µF cap |
| `GND` | `GND` | Must share common ground with ESP32 |
| `TX` | `GPIO 32` (`RX1`) | Avoid `GPIO 9/10` (used by ESP32 internal SPI flash) |
| `RX` | `GPIO 33` (`TX1`) | Requires a 2G-compatible SIM card |

---

## MQTT Topic Structure

Both the ESP32 (`TCP: 1883`) and the Web Dashboard (`WSS: 8884/mqtt`) communicate through `broker.hivemq.com`. Change `TOPIC_PREFIX` in `firmware/esp32_tracker.ino` (and in the dashboard UI) to isolate your vehicle.

| Topic | Direction | Format / Payload | Description |
| :--- | :--- | :--- | :--- |
| `<prefix>/telemetry` | ESP32 / Sim → Dashboard | JSON (`lat`, `lon`, `speed`, `sats`, `locked`, `lock_pending`, `tamper`, `source`) | Published every 3 seconds with live GPS & state |
| `<prefix>/control` | Dashboard → ESP32 / Sim | String (`"LOCK"`, `"UNLOCK"`, `"ALARM"`) | Remote immobilization & alarm commands |
| `<prefix>/status` | ESP32 / Sim → Dashboard | Retained String (`"Engine Unlocked"`, `"Engine Locked"`, `"Lock Pending (Vehicle Moving)"`) | Authoritative lock-state feedback |

> **Security Note:** `broker.hivemq.com` is a public broker meant for testing and demos. For real-world deployment, switch to a private TLS broker (HiveMQ Cloud, AWS IoT Core, or private Mosquitto with authentication).

---

## Flashing the ESP32 Firmware

1. Open `firmware/esp32_tracker.ino` in the **Arduino IDE**.
2. Install the ESP32 board package (`esp32` by Espressif Systems) and select **ESP32 Dev Module**.
3. Install required libraries via **Sketch → Include Library → Manage Libraries**:
   - `TinyGPSPlus` (Mikal Hart)
   - `PubSubClient` (Nick O'Leary)
4. Update `WIFI_SSID`, `WIFI_PASSWORD`, and optionally `TOPIC_PREFIX`.
5. Upload the sketch and open the **Serial Monitor** at `115200` baud.

---

## Hosting `frontend/` on GitHub Pages

Because GitHub Pages serves over **HTTPS**, `frontend/app.js` connects to HiveMQ over **Secure WebSockets (`wss://broker.hivemq.com:8884/mqtt`)**, preventing browser mixed-content errors.

### Method 1 — Publish Only the `frontend/` Folder via `gh-pages` Branch (Fastest)
Run these commands from the root of your cloned repository:

```bash
git add .
git commit -m "Initial IoT Vehicle Tracker commit"
git push origin main

# Push ONLY the frontend/ folder to a dedicated gh-pages branch
git subtree push --prefix frontend origin gh-pages
```

Then in your GitHub repository:
1. Go to **Settings → Pages**.
2. Under **Build and deployment → Source**, select **Deploy from a branch**.
3. Choose **`gh-pages`** and **`/ (root)`**, then click **Save**.
4. After ~1–2 minutes, your live dashboard will be available at:
   `https://<your-username>.github.io/<your-repo-name>/`

### Method 2 — GitHub Actions (Automatic Deployment on Every Push to `frontend/`)
1. Go to **Settings → Pages → Source** and select **GitHub Actions**.
2. Create `.github/workflows/pages.yml` using the static Pages workflow and set the upload artifact `path` to `./frontend`:
   ```yaml
   name: Deploy Frontend to GitHub Pages
   on:
     push:
       branches: ["main"]
       paths: ["frontend/**"]
   permissions:
     contents: read
     pages: write
     id-token: write
   jobs:
     deploy:
       environment:
         name: github-pages
         url: ${{ steps.deployment.outputs.page_url }}
       runs-on: ubuntu-latest
       steps:
         - uses: actions/checkout@v4
         - uses: actions/configure-pages@v5
         - uses: actions/upload-pages-artifact@v3
           with:
             path: "./frontend"
         - id: deployment
           uses: actions/deploy-pages@v4
   ```

---

## Testing Without Hardware (Browser Simulator Mode)

1. Open your deployed GitHub Pages URL (or open `frontend/index.html` locally).
2. Confirm the MQTT badge turns **Connected (WSS)**.
3. Toggle **Browser Hardware Simulator** ON.
4. Click **Start Simulated Drive**, **Simulate Theft (Move While Locked)**, or **LOCK / UNLOCK ENGINE** to see real-time marker movement, speed-safety queuing, route polylines, and geofence alerts live in your browser.


## Authors

* **GitHub:** [nandiniverma2009](https://github.com)
* **LinkedIn:** [NandiniVerma](https://linkedin.com)
