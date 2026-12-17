/*
 * IoT Vehicle Tracking & Theft Prevention System — ESP32 Firmware
 * -------------------------------------------------------------------------
 * Features:
 *  - Real-time GPS NMEA parsing via NEO-6M (Hardware UART2: GPIO 16/17)
 *  - Bidirectional MQTT telemetry & remote engine lock/unlock (broker.hivemq.com)
 *  - Speed-interlock safety rule: queues lock if vehicle speed > 5.0 km/h
 *  - Local buzzer & LED theft alerts on unauthorized movement while locked
 *  - Optional SIM800L 2G GSM SMS fallback (Hardware UART1: GPIO 32/33)
 *
 * Required Arduino IDE Libraries:
 *  1. TinyGPSPlus (by Mikal Hart)
 *  2. PubSubClient (by Nick O'Leary)
 */

#include <WiFi.h>
#include <PubSubClient.h>
#include <TinyGPSPlus.h>

// ===================== USER CONFIGURATION =====================
const char* WIFI_SSID     = "YOUR_WIFI_SSID";
const char* WIFI_PASSWORD = "YOUR_WIFI_PASSWORD";

const char* MQTT_BROKER   = "broker.hivemq.com";
const int   MQTT_PORT     = 1883;

// Must match the "Topic Prefix" in the Web Dashboard (frontend/app.js)
const char* TOPIC_PREFIX  = "iot_veh_tracker_demo";
const char* DEVICE_ID     = "VEH_01";

// Set true for standard Active-LOW optocoupler relay modules, false for Active-HIGH
const bool RELAY_ACTIVE_LOW = true;

// Optional: Set true if testing indoors without satellite fix (emits simulated coords)
#define ENABLE_DEMO_GPS_FALLBACK false

// Optional: Set true if SIM800L GSM module is wired to GPIO 32/33 for offline SMS
#define ENABLE_SIM800L false
const char* OWNER_PHONE = "+9198XXXXXXXX";
// ==============================================================

// Pin Definitions
#define GPS_RX_PIN    16   // Connect to NEO-6M TX
#define GPS_TX_PIN    17   // Connect to NEO-6M RX
#define RELAY_PIN     25   // Relay IN
#define BUZZER_PIN    26   // Active Buzzer (+)
#define STATUS_LED    27   // Status LED via 220-ohm resistor

#if ENABLE_SIM800L
  #define GSM_RX_PIN  32   // Connect to SIM800L TX
  #define GSM_TX_PIN  33   // Connect to SIM800L RX
  HardwareSerial gsmSerial(1);
#endif

// Safety & Timing Thresholds
const float SAFE_LOCK_SPEED_KMPH      = 5.0;
const unsigned long PUBLISH_INTERVAL  = 3000;   // 3 seconds

// Global Objects & State
WiFiClient espClient;
PubSubClient mqtt(espClient);
TinyGPSPlus gps;
HardwareSerial gpsSerial(2);

String topicTelemetry;
String topicControl;
String topicStatus;

bool engineLocked   = false;
bool lockPending    = false;
bool tamperDetected = false;
bool smsAlertSent   = false;

unsigned long lastPublishMs = 0;
double demoLat = 12.971598;
double demoLon = 77.594566;

// --------------------- Hardware Helpers -----------------------
void setRelayState(bool allowEngineRun) {
  // Assumes COM + NO wiring: energizing relay closes circuit (Engine Unlocked)
  if (RELAY_ACTIVE_LOW) {
    digitalWrite(RELAY_PIN, allowEngineRun ? LOW : HIGH);
  } else {
    digitalWrite(RELAY_PIN, allowEngineRun ? HIGH : LOW);
  }
  digitalWrite(STATUS_LED, allowEngineRun ? LOW : HIGH); // LED ON when locked
}

void beepBuzzer(int count, int durationMs) {
  for (int i = 0; i < count; i++) {
    digitalWrite(BUZZER_PIN, HIGH);
    delay(durationMs);
    digitalWrite(BUZZER_PIN, LOW);
    if (i < count - 1) delay(100);
  }
}

#if ENABLE_SIM800L
void sendFallbackSMS(const String& message) {
  gsmSerial.println("AT+CMGF=1");
  delay(300);
  gsmSerial.printf("AT+CMGS=\"%s\"\r\n", OWNER_PHONE);
  delay(300);
  gsmSerial.print(message);
  delay(100);
  gsmSerial.write(26); // Ctrl+Z
  delay(1500);
  Serial.println("[GSM] Fallback SMS transmitted.");
}
#endif

void publishStatus(const char* statusMsg) {
  if (mqtt.connected()) {
    mqtt.publish(topicStatus.c_str(), statusMsg, true); // Retained status
  }
  Serial.printf("[STATUS] %s\n", statusMsg);
}

// --------------------- Lock & Safety Logic --------------------
void applyEngineLockSafely() {
  float currentSpeed = gps.speed.isValid() ? gps.speed.kmph() : 0.0;

  if (currentSpeed <= SAFE_LOCK_SPEED_KMPH) {
    setRelayState(false); // Open circuit -> Engine immobilized
    engineLocked = true;
    lockPending  = false;
    beepBuzzer(2, 120);
    publishStatus("Engine Locked");
  } else {
    lockPending = true;
    publishStatus("Lock Pending (Vehicle Moving)");
  }
}

void unlockEngine() {
  lockPending    = false;
  engineLocked   = false;
  tamperDetected = false;
  smsAlertSent   = false;
  setRelayState(true); // Close circuit -> Engine enabled
  beepBuzzer(1, 100);
  publishStatus("Engine Unlocked");
}

// --------------------- MQTT Callback --------------------------
void mqttCallback(char* topic, byte* payload, unsigned int length) {
  String cmd;
  cmd.reserve(length);
  for (unsigned int i = 0; i < length; i++) {
    cmd += (char)payload[i];
  }
  cmd.trim();

  Serial.printf("[MQTT RX] %s -> %s\n", topic, cmd.c_str());

  if (cmd.equalsIgnoreCase("LOCK")) {
    applyEngineLockSafely();
  } else if (cmd.equalsIgnoreCase("UNLOCK")) {
    unlockEngine();
  } else if (cmd.equalsIgnoreCase("ALARM")) {
    tamperDetected = true;
    beepBuzzer(4, 180);
    publishStatus("Theft Alarm Triggered");
  }
}

// --------------------- Connectivity ---------------------------
void connectWiFi() {
  if (WiFi.status() == WL_CONNECTED) return;

  Serial.printf("[WIFI] Connecting to %s", WIFI_SSID);
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);

  unsigned long startAttempt = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - startAttempt < 15000) {
    delay(500);
    Serial.print(".");
  }

  if (WiFi.status() == WL_CONNECTED) {
    Serial.printf("\n[WIFI] Connected! IP: %s\n", WiFi.localIP().toString().c_str());
  } else {
    Serial.println("\n[WIFI] Connection timed out. Will retry in loop.");
  }
}

void reconnectMQTT() {
  if (WiFi.status() != WL_CONNECTED) {
    connectWiFi();
    if (WiFi.status() != WL_CONNECTED) return;
  }

  String clientId = "ESP32_Veh_" + String((uint32_t)ESP.getEfuseMac(), HEX);
  Serial.printf("[MQTT] Connecting as %s...", clientId.c_str());

  if (mqtt.connect(clientId.c_str())) {
    Serial.println("connected!");
    mqtt.subscribe(topicControl.c_str());
    publishStatus(engineLocked ? "Engine Locked" : "Engine Unlocked");
  } else {
    Serial.printf("failed (rc=%d)\n", mqtt.state());
  }
}

// --------------------- Setup & Main Loop ----------------------
void setup() {
  Serial.begin(115200);
  delay(200);
  Serial.println("\n=== IoT Vehicle Tracking & Theft Prevention System ===");

  pinMode(RELAY_PIN, OUTPUT);
  pinMode(BUZZER_PIN, OUTPUT);
  pinMode(STATUS_LED, OUTPUT);
  digitalWrite(BUZZER_PIN, LOW);

  // Start unlocked for initial bench operation
  setRelayState(true);

  // Build MQTT topic names
  topicTelemetry = String(TOPIC_PREFIX) + "/telemetry";
  topicControl   = String(TOPIC_PREFIX) + "/control";
  topicStatus    = String(TOPIC_PREFIX) + "/status";

  // Initialize GPS on Hardware UART2
  gpsSerial.begin(9600, SERIAL_8N1, GPS_RX_PIN, GPS_TX_PIN);

  #if ENABLE_SIM800L
    gsmSerial.begin(9600, SERIAL_8N1, GSM_RX_PIN, GSM_TX_PIN);
    Serial.println("[GSM] SIM800L UART1 initialized.");
  #endif

  connectWiFi();
  mqtt.setServer(MQTT_BROKER, MQTT_PORT);
  mqtt.setCallback(mqttCallback);
}

void loop() {
  // Continuously read raw NMEA data from NEO-6M
  while (gpsSerial.available() > 0) {
    gps.encode(gpsSerial.read());
  }

  // Maintain MQTT connection without blocking GPS reads indefinitely
  if (!mqtt.connected()) {
    static unsigned long lastReconnectAttempt = 0;
    if (millis() - lastReconnectAttempt > 3000) {
      lastReconnectAttempt = millis();
      reconnectMQTT();
    }
  } else {
    mqtt.loop();
  }

  // Execute queued engine lock as soon as vehicle stops
  if (lockPending && !engineLocked) {
    applyEngineLockSafely();
  }

  // Check unauthorized movement while locked
  float currentSpeed = gps.speed.isValid() ? gps.speed.kmph() : 0.0;
  if (engineLocked && currentSpeed > SAFE_LOCK_SPEED_KMPH) {
    tamperDetected = true;
    beepBuzzer(2, 100);

    #if ENABLE_SIM800L
      if (WiFi.status() != WL_CONNECTED && !smsAlertSent) {
        String sms = "ALERT: Locked vehicle moving at " + String(currentSpeed, 1) + " km/h!";
        if (gps.location.isValid()) {
          sms += "\nTrack: https://maps.google.com/?q=" +
                 String(gps.location.lat(), 6) + "," + String(gps.location.lng(), 6);
        }
        sendFallbackSMS(sms);
        smsAlertSent = true;
      }
    #endif
  }

  // Publish telemetry periodically
  if (millis() - lastPublishMs >= PUBLISH_INTERVAL) {
    lastPublishMs = millis();

    bool hasFix = gps.location.isValid();
    if (hasFix || ENABLE_DEMO_GPS_FALLBACK) {
      double lat = hasFix ? gps.location.lat() : demoLat;
      double lon = hasFix ? gps.location.lng() : demoLon;
      float spd  = hasFix ? currentSpeed : (engineLocked ? 0.0 : 24.5);
      int sats   = hasFix ? (int)gps.satellites.value() : 0;

      if (!hasFix && ENABLE_DEMO_GPS_FALLBACK && !engineLocked) {
        demoLat += 0.00012;
        demoLon += 0.00009;
      }

      char payload[256];
      snprintf(
        payload,
        sizeof(payload),
        "{\"device_id\":\"%s\",\"lat\":%.6f,\"lon\":%.6f,\"speed\":%.2f,\"sats\":%d,\"locked\":%s,\"lock_pending\":%s,\"tamper\":%s,\"source\":\"%s\"}",
        DEVICE_ID,
        lat,
        lon,
        spd,
        sats,
        engineLocked ? "true" : "false",
        lockPending ? "true" : "false",
        tamperDetected ? "true" : "false",
        hasFix ? "hardware" : "esp32_demo"
      );

      if (mqtt.connected()) {
        mqtt.publish(topicTelemetry.c_str(), payload);
        Serial.printf("[MQTT TX] %s\n", payload);
      }
    } else {
      Serial.printf("[GPS] Waiting for satellite fix... (Chars RX: %lu)\n", gps.charsProcessed());
    }
  }
}