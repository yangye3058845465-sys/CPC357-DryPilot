// DryPilot cloud link: original local cover control plus UDP telemetry to a gateway.
// No external LED, fan or DC motor is used. The copper rain plate stays unused.
// A computer gateway performs HTTPS/cloud delivery outside the control loop.
// Network credentials are entered locally over serial, not embedded in this file.
// Network and gateway credentials are entered over serial and remain in RAM.
// NodeMCU ESP8266 wiring (unchanged from the verified tests):
// DHT22 OUT -> D2/GPIO4; fork module DO -> D6/GPIO12; AO unused.
// SG90 signal -> D1/GPIO5, red -> VV/USB 5V, brown -> common GND.
// Buzzer I/O -> D7/GPIO13, VCC -> 3V, GND -> common GND.
// Sensor modules use 3V. The copper rain plate / D5 remain unused.
// One fork detects water contact; it does not separately measure cloth moisture.
// Wet for 150 ms: close, then beep twice after servo pulses stop.
// Dry continuously for 5 s: open. A steady wet reading does not repeat alerts.
// This is the same unloaded servo demonstration as stage 6.
// COVER_CMD is a command, not a measurement of the cover's position.
#include <DHT.h>
#include <ESP8266WiFi.h>
#include <WiFiUdp.h>
extern "C" {
#include <osapi.h>
}
#include <cstring>
#include <Servo.h>

constexpr uint8_t DHT_PIN = 4;
constexpr uint8_t WATER_CONTACT_PIN = 12;
constexpr uint8_t SERVO_PIN = 5;
constexpr uint8_t BUZZER_PIN = 13;
constexpr uint16_t COVER_CLOSED_US = 1250;
constexpr uint16_t COVER_OPEN_US = 1750;
constexpr unsigned long WET_CONFIRM_MS = 150;
constexpr unsigned long DRY_CONFIRM_MS = 5000;
constexpr unsigned long SERVO_SETTLE_MS = 800;
constexpr unsigned long BEEP_MS = 120;
constexpr unsigned long BEEP_GAP_MS = 140;


char wifiSsid[33] = {};
char wifiPassword[64] = {};
char commandLine[128] = {};
size_t commandLength = 0;
bool commandOverflow = false;
bool ssidReceived = false;
bool passwordReceived = false;
bool wifiBeginPending = false;
bool wifiRequested = false;
bool wifiTimeoutReported = false;
unsigned long wifiStartedAt = 0;
int lastWifiStatus = -1;
WiFiUDP telemetryUdp;
IPAddress gatewayIp;
char gatewayKey[65] = {};
char telemetryBootId[32] = {};
bool gatewayIpSet = false;
bool gatewayKeySet = false;
bool udpReady = false;
bool telemetryDirty = true;
uint32_t telemetrySequence = 0;
unsigned long lastTelemetryAt = 0;
unsigned long lastTelemetryAttempt = 0;
float latestTemperature = NAN;
float latestHumidity = NAN;
bool climateValid = false;

DHT climateSensor(DHT_PIN, DHT22);
Servo coverServo;
enum class ContactState { UNKNOWN, DRY, WET };
ContactState contactState = ContactState::UNKNOWN;
int contactCandidate = HIGH;
unsigned long candidateSince = 0;
unsigned long servoCommandAt = 0;
unsigned long lastDhtRead = 0;
unsigned long lastReport = 0;
unsigned long alarmPhaseSince = 0;
bool coverHasCommand = false;
bool coverOpenCommand = false;
bool servoFault = false;
bool alarmPending = false;
bool alarmToneOn = false;
uint8_t alarmBeepsLeft = 0;

void quietBuzzer() {
  noTone(BUZZER_PIN);
  digitalWrite(BUZZER_PIN, HIGH);  // Restore the module's tested idle level.
  alarmToneOn = false;
}

bool alarmActive() {
  return alarmPending || alarmBeepsLeft > 0;
}

void startAlarmTone(unsigned long now) {
  tone(BUZZER_PIN, 2000U, BEEP_MS);
  alarmToneOn = true;
  alarmPhaseSince = now;
}

void commandCover(bool openCover, unsigned long now) {
  if (servoFault || (coverHasCommand && coverOpenCommand == openCover)) return;
  // Defer any remaining alert until this movement has finished.
  if (alarmBeepsLeft > 0) {
    quietBuzzer();
    alarmBeepsLeft = 0;
    alarmPending = true;
  }
  const uint16_t target = openCover ? COVER_OPEN_US : COVER_CLOSED_US;
  if (!coverServo.attached()) coverServo.attach(SERVO_PIN, 1000, 2000, target);
  else coverServo.writeMicroseconds(target);
  if (!coverServo.attached()) {
    servoFault = true;
    Serial.println(F("SERVO ERROR: attach failed. Check wiring before resetting."));
    return;
  }
  coverHasCommand = true;
  coverOpenCommand = openCover;
  servoCommandAt = now;
  Serial.println(openCover ? F("COVER_CMD=OPEN (1750 us)")
                          : F("COVER_CMD=CLOSED (1250 us)"));
}

void updateAlarm(unsigned long now) {
  if (coverServo.attached()) return;
  if (alarmPending && alarmBeepsLeft == 0) {
    alarmPending = false;
    alarmBeepsLeft = 2;
    startAlarmTone(now);
    Serial.println(F("WATER_ALERT=START | two short 2000 Hz beeps"));
  }
  if (alarmBeepsLeft == 0) return;
  if (alarmToneOn && now - alarmPhaseSince >= BEEP_MS) {
    quietBuzzer();
    --alarmBeepsLeft;
    alarmPhaseSince = now;
    if (alarmBeepsLeft == 0) Serial.println(F("WATER_ALERT=DONE"));
  } else if (!alarmToneOn && now - alarmPhaseSince >= BEEP_GAP_MS) {
    startAlarmTone(now);
  }
}



void printGatewayStatus() {
  Serial.print(F("GATEWAY="));
  if (gatewayIpSet && gatewayKeySet) {
    Serial.print(gatewayIp);
    Serial.println(F(":4210 | UDP settings ready"));
  } else {
    Serial.println(F("WAITING_FOR_LOCAL_SETUP"));
  }
}

void updateGatewayTelemetry(unsigned long now, int rawContact) {
  if (WiFi.status() != WL_CONNECTED) {
    if (udpReady) telemetryUdp.stop();
    udpReady = false;
    return;
  }
  if (!gatewayIpSet || !gatewayKeySet) return;
  if (now - lastTelemetryAttempt < 500UL) return;
  if (!telemetryDirty && now - lastTelemetryAt < 10000UL) return;
  lastTelemetryAttempt = now;
  if (!udpReady) {
    udpReady = telemetryUdp.begin(4212) > 0;
    if (!udpReady) return;
  }
  const bool validClimate = climateValid && now - lastDhtRead < 15000UL;
  String packet;
  packet.reserve(600);
  packet += F("{\"key\":\"");
  packet += gatewayKey;
  packet += F("\",\"sample\":{\"deviceId\":\"drypilot-01\",\"bootId\":\"");
  packet += telemetryBootId;
  packet += F("\",\"sequence\":");
  packet += telemetrySequence;
  packet += F(",\"uptimeMs\":");
  packet += now;
  packet += F(",\"temperatureC\":");
  packet += validClimate ? String(latestTemperature, 1) : String(F("null"));
  packet += F(",\"humidityPct\":");
  packet += validClimate ? String(latestHumidity, 1) : String(F("null"));
  packet += F(",\"dhtValid\":");
  packet += validClimate ? F("true") : F("false");
  packet += F(",\"contact\":\"");
  packet += contactState == ContactState::WET ? F("wet") :
            contactState == ContactState::DRY ? F("dry") : F("checking");
  packet += F("\",\"coverCommand\":\"");
  packet += servoFault ? F("error") : coverOpenCommand ? F("open") : F("closed");
  packet += F("\",\"waterRaw\":");
  packet += rawContact;
  packet += F(",\"rssiDbm\":");
  packet += WiFi.RSSI();
  packet += F(",\"servoMoving\":");
  packet += coverServo.attached() ? F("true") : F("false");
  packet += F(",\"buzzerActive\":");
  packet += alarmToneOn ? F("true") : F("false");
  packet += F("}}");
  bool queued = false;
  if (telemetryUdp.beginPacket(gatewayIp, 4210)) {
    telemetryUdp.write(reinterpret_cast<const uint8_t*>(packet.c_str()), packet.length());
    queued = telemetryUdp.endPacket() == 1;
  }
  if (queued) {
    Serial.print(F("TELEMETRY=QUEUED | SEQ="));
    Serial.println(telemetrySequence++);
    telemetryDirty = false;
    lastTelemetryAt = now;
  } else {
    Serial.println(F("TELEMETRY=LOCAL_SEND_FAILED | local automation continues"));
  }
}


void printWifiHelp() {
  Serial.println(F("WiFi setup: send each line separately using New Line:"));
  Serial.println(F("  SSID=your 2.4 GHz network name"));
  Serial.println(F("  PASS=your network password"));
  Serial.println(F("  CONNECT"));
  Serial.println(F("  STATUS"));
  Serial.println(F("  GATEWAY=computer hotspot IPv4"));
  Serial.println(F("  GWKEY=64-character gateway key"));
  Serial.println(F("Credentials are kept in RAM for this test; enter them again after reset."));
}

void printWifiStatus() {
  if (!wifiRequested) {
    Serial.println(F("WIFI=WAITING_FOR_LOCAL_SETUP"));
    return;
  }
  const int status = WiFi.status();
  if (status == WL_CONNECTED) {
    Serial.print(F("WIFI=CONNECTED | IP="));
    Serial.print(WiFi.localIP());
    Serial.print(F(" | RSSI="));
    Serial.print(WiFi.RSSI());
    Serial.println(F(" dBm"));
  } else {
    Serial.print(F("WIFI=NOT_CONNECTED | STATUS="));
    Serial.println(status);
    if (status == WL_NO_SSID_AVAIL) {
      Serial.println(F("Network not found: check its name, 2.4 GHz band and hotspot power."));
    } else if (status == WL_CONNECT_FAILED) {
      Serial.println(F("Connection failed: check password and network security mode."));
    }
  }
}

void processLocalCommand(const char* line) {
  if (strncmp(line, "SSID=", 5) == 0) {
    const size_t length = strlen(line + 5);
    if (length == 0 || length > 32) {
      Serial.println(F("SSID must contain 1 to 32 bytes."));
      return;
    }
    memcpy(wifiSsid, line + 5, length + 1);
    ssidReceived = true;
    Serial.println(F("SSID received."));
  } else if (strncmp(line, "PASS=", 5) == 0) {
    const size_t length = strlen(line + 5);
    if (length < 8 || length > 63) {
      Serial.println(F("For this test, use a WPA/WPA2 password of 8 to 63 characters."));
      return;
    }
    memset(wifiPassword, 0, sizeof(wifiPassword));
    memcpy(wifiPassword, line + 5, length);
    passwordReceived = true;
    Serial.println(F("Password received (not echoed)."));
  } else if (strcmp(line, "CONNECT") == 0) {
    if (!ssidReceived || !passwordReceived) {
      Serial.println(F("Enter SSID=... and PASS=... first."));
      return;
    }
    wifiBeginPending = true;
    Serial.println(F("WiFi connection queued; local water-contact control continues."));
  } else if (strncmp(line, "GATEWAY=", 8) == 0) {
    IPAddress candidate;
    if (!candidate.fromString(line + 8) || candidate[0] == 0 || candidate[0] >= 224) {
      Serial.println(F("Invalid gateway IPv4 address."));
      return;
    }
    gatewayIp = candidate;
    gatewayIpSet = true;
    telemetryDirty = true;
    Serial.println(F("Gateway address received."));
  } else if (strncmp(line, "GWKEY=", 6) == 0) {
    if (strlen(line + 6) != 64 || strspn(line + 6, "0123456789abcdef") != 64) {
      Serial.println(F("Gateway key must contain 64 lowercase hex characters."));
      return;
    }
    memcpy(gatewayKey, line + 6, 65);
    gatewayKeySet = true;
    telemetryDirty = true;
    Serial.println(F("Gateway key received (not echoed)."));
  } else if (strcmp(line, "STATUS") == 0) {
    printWifiStatus();
    printGatewayStatus();
  } else if (strcmp(line, "HELP") == 0) {
    printWifiHelp();
  } else {
    Serial.println(F("Unknown command. Send HELP. Input is not echoed."));
  }
}

void updateLocalCommands() {
  // Bounded input avoids waiting for a complete line inside the control loop.
  for (uint8_t count = 0; count < 32 && Serial.available() > 0; ++count) {
    const char value = static_cast<char>(Serial.read());
    if (value == '\r' || value == '\n') {
      if (commandOverflow) {
        Serial.println(F("Command too long; send a shorter line."));
      } else if (commandLength > 0) {
        commandLine[commandLength] = '\0';
        processLocalCommand(commandLine);
      }
      memset(commandLine, 0, sizeof(commandLine));
      commandLength = 0;
      commandOverflow = false;
    } else if (value != '\0' && !commandOverflow) {
      if (commandLength + 1 < sizeof(commandLine)) {
        commandLine[commandLength++] = value;
      } else {
        commandOverflow = true;
      }
    }
  }
}

void updateWifi(unsigned long now) {
  // Start radio configuration outside the servo movement and sound pulse windows.
  if (wifiBeginPending && !coverServo.attached() && !alarmActive()) {
    wifiBeginPending = false;
    WiFi.persistent(false);
    WiFi.mode(WIFI_STA);
    WiFi.hostname("DryPilot");
    WiFi.setAutoReconnect(true);
    WiFi.begin(wifiSsid, wifiPassword);
    wifiRequested = true;
    wifiStartedAt = millis();
    wifiTimeoutReported = false;
    lastWifiStatus = -1;
    Serial.println(F("WIFI=CONNECTING | local control stays active"));
    return;
  }
  if (!wifiRequested) return;
  const int status = WiFi.status();
  if (status != lastWifiStatus) {
    lastWifiStatus = status;
    printWifiStatus();
  }
  if (status != WL_CONNECTED && !wifiTimeoutReported &&
      now - wifiStartedAt >= 25000UL) {
    wifiTimeoutReported = true;
    Serial.println(F("WIFI=CHECK_SETUP | still not connected after 25 s"));
    Serial.println(F("Check network name, password and 2.4 GHz support; then send CONNECT."));
  }
}

void setup() {
  digitalWrite(BUZZER_PIN, HIGH);
  pinMode(BUZZER_PIN, OUTPUT);
  digitalWrite(SERVO_PIN, LOW);
  pinMode(SERVO_PIN, OUTPUT);
  pinMode(WATER_CONTACT_PIN, INPUT);
  Serial.begin(115200);
  WiFi.persistent(false);
  WiFi.mode(WIFI_OFF);
  climateSensor.begin();
  delay(1500);
  Serial.println();
  Serial.println(F("DryPilot cloud link | local control + WiFi gateway"));
  Serial.println(F("LOW 150 ms: close and alert. HIGH 5 s: open."));
  Serial.println(F("Buzzer: two short tones AFTER servo pulses stop."));
  Serial.println(F("Copper rain plate / D5: UNUSED. Fork AO: disconnected."));
  Serial.println(F("CONTACT is a threshold, not a moisture percentage."));
  Serial.println(F("COVER_CMD is not measured physical position."));
  snprintf(telemetryBootId, sizeof(telemetryBootId), "%06lx-%08lx",
           static_cast<unsigned long>(ESP.getChipId()), static_cast<unsigned long>(os_random()));
  contactCandidate = digitalRead(WATER_CONTACT_PIN);
  candidateSince = millis();
  commandCover(false, millis());
  printWifiHelp();
}

void loop() {
  updateLocalCommands();
  const unsigned long now = millis();
  const int contactRaw = digitalRead(WATER_CONTACT_PIN);
  if (contactRaw != contactCandidate) {
    contactCandidate = contactRaw;
    candidateSince = now;
  }
  const unsigned long confirmMs =
      contactCandidate == LOW ? WET_CONFIRM_MS : DRY_CONFIRM_MS;
  if (now - candidateSince >= confirmMs) {
    const ContactState confirmed =
        contactCandidate == LOW ? ContactState::WET : ContactState::DRY;
    if (confirmed != contactState) {
      contactState = confirmed;
      telemetryDirty = true;
      if (contactState == ContactState::WET) alarmPending = true;
    }
  }
  commandCover(contactState == ContactState::DRY, now);
  if (coverServo.attached() && now - servoCommandAt >= SERVO_SETTLE_MS) {
    coverServo.detach();
    telemetryDirty = true;
    pinMode(SERVO_PIN, OUTPUT);
    digitalWrite(SERVO_PIN, LOW);
  }
  updateAlarm(now);

  if (now - lastReport >= 1000UL) {
    lastReport = now;
    Serial.print(F("FORK_DO="));
    Serial.print(contactRaw);
    Serial.print(F(" | CONTACT="));
    if (contactState == ContactState::UNKNOWN) Serial.print(F("CHECKING"));
    else Serial.print(contactState == ContactState::WET ? F("WET") : F("DRY"));
    Serial.print(F(" | COVER_CMD="));
    if (servoFault) Serial.println(F("ERROR"));
    else Serial.println(coverOpenCommand ? F("OPEN") : F("CLOSED"));
  }
  // DHT reads briefly mask interrupts: keep them outside movement and alerts.
  if (!coverServo.attached() && !alarmActive() && now - lastDhtRead >= 2500UL) {
    lastDhtRead = now;
    const float humidity = climateSensor.readHumidity();
    const float temperature = climateSensor.readTemperature();
    if (isnan(humidity) || isnan(temperature) || humidity < 0.0f ||
        humidity > 100.0f || temperature < -40.0f || temperature > 80.0f) {
      climateValid = false;
      latestTemperature = NAN;
      latestHumidity = NAN;
      Serial.println(F("DHT=INVALID | water-contact control continues"));
    } else {
      climateValid = true;
      latestTemperature = temperature;
      latestHumidity = humidity;
      Serial.print(F("Temperature: "));
      Serial.print(temperature, 1);
      Serial.print(F(" C | Air humidity: "));
      Serial.print(humidity, 1);
      Serial.println(F(" %"));
    }
  }
  updateWifi(now);
  updateGatewayTelemetry(millis(), contactRaw);
  delay(10);
}

