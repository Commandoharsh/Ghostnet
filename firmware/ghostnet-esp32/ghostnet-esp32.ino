/**
 * GhostNet ESP32 LoRa Gateway Firmware
 * Phase 6 — Physical Hardware Interface
 *
 * Target hardware:
 *   - ESP32 (WROOM-32 or equivalent)
 *   - SX1262 or SX1278 LoRa module (via SPI)
 *
 * Serial protocol:
 *   - Line-delimited JSON over USB serial at 115200 baud.
 *   - Commands from host: IDENTIFY, CONFIGURE, TRANSMIT, STATUS, RESET, LISTEN, STOP_LISTEN
 *   - Events to host: IDENTITY, CONFIGURED, TRANSMITTED, RECEIVED, STATUS, ERROR, READY
 *
 * Library dependencies (install via Arduino Library Manager):
 *   - RadioLib (jgromes/RadioLib) >= 6.0.0  [SX1262 / SX1278 support]
 *   - ArduinoJson >= 6.21.0
 *
 * IMPORTANT — REGULATORY COMPLIANCE:
 *   This firmware defaults to 865.0625 MHz (IN865 Ch0, India).
 *   Before transmitting on any frequency you MUST:
 *     1. Verify the applicable frequency band and power limits for your country.
 *     2. Ensure your hardware is certified/approved for the band.
 *     3. India: Verify WPC/DoT rules under the Indian Wireless Telegraphy Act.
 *     4. EU: Comply with ETSI EN 300 220.
 *     5. USA: Comply with FCC Part 15.
 *   Unlicensed transmission on restricted frequencies is illegal.
 *
 * NOT PHYSICALLY VERIFIED in this release.
 * This firmware is provided as a reference implementation for Phase 6 integration.
 * Hardware testing against actual ESP32 + SX1262 is required before deployment.
 */

#include <SPI.h>
#include <RadioLib.h>
#include <ArduinoJson.h>

// ---------------------------------------------------------------------------
// Pin configuration — adjust for your board
// ---------------------------------------------------------------------------
// SX1262 on TTGO LoRa32 V2.1 (common dev board):
#define LORA_CS_PIN    18
#define LORA_IRQ_PIN   26
#define LORA_RST_PIN   23
#define LORA_BUSY_PIN  33

// SX1278 (Heltec WiFi LoRa 32 V1 / Ra-01):
// #define LORA_CS_PIN    18
// #define LORA_IRQ_PIN   26
// #define LORA_RST_PIN   14

// ---------------------------------------------------------------------------
// Radio instance (comment/uncomment for your chip)
// ---------------------------------------------------------------------------
SX1262 radio = new Module(LORA_CS_PIN, LORA_IRQ_PIN, LORA_RST_PIN, LORA_BUSY_PIN);
// SX1278 radio = new Module(LORA_CS_PIN, LORA_IRQ_PIN, LORA_RST_PIN);

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
#define SERIAL_BAUD       115200
#define MAX_PAYLOAD_BYTES 222
#define FIRMWARE_VERSION  "0.6.0"
#define HARDWARE_ID       "GhostNet-ESP32-LoRa"

static volatile bool rxFlag = false;
static bool listeningMode = false;
static int cmdSeq = 0;

// ---------------------------------------------------------------------------
// Interrupt — set flag when radio signals RX complete
// ---------------------------------------------------------------------------
ICACHE_RAM_ATTR void onReceive() {
  rxFlag = true;
}

// ---------------------------------------------------------------------------
// JSON helpers
// ---------------------------------------------------------------------------
void sendEvent(const char* type, int seq, JsonDocument& payload) {
  StaticJsonDocument<1024> event;
  event["type"] = type;
  if (seq >= 0) event["seq"] = seq;
  event["payload"] = payload;
  event["timestamp"] = ""; // firmware has no RTC; host should timestamp on receipt
  serializeJson(event, Serial);
  Serial.println();
}

void sendError(const char* reason, int seq = -1) {
  StaticJsonDocument<256> payload;
  payload["reason"] = reason;
  StaticJsonDocument<512> event;
  event["type"] = "ERROR";
  if (seq >= 0) event["seq"] = seq;
  event["payload"] = payload;
  serializeJson(event, Serial);
  Serial.println();
}

void sendReady() {
  StaticJsonDocument<512> payload;
  payload["firmware"] = FIRMWARE_VERSION;
  payload["hardware"] = HARDWARE_ID;
  StaticJsonDocument<512> event;
  event["type"] = "READY";
  event["payload"] = payload;
  serializeJson(event, Serial);
  Serial.println();
}

// ---------------------------------------------------------------------------
// Base64 decode (minimal implementation)
// RFC 4648 compliant; ignores whitespace.
// ---------------------------------------------------------------------------
static const char* B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

int b64Index(char c) {
  for (int i = 0; i < 64; i++) if (B64_CHARS[i] == c) return i;
  return -1;
}

int b64Decode(const char* input, uint8_t* output, int maxLen) {
  int len = strlen(input);
  int outLen = 0;
  for (int i = 0; i < len; i += 4) {
    if (outLen >= maxLen - 3) return -1; // overflow guard
    int a = b64Index(input[i]);
    int b = (i+1 < len) ? b64Index(input[i+1]) : 0;
    int c = (i+2 < len) ? b64Index(input[i+2]) : 0;
    int d = (i+3 < len) ? b64Index(input[i+3]) : 0;
    if (a < 0 || b < 0) break;
    output[outLen++] = (a << 2) | (b >> 4);
    if (input[i+2] != '=' && c >= 0) output[outLen++] = ((b & 0xf) << 4) | (c >> 2);
    if (input[i+3] != '=' && d >= 0) output[outLen++] = ((c & 0x3) << 6) | d;
  }
  return outLen;
}

// ---------------------------------------------------------------------------
// Base64 encode
// ---------------------------------------------------------------------------
void b64Encode(const uint8_t* input, int len, char* output) {
  int i, j = 0;
  for (i = 0; i < len; i += 3) {
    int a = input[i];
    int b = (i+1 < len) ? input[i+1] : 0;
    int c = (i+2 < len) ? input[i+2] : 0;
    output[j++] = B64_CHARS[a >> 2];
    output[j++] = B64_CHARS[((a & 3) << 4) | (b >> 4)];
    output[j++] = (i+1 < len) ? B64_CHARS[((b & 0xf) << 2) | (c >> 6)] : '=';
    output[j++] = (i+2 < len) ? B64_CHARS[c & 0x3f] : '=';
  }
  output[j] = '\0';
}

// ---------------------------------------------------------------------------
// Command handlers
// ---------------------------------------------------------------------------

void handleIdentify(int seq) {
  StaticJsonDocument<256> payload;
  payload["firmware"] = FIRMWARE_VERSION;
  payload["hardware"] = HARDWARE_ID;
  payload["version"] = FIRMWARE_VERSION;
  payload["radioChip"] = "SX1262"; // Update if using SX1278
  StaticJsonDocument<512> event;
  event["type"] = "IDENTITY";
  event["seq"] = seq;
  event["payload"] = payload;
  serializeJson(event, Serial);
  Serial.println();
}

void handleConfigure(JsonObject configObj, int seq) {
  float freq   = configObj["frequencyMHz"]   | 865.0625f;
  int   sf     = configObj["spreadingFactor"] | 9;
  float bw     = configObj["bandwidthKHz"]   | 125.0f;
  int   cr     = configObj["codingRate"]     | 5; // "4/5" -> 5
  int   pwr    = configObj["txPowerDbm"]     | 14;
  int   pre    = configObj["preambleLength"] | 8;
  int   sw     = configObj["syncWord"]       | 0x12;

  // Coding rate: "4/5" = RADIOLIB_LORA_CR_4_5, etc.
  // RadioLib uses numeric coding rate directly.

  int state = radio.begin(freq, bw, sf, cr, sw, pwr, pre);
  if (state != RADIOLIB_ERR_NONE) {
    char buf[64];
    snprintf(buf, sizeof(buf), "Radio begin() failed: code %d", state);
    sendError(buf, seq);
    return;
  }

  StaticJsonDocument<64> payload;
  payload["applied"] = true;
  StaticJsonDocument<256> event;
  event["type"] = "CONFIGURED";
  event["seq"] = seq;
  event["payload"] = payload;
  serializeJson(event, Serial);
  Serial.println();
}

void handleTransmit(const char* packetB64, int seq) {
  uint8_t buf[MAX_PAYLOAD_BYTES + 32];
  int len = b64Decode(packetB64, buf, sizeof(buf));
  if (len < 0 || len > MAX_PAYLOAD_BYTES + 16) {
    sendError("Payload too large or base64 decode failed", seq);
    return;
  }

  unsigned long start = millis();
  int state = radio.transmit(buf, len);
  unsigned long elapsed = millis() - start;

  StaticJsonDocument<128> payload;
  if (state == RADIOLIB_ERR_NONE) {
    payload["accepted"] = true;
    payload["airTimeMs"] = (int)elapsed;
  } else {
    char buf2[64];
    snprintf(buf2, sizeof(buf2), "Transmit failed: code %d", state);
    payload["accepted"] = false;
    payload["reason"] = buf2;
  }

  StaticJsonDocument<256> event;
  event["type"] = "TRANSMITTED";
  event["seq"] = seq;
  event["payload"] = payload;
  serializeJson(event, Serial);
  Serial.println();
}

void handleListen(int seq) {
  radio.setDio1Action(onReceive);
  int state = radio.startReceive();
  if (state != RADIOLIB_ERR_NONE) {
    char buf[64];
    snprintf(buf, sizeof(buf), "startReceive() failed: code %d", state);
    sendError(buf, seq);
    return;
  }
  listeningMode = true;

  StaticJsonDocument<64> payload;
  payload["listening"] = true;
  StaticJsonDocument<256> event;
  event["type"] = "CONFIGURED";
  event["seq"] = seq;
  event["payload"] = payload;
  serializeJson(event, Serial);
  Serial.println();
}

void handleStopListen(int seq) {
  radio.standby();
  listeningMode = false;

  StaticJsonDocument<64> payload;
  payload["listening"] = false;
  StaticJsonDocument<256> event;
  event["type"] = "CONFIGURED";
  event["seq"] = seq;
  event["payload"] = payload;
  serializeJson(event, Serial);
  Serial.println();
}

void handleStatus(int seq) {
  StaticJsonDocument<128> payload;
  payload["state"] = listeningMode ? "ready" : "connected";
  StaticJsonDocument<256> event;
  event["type"] = "STATUS";
  event["seq"] = seq;
  event["payload"] = payload;
  serializeJson(event, Serial);
  Serial.println();
}

void handleReset(int seq) {
  radio.reset();
  listeningMode = false;
  StaticJsonDocument<64> payload;
  payload["reset"] = true;
  StaticJsonDocument<256> event;
  event["type"] = "CONFIGURED";
  event["seq"] = seq;
  event["payload"] = payload;
  serializeJson(event, Serial);
  Serial.println();
}

// ---------------------------------------------------------------------------
// RX polling
// ---------------------------------------------------------------------------
void pollRx() {
  if (!rxFlag) return;
  rxFlag = false;

  uint8_t rxBuf[MAX_PAYLOAD_BYTES + 32];
  size_t rxLen = 0;
  int state = radio.readData(rxBuf, sizeof(rxBuf));
  if (state != RADIOLIB_ERR_NONE) {
    radio.startReceive(); // re-arm
    return;
  }

  rxLen = radio.getPacketLength();
  int rssi = (int)radio.getRSSI();
  float snr = radio.getSNR();

  // Encode received bytes to base64.
  char encoded[(MAX_PAYLOAD_BYTES + 32) * 2];
  b64Encode(rxBuf, rxLen, encoded);

  StaticJsonDocument<512> payload;
  payload["packetB64"] = encoded;
  payload["rssi"] = rssi;
  payload["snr"] = snr;
  payload["timestamp"] = "";

  StaticJsonDocument<768> event;
  event["type"] = "RECEIVED";
  event["payload"] = payload;
  serializeJson(event, Serial);
  Serial.println();

  radio.startReceive(); // re-arm for next packet
}

// ---------------------------------------------------------------------------
// Setup & loop
// ---------------------------------------------------------------------------

void setup() {
  Serial.begin(SERIAL_BAUD);
  while (!Serial) delay(10);

  SPI.begin();

  // Initial radio startup with safe defaults.
  int state = radio.begin(
    865.0625f, // frequencyMHz
    125.0f,    // bandwidthKHz
    9,         // spreadingFactor
    5,         // codingRate (4/5)
    0x12,      // syncWord (private)
    14,        // txPowerDbm
    8          // preambleLength
  );

  if (state != RADIOLIB_ERR_NONE) {
    char buf[64];
    snprintf(buf, sizeof(buf), "Radio init failed: code %d", state);
    // Send error but continue — host will retry CONFIGURE.
    sendError(buf);
  }

  sendReady();
}

String serialBuffer = "";

void loop() {
  // Poll RX flag.
  pollRx();

  // Read serial input.
  while (Serial.available()) {
    char c = Serial.read();
    if (c == '\n') {
      if (serialBuffer.length() > 0) {
        processSerialLine(serialBuffer);
        serialBuffer = "";
      }
    } else if (c != '\r') {
      if (serialBuffer.length() < 4096) {
        serialBuffer += c;
      }
    }
  }
}

void processSerialLine(const String& line) {
  StaticJsonDocument<4096> doc;
  DeserializationError err = deserializeJson(doc, line);
  if (err) {
    sendError("JSON parse error");
    return;
  }

  const char* type = doc["type"] | "";
  int seq = doc["seq"] | -1;
  JsonObject payload = doc["payload"].as<JsonObject>();

  if (strcmp(type, "IDENTIFY") == 0) {
    handleIdentify(seq);
  } else if (strcmp(type, "CONFIGURE") == 0) {
    JsonObject cfg = payload["config"].as<JsonObject>();
    handleConfigure(cfg, seq);
  } else if (strcmp(type, "TRANSMIT") == 0) {
    const char* b64 = payload["packetB64"] | "";
    handleTransmit(b64, seq);
  } else if (strcmp(type, "STATUS") == 0) {
    handleStatus(seq);
  } else if (strcmp(type, "RESET") == 0) {
    handleReset(seq);
  } else if (strcmp(type, "LISTEN") == 0) {
    handleListen(seq);
  } else if (strcmp(type, "STOP_LISTEN") == 0) {
    handleStopListen(seq);
  } else {
    sendError("Unknown command type");
  }
}
