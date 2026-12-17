/*
 * IoT Vehicle Tracking & Theft Prevention System — Web Dashboard
 * -------------------------------------------------------------------------
 * Connects to HiveMQ public broker over Secure WebSockets (WSS) so it works
 * cleanly on HTTPS hosts such as GitHub Pages.
 *
 * Includes a built-in Browser Hardware Simulator (no physical ESP32 needed):
 *  - Publishes simulated GPS telemetry to <prefix>/telemetry
 *  - Subscribes to <prefix>/control and enforces the <= 5.0 km/h lock safety rule
 *  - Automatically falls back to local dispatch if offline / broker blocked
 */

(() => {
  "use strict";

  // ==================== CONFIGURATION ====================
  const BROKER_WSS_URL = "wss://broker.hivemq.com:8884/mqtt";
  const DEFAULT_BASE = { lat: 12.971598, lon: 77.594566 }; // Bengaluru
  const SAFE_LOCK_SPEED_KMPH = 5.0;

  // ==================== APPLICATION STATE ====================
  let mqttClient = null;
  let mqttConnected = false;
  let topicPrefix = "iot_veh_tracker_demo";

  let baseLocation = { ...DEFAULT_BASE };
  let geofenceRadiusM = 200;
  let soundEnabled = true;

  let currentState = {
    lat: DEFAULT_BASE.lat,
    lon: DEFAULT_BASE.lon,
    speed: 0,
    sats: 0,
    locked: false,
    lock_pending: false,
    tamper: false,
    source: "none"
  };

  let geofenceAlertActive = false;
  let movementAlertActive = false;
  let routeCoords = [];

  // Simulator state (emulates ESP32 + NEO-6M + Relay)
  const sim = {
    enabled: false,
    driving: false,
    theftMode: false,
    lat: DEFAULT_BASE.lat,
    lon: DEFAULT_BASE.lon,
    speedTarget: 30,
    currentSpeed: 0,
    headingRad: 0.75,
    locked: false,
    lockPending: false,
    tamper: false,
    timerId: null
  };

  // ==================== DOM ELEMENTS ====================
  const el = {
    mqttStatusBadge: document.getElementById("mqttStatusBadge"),
    topicPrefixInput: document.getElementById("topicPrefixInput"),
    applyTopicBtn: document.getElementById("applyTopicBtn"),
    simModeToggle: document.getElementById("simModeToggle"),

    alertBanner: document.getElementById("alertBanner"),
    alertText: document.getElementById("alertText"),
    soundToggleBtn: document.getElementById("soundToggleBtn"),

    centerMapBtn: document.getElementById("centerMapBtn"),
    setBaseBtn: document.getElementById("setBaseBtn"),
    clearRouteBtn: document.getElementById("clearRouteBtn"),

    kpiSpeed: document.getElementById("kpiSpeed"),
    speedBarFill: document.getElementById("speedBarFill"),
    kpiEngineState: document.getElementById("kpiEngineState"),
    kpiStatusSub: document.getElementById("kpiStatusSub"),
    kpiGeofence: document.getElementById("kpiGeofence"),
    kpiGeofenceSub: document.getElementById("kpiGeofenceSub"),
    kpiCoords: document.getElementById("kpiCoords"),
    kpiSource: document.getElementById("kpiSource"),

    btnLock: document.getElementById("btnLock"),
    btnUnlock: document.getElementById("btnUnlock"),
    btnAlarm: document.getElementById("btnAlarm"),
    geofenceRadiusInput: document.getElementById("geofenceRadiusInput"),
    geofenceRadiusVal: document.getElementById("geofenceRadiusVal"),

    simPanel: document.getElementById("simPanel"),
    simDriveBtn: document.getElementById("simDriveBtn"),
    simStopBtn: document.getElementById("simStopBtn"),
    simTheftBtn: document.getElementById("simTheftBtn"),
    simResetBtn: document.getElementById("simResetBtn"),
    simSpeedSlider: document.getElementById("simSpeedSlider"),
    simSpeedVal: document.getElementById("simSpeedVal"),

    eventLog: document.getElementById("eventLog"),
    clearLogBtn: document.getElementById("clearLogBtn")
  };

  // ==================== MAP INITIALIZATION ====================
  const map = L.map("map").setView([DEFAULT_BASE.lat, DEFAULT_BASE.lon], 16);

  L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution: "&copy; OpenStreetMap contributors"
  }).addTo(map);

  function buildVehicleIcon(stateClass) {
    return L.divIcon({
      className: "",
      html: `<div class="vehicle-pin ${stateClass}">🚗</div>`,
      iconSize: [30, 30],
      iconAnchor: [15, 15]
    });
  }

  const vehicleMarker = L.marker([DEFAULT_BASE.lat, DEFAULT_BASE.lon], {
    icon: buildVehicleIcon("pin-unlocked")
  }).addTo(map);

  const baseMarker = L.circleMarker([baseLocation.lat, baseLocation.lon], {
    radius: 6,
    color: "#3b82f6",
    fillColor: "#60a5fa",
    fillOpacity: 0.9
  })
    .bindTooltip("Parked Safe Zone Center")
    .addTo(map);

  const geofenceCircle = L.circle([baseLocation.lat, baseLocation.lon], {
    radius: geofenceRadiusM,
    color: "#3b82f6",
    fillColor: "#3b82f6",
    fillOpacity: 0.1,
    weight: 2,
    dashArray: "6 6"
  }).addTo(map);

  const routePolyline = L.polyline([], {
    color: "#38bdf8",
    weight: 4,
    opacity: 0.85
  }).addTo(map);

  // ==================== UTILITIES ====================
  function haversineMeters(lat1, lon1, lat2, lon2) {
    const R = 6371000;
    const toRad = (deg) => (deg * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function addLog(message, type = "info") {
    const li = document.createElement("li");
    const time = new Date().toLocaleTimeString();
    li.textContent = `[${time}] ${message}`;
    if (type === "alert") li.classList.add("log-alert");
    if (type === "tx") li.classList.add("log-tx");
    if (type === "ok") li.classList.add("log-ok");
    el.eventLog.prepend(li);

    // Keep log capped at 80 entries
    while (el.eventLog.children.length > 80) {
      el.eventLog.removeChild(el.eventLog.lastChild);
    }
  }

  function playAlertBeep(beeps = 2) {
    if (!soundEnabled) return;
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      for (let i = 0; i < beeps; i++) {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "square";
        osc.frequency.value = 880;
        gain.gain.value = 0.05;
        osc.connect(gain);
        gain.connect(ctx.destination);
        const start = ctx.currentTime + i * 0.22;
        osc.start(start);
        osc.stop(start + 0.14);
      }
    } catch (_) {
      // AudioContext blocked prior to user gesture
    }
  }

  function setAlertBanner(level, text) {
    el.alertBanner.classList.remove("alert-normal", "alert-warning", "alert-danger");
    if (level === "danger") el.alertBanner.classList.add("alert-danger");
    else if (level === "warning") el.alertBanner.classList.add("alert-warning");
    else el.alertBanner.classList.add("alert-normal");
    el.alertText.textContent = text;
  }

  // ==================== TELEMETRY PROCESSING ====================
  function processTelemetry(data) {
    const lat = Number(data.lat);
    const lon = Number(data.lon);
    const speed = Number(data.speed || 0);
    const sats = Number(data.sats || 0);
    const locked = Boolean(data.locked);
    const lockPending = Boolean(data.lock_pending);
    const tamper = Boolean(data.tamper);
    const source = data.source || "hardware";

    if (Number.isNaN(lat) || Number.isNaN(lon)) return;

    currentState = { lat, lon, speed, sats, locked, lock_pending: lockPending, tamper, source };

    // Update Map Marker & Route Trail
    vehicleMarker.setLatLng([lat, lon]);
    if (locked) {
      vehicleMarker.setIcon(buildVehicleIcon("pin-locked"));
    } else if (lockPending) {
      vehicleMarker.setIcon(buildVehicleIcon("pin-pending"));
    } else {
      vehicleMarker.setIcon(buildVehicleIcon("pin-unlocked"));
    }

    const lastPt = routeCoords[routeCoords.length - 1];
    if (!lastPt || haversineMeters(lastPt[0], lastPt[1], lat, lon) > 2) {
      routeCoords.push([lat, lon]);
      routePolyline.setLatLngs(routeCoords);
    }

    // Update Speed KPI
    el.kpiSpeed.textContent = speed.toFixed(1);
    const pct = Math.min(100, Math.round((speed / 100) * 100));
    el.speedBarFill.style.width = `${pct}%`;

    // Update Engine State KPI
    el.kpiEngineState.classList.remove("state-unlocked", "state-pending", "state-locked");
    if (locked) {
      el.kpiEngineState.textContent = "LOCKED";
      el.kpiEngineState.classList.add("state-locked");
      el.kpiStatusSub.textContent = "Relay open — engine immobilized";
    } else if (lockPending) {
      el.kpiEngineState.textContent = "LOCK PENDING";
      el.kpiEngineState.classList.add("state-pending");
      el.kpiStatusSub.textContent = "Waiting for speed <= 5.0 km/h";
    } else {
      el.kpiEngineState.textContent = "UNLOCKED";
      el.kpiEngineState.classList.add("state-unlocked");
      el.kpiStatusSub.textContent = "Ignition circuit active";
    }

    // Update Coordinates & Source
    el.kpiCoords.textContent = `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
    el.kpiSource.textContent =
      source === "browser_sim"
        ? "Source: Browser Simulator (No Hardware)"
        : `Source: ESP32 Hardware (${sats} sats)`;

    // Geofence & Theft Evaluation
    const distM = Math.round(haversineMeters(baseLocation.lat, baseLocation.lon, lat, lon));
    el.kpiGeofence.innerHTML = `${distM} <small>m</small>`;

    const outsideZone = distM > geofenceRadiusM;
    const movingWhileLocked = locked && speed > SAFE_LOCK_SPEED_KMPH;

    if (outsideZone) {
      el.kpiGeofenceSub.textContent = `⚠️ Outside ${geofenceRadiusM} m Safe Zone`;
      el.kpiGeofenceSub.style.color = "#f87171";
    } else {
      el.kpiGeofenceSub.textContent = `Inside ${geofenceRadiusM} m Safe Zone`;
      el.kpiGeofenceSub.style.color = "";
    }

    // Alert Banner & Deduplicated Logging
    if (movingWhileLocked) {
      setAlertBanner(
        "danger",
        `🚨 THEFT ALERT: Locked vehicle moving at ${speed.toFixed(1)} km/h (${distM} m from base)!`
      );
      if (!movementAlertActive) {
        movementAlertActive = true;
        playAlertBeep(3);
        addLog(`THEFT ALERT: Movement (${speed.toFixed(1)} km/h) while LOCKED!`, "alert");
      }
    } else {
      movementAlertActive = false;

      if (outsideZone) {
        setAlertBanner(
          "danger",
          `⚠️ GEOFENCE BREACH: Vehicle is ${distM} m outside the ${geofenceRadiusM} m safe zone!`
        );
        if (!geofenceAlertActive) {
          geofenceAlertActive = true;
          playAlertBeep(2);
          addLog(`GEOFENCE BREACH: ${distM} m > ${geofenceRadiusM} m radius`, "alert");
        }
      } else {
        geofenceAlertActive = false;
        if (lockPending) {
          setAlertBanner(
            "warning",
            `⏳ SAFETY INTERLOCK ACTIVE: Speed is ${speed.toFixed(1)} km/h. Engine will lock once stopped.`
          );
        } else if (tamper) {
          setAlertBanner("danger", "🚨 ALARM TRIGGERED: Manual or tamper alarm active!");
        } else {
          setAlertBanner(
            "normal",
            locked
              ? `🔒 Vehicle Parked & Armed (${distM} m from base)`
              : `✅ System Normal — Live tracking active (${distM} m from base)`
          );
        }
      }
    }
  }

  // ==================== MQTT CLIENT (WSS) ====================
  function getTopics() {
    return {
      telemetry: `${topicPrefix}/telemetry`,
      control: `${topicPrefix}/control`,
      status: `${topicPrefix}/status`
    };
  }

  function updateBadge(state, label) {
    el.mqttStatusBadge.classList.remove("badge-connecting", "badge-connected", "badge-offline");
    el.mqttStatusBadge.classList.add(state);
    el.mqttStatusBadge.textContent = label;
  }

  function connectMQTT() {
    if (typeof mqtt === "undefined") {
      updateBadge("badge-offline", "MQTT Lib Offline (Local Sim)");
      addLog("MQTT.js failed to load from CDN. Local simulator mode still works.", "alert");
      return;
    }

    if (mqttClient) {
      try {
        mqttClient.end(true);
      } catch (_) {}
    }

    updateBadge("badge-connecting", "Connecting WSS...");
    const clientId = `WebDash_${Math.random().toString(16).slice(2, 10)}`;
    const topics = getTopics();

    mqttClient = mqtt.connect(BROKER_WSS_URL, {
      clientId,
      clean: true,
      connectTimeout: 8000,
      reconnectPeriod: 4000
    });

    mqttClient.on("connect", () => {
      mqttConnected = true;
      updateBadge("badge-connected", "Connected (WSS)");
      addLog(`Connected to ${BROKER_WSS_URL} [Prefix: ${topicPrefix}]`, "ok");

      mqttClient.subscribe([topics.telemetry, topics.control, topics.status], (err) => {
        if (err) addLog(`Subscribe error: ${err.message}`, "alert");
      });
    });

    mqttClient.on("reconnect", () => {
      mqttConnected = false;
      updateBadge("badge-connecting", "Reconnecting WSS...");
    });

    mqttClient.on("offline", () => {
      mqttConnected = false;
      updateBadge("badge-offline", "Broker Offline");
    });

    mqttClient.on("error", (err) => {
      mqttConnected = false;
      updateBadge("badge-offline", "WSS Error");
      addLog(`MQTT Error: ${err.message}`, "alert");
    });

    mqttClient.on("message", (topic, payloadBuffer) => {
      const msgStr = payloadBuffer.toString().trim();

      if (topic === topics.telemetry) {
        try {
          const parsed = JSON.parse(msgStr);
          processTelemetry(parsed);
        } catch (e) {
          addLog(`Malformed telemetry JSON: ${msgStr}`, "alert");
        }
      } else if (topic === topics.status) {
        addLog(`RX Status: ${msgStr}`, "ok");
      } else if (topic === topics.control) {
        // When Browser Simulator is active, it handles control commands just like an ESP32
        if (sim.enabled) {
          handleSimControlCommand(msgStr);
        }
      }
    });
  }

  function sendControlCommand(cmd) {
    const topics = getTopics();
    addLog(`TX Command -> ${cmd}`, "tx");

    if (mqttConnected && mqttClient) {
      mqttClient.publish(topics.control, cmd);
    } else if (sim.enabled) {
      // Offline fallback when broker isn't reachable
      handleSimControlCommand(cmd);
    } else {
      addLog("Not connected to MQTT and Simulator is OFF. Enable Browser Simulator to test.", "alert");
    }
  }

  // ==================== BROWSER HARDWARE SIMULATOR ====================
  function handleSimControlCommand(cmd) {
    const upper = cmd.toUpperCase();
    const topics = getTopics();

    if (upper === "LOCK") {
      if (sim.currentSpeed <= SAFE_LOCK_SPEED_KMPH) {
        sim.locked = true;
        sim.lockPending = false;
        sim.driving = false;
        sim.currentSpeed = 0;
        addLog("[SIM ESP32] Relay OPEN -> Engine Locked.", "ok");
        if (mqttConnected && mqttClient) mqttClient.publish(topics.status, "Engine Locked", { retain: true });
      } else {
        sim.lockPending = true;
        addLog(`[SIM ESP32] Speed ${sim.currentSpeed.toFixed(1)} km/h > 5 km/h. Lock Pending!`, "tx");
        if (mqttConnected && mqttClient) {
          mqttClient.publish(topics.status, "Lock Pending (Vehicle Moving)", { retain: true });
        }
      }
      emitSimTelemetry();
    } else if (upper === "UNLOCK") {
      sim.locked = false;
      sim.lockPending = false;
      sim.tamper = false;
      sim.theftMode = false;
      addLog("[SIM ESP32] Relay CLOSED -> Engine Unlocked.", "ok");
      if (mqttConnected && mqttClient) mqttClient.publish(topics.status, "Engine Unlocked", { retain: true });
      emitSimTelemetry();
    } else if (upper === "ALARM") {
      sim.tamper = true;
      playAlertBeep(3);
      addLog("[SIM ESP32] Buzzer ALARM sounded!", "alert");
      if (mqttConnected && mqttClient) mqttClient.publish(topics.status, "Theft Alarm Triggered");
      emitSimTelemetry();
    }
  }

  function emitSimTelemetry() {
    const payload = {
      device_id: "SIM_VEH_01",
      lat: Number(sim.lat.toFixed(6)),
      lon: Number(sim.lon.toFixed(6)),
      speed: Number(sim.currentSpeed.toFixed(2)),
      sats: 9,
      locked: sim.locked,
      lock_pending: sim.lockPending,
      tamper: sim.tamper,
      source: "browser_sim"
    };

    if (mqttConnected && mqttClient) {
      mqttClient.publish(getTopics().telemetry, JSON.stringify(payload));
    } else {
      processTelemetry(payload);
    }
  }

  function stepSimulator() {
    if (!sim.enabled) return;

    // Speed-safety interlock check: execute queued lock once vehicle slows down
    if (sim.lockPending && !sim.locked && sim.currentSpeed <= SAFE_LOCK_SPEED_KMPH) {
      sim.locked = true;
      sim.lockPending = false;
      sim.driving = false;
      sim.currentSpeed = 0;
      addLog("[SIM ESP32] Vehicle stopped -> Pending Lock engaged!", "ok");
      if (mqttConnected && mqttClient) {
        mqttClient.publish(getTopics().status, "Engine Locked", { retain: true });
      }
    }

    if (sim.driving || sim.theftMode) {
      // Allow movement if unlocked, OR in theftMode (simulating towing/hotwiring while locked)
      if (!sim.locked || sim.theftMode) {
        sim.currentSpeed = sim.speedTarget;
        // Convert speed (km/h) over 2s interval into approximate lat/lon delta
        const metersPerStep = (sim.currentSpeed * 1000) / 3600 * 2.0;
        const dLat = (metersPerStep * Math.cos(sim.headingRad)) / 111320;
        const dLon =
          (metersPerStep * Math.sin(sim.headingRad)) /
          (111320 * Math.cos((sim.lat * Math.PI) / 180));

        sim.lat += dLat;
        sim.lon += dLon;
        sim.headingRad += 0.14; // Gentle curved test loop
      } else {
        sim.currentSpeed = 0;
      }
    } else {
      sim.currentSpeed = 0;
    }

    emitSimTelemetry();
  }

  function setSimulatorEnabled(enabled) {
    sim.enabled = enabled;
    el.simModeToggle.checked = enabled;
    el.simPanel.classList.toggle("sim-active", enabled);

    if (sim.timerId) {
      clearInterval(sim.timerId);
      sim.timerId = null;
    }

    if (enabled) {
      addLog("Browser Hardware Simulator ENABLED.", "ok");
      emitSimTelemetry();
      sim.timerId = setInterval(stepSimulator, 2000);
    } else {
      sim.driving = false;
      sim.theftMode = false;
      addLog("Browser Hardware Simulator DISABLED (listening for ESP32 hardware).", "info");
    }
  }

  // ==================== UI EVENT LISTENERS ====================
  el.applyTopicBtn.addEventListener("click", () => {
    const clean = el.topicPrefixInput.value.trim().replace(/\/+$/, "");
    if (!clean) return;
    topicPrefix = clean;
    addLog(`Topic prefix updated to "${topicPrefix}". Reconnecting...`, "info");
    connectMQTT();
  });

  el.simModeToggle.addEventListener("change", (e) => {
    setSimulatorEnabled(e.target.checked);
  });

  el.soundToggleBtn.addEventListener("click", () => {
    soundEnabled = !soundEnabled;
    el.soundToggleBtn.textContent = soundEnabled ? "🔊 Alarm Sound: ON" : "🔇 Alarm Sound: OFF";
  });

  el.centerMapBtn.addEventListener("click", () => {
    map.setView([currentState.lat, currentState.lon], 16, { animate: true });
  });

  el.setBaseBtn.addEventListener("click", () => {
    baseLocation = { lat: currentState.lat, lon: currentState.lon };
    baseMarker.setLatLng([baseLocation.lat, baseLocation.lon]);
    geofenceCircle.setLatLng([baseLocation.lat, baseLocation.lon]);
    geofenceAlertActive = false;
    addLog(
      `Park Base set to ${baseLocation.lat.toFixed(5)}, ${baseLocation.lon.toFixed(5)}`,
      "ok"
    );
    processTelemetry(currentState);
  });

  el.clearRouteBtn.addEventListener("click", () => {
    routeCoords = [];
    routePolyline.setLatLngs([]);
    addLog("Route polyline cleared.", "info");
  });

  el.btnLock.addEventListener("click", () => sendControlCommand("LOCK"));
  el.btnUnlock.addEventListener("click", () => sendControlCommand("UNLOCK"));
  el.btnAlarm.addEventListener("click"