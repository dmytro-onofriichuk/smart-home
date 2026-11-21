// Розумний дім v4.0 - вузол-хаб на ESP32 з підключенням до сайту
// Розвиток v3.0 (ЛР3): та сама логіка + Wi-Fi + MQTT + наскрізне шифрування.
//
// Безпека зв'язку:
//  - брокер публічний (broker.hivemq.com), тому ВСІ дані й команди шифруються
//    AES-256-GCM; ключ виводиться з пароля власника через PBKDF2-SHA256;
//  - пароля в коді НЕМАЄ: його вводять у Serial Monitor після запуску;
//  - кожне повідомлення прив'язане до свого топіка (AAD), тому його не можна
//    «перекласти» в інший канал;
//  - команди мають час і одноразовий номер (nonce): повтор старої команди
//    (replay attack) відкидається;
//  - уся критична логіка (газ, протікання, сирена) працює і без мережі.

#include <WiFi.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>
#include <Wire.h>
#include <LiquidCrystal_I2C.h>
#include <DHT.h>
#include <ESP32Servo.h>
#include <time.h>
#include "mbedtls/version.h"
#include "mbedtls/gcm.h"
#include "mbedtls/md.h"
#include "mbedtls/pkcs5.h"
#include "mbedtls/base64.h"

// Типи оголошено на початку: Arduino генерує прототипи функцій угорі файлу
struct HomeEvent { uint32_t ts; uint32_t up; char type[12]; char msg[48]; };
struct Button { uint8_t pin; bool last, stable; unsigned long changed; };

// ---------------- Мережа ----------------
const char* WIFI_SSID   = "Wokwi-GUEST";   // Wi-Fi симулятора
const char* MQTT_HOST   = "broker.hivemq.com";
const uint16_t MQTT_PORT = 1883;
const char* HOUSE_ID    = "9yub7aayg3lv";  // ідентифікатор дому (не секрет)
const uint32_t KDF_ITER = 20000;           // ітерації PBKDF2 (як на сайті)

// ---------------- Піни ESP32 ----------------
#define DHT_PIN      15
#define GAS_PIN      34   // ADC1, MQ-2 + стягувальний 10 кОм
#define LDR_PIN      35   // освітленість
#define TDS_PIN      36   // VP: якість води після фільтра
#define BAT_PIN      39   // VN: заряд акумулятора ДБЖ
#define PIR_HOME     32   // рух у будинку (присутність / проникнення)
#define PIR_YARD     33   // рух у дворі
#define DOOR_PIN     27   // геркон: LOW - зачинено
#define LEAK_PIN     26   // протікання: LOW - вода
#define MAINS_PIN    25   // наявність мережі 220 В: LOW - є
#define BTN_MODE     5    // AUTO <-> MANUAL
#define BTN_ARM      18   // охорона
#define RELAY_FAN    4
#define RELAY_VALVE  16   // HIGH - головний клапан закрито
#define SERVO_PIN    13
#define BUZZER_PIN   17
#define LED_GREEN    19
#define LED_YELLOW   23
#define LED_RED      2
#define LED_CAM      14
#define LED_YARD     12

// ---------------- Калібрування MQ-2 (12 біт, 3,3 В) ----------------
const int   CAL_N = 7;
const int   CAL_RAW[CAL_N] = { 841, 1637, 2586, 3338, 3763, 3959, 4043 };
const float CAL_LOG[CAL_N] = { -1, 0, 1, 2, 3, 4, 5 };
const int RAW_FAULT_LOW = 600, RAW_FAULT_HIGH = 4085;

// ---------------- Пороги з гістерезисом ----------------
const float GAS_WARN_ON = 1000, GAS_WARN_OFF = 800;
const float GAS_DANGER_ON = 3000, GAS_DANGER_OFF = 2500;
const float HUM_ON = 70, HUM_OFF = 65, HYST_T = 0.5;
const int   TDS_ON = 300, TDS_OFF = 250;
const int   DARK_ON = 2400, DARK_OFF = 2000;      // сирий АЦП LDR, 12 біт
const int   BAT_SHED = 30, BAT_LOW = 15;           // % заряду ДБЖ

// ---------------- Часові параметри, мс ----------------
const unsigned long DHT_MS = 2000, FAST_MS = 250, LCD_MS = 500, TELE_MS = 2000;
const unsigned long FAN_RUN_MS = 15000, YARD_MS = 20000, CAM_MS = 10000;
const unsigned long PRESENCE_MS = 60000;   // людина вважається присутньою 60 с після руху
const unsigned long GUARD_MS = 30000;      // через 30 с тривоги - виклик охорони
const unsigned long SILENCE_MS = 60000, DEBOUNCE_MS = 50;

enum AirState { S_NORM, S_VENT, S_WARN, S_DANGER, S_FAULT };
const char* AIR_KEYS[] = { "NORM", "VENT", "WARN", "DANGER", "FAULT" };
enum SecState { SEC_OFF, SEC_ARMED, SEC_ALARM };
const char* SEC_KEYS[] = { "OFF", "ARMED", "ALARM" };

DHT dht(DHT_PIN, DHT22);
Servo vent;
LiquidCrystal_I2C lcd(0x27, 20, 4);
WiFiClient net;
PubSubClient mqtt(net);

// ---------------- Стан ----------------
bool  autoMode = true, manualFan = false, heatDemand = false, override = false;
float targetT = 25.0, ppm = 0, temp = 0, hum = 0, hi = 0;
bool  dhtOk = false, fanOn = false, occupied = false;
int   gasRaw = 0, damper = 0;
AirState air = S_NORM;
SecState sec = SEC_OFF;
bool  doorOpen = false, motionHome = false, motionYard = false, night = false, yardLight = false;
int   ldrRaw = 0, camId = 0;
bool  leak = false, valveClosed = false, filterBad = false, mains = true, shed = false;
int   tds = 0, battery = 100;
bool  guardCalled = false;
unsigned long fanUntil = 0, yardUntil = 0, camUntil = 0, lastMotion = 0, alarmSince = 0, silenceUntil = 0;
unsigned long tDht = 0, tFast = 0, tLcd = 0, tTele = 0, tBeep = 0, tNet = 0;
bool  beepPhase = false;

// Кнопки з антибрязкотом (як у ЛР3)
Button bMode = { BTN_MODE, HIGH, HIGH, 0 }, bArm = { BTN_ARM, HIGH, HIGH, 0 };
bool wasPressed(Button &b) {
  bool r = digitalRead(b.pin), pressed = false;
  if (r != b.last) b.changed = millis();
  if (millis() - b.changed > DEBOUNCE_MS && r != b.stable) {
    b.stable = r;
    pressed = (r == LOW);
  }
  b.last = r;
  return pressed;
}

// ---------------- Криптографія ----------------
uint8_t aesKey[32];
bool keyReady = false;
char keyFp[9] = "--------";              // відбиток ключа для звірки з сайтом
String serialLine;
char topicBuf[64];

const char* topic(const char* leaf) {
  snprintf(topicBuf, sizeof(topicBuf), "sh4/%s/%s", HOUSE_ID, leaf);
  return topicBuf;
}

bool deriveKey(const String& pass) {
  String salt = String("smarthome-v4:") + HOUSE_ID;
  int r;
#if MBEDTLS_VERSION_NUMBER >= 0x03000000
  r = mbedtls_pkcs5_pbkdf2_hmac_ext(MBEDTLS_MD_SHA256,
        (const uint8_t*)pass.c_str(), pass.length(),
        (const uint8_t*)salt.c_str(), salt.length(), KDF_ITER, 32, aesKey);
#else
  mbedtls_md_context_t ctx;
  mbedtls_md_init(&ctx);
  r = mbedtls_md_setup(&ctx, mbedtls_md_info_from_type(MBEDTLS_MD_SHA256), 1);
  if (r == 0) r = mbedtls_pkcs5_pbkdf2_hmac(&ctx,
        (const uint8_t*)pass.c_str(), pass.length(),
        (const uint8_t*)salt.c_str(), salt.length(), KDF_ITER, 32, aesKey);
  mbedtls_md_free(&ctx);
#endif
  if (r != 0) return false;
  // відбиток: перші 4 байти SHA-256(ключ) - не розкриває сам ключ
  uint8_t h[32];
  mbedtls_md(mbedtls_md_info_from_type(MBEDTLS_MD_SHA256), aesKey, 32, h);
  snprintf(keyFp, sizeof(keyFp), "%02X%02X%02X%02X", h[0], h[1], h[2], h[3]);
  return true;
}

String b64enc(const uint8_t* d, size_t n) {
  size_t olen = 0;
  mbedtls_base64_encode(nullptr, 0, &olen, d, n);
  String s; s.reserve(olen);
  std::unique_ptr<uint8_t[]> o(new uint8_t[olen + 1]);
  mbedtls_base64_encode(o.get(), olen + 1, &olen, d, n);
  o[olen] = 0;
  return String((char*)o.get());
}

// Шифрує JSON-рядок; AAD = повна назва топіка
String seal(const char* tp, const String& plain) {
  uint8_t iv[12];
  for (int i = 0; i < 12; i += 4) { uint32_t r = esp_random(); memcpy(iv + i, &r, 4); }
  size_t n = plain.length();
  std::unique_ptr<uint8_t[]> buf(new uint8_t[n + 16]);
  mbedtls_gcm_context g;
  mbedtls_gcm_init(&g);
  mbedtls_gcm_setkey(&g, MBEDTLS_CIPHER_ID_AES, aesKey, 256);
  mbedtls_gcm_crypt_and_tag(&g, MBEDTLS_GCM_ENCRYPT, n, iv, 12,
      (const uint8_t*)tp, strlen(tp), (const uint8_t*)plain.c_str(),
      buf.get(), 16, buf.get() + n);
  mbedtls_gcm_free(&g);
  return String("{\"v\":1,\"iv\":\"") + b64enc(iv, 12) + "\",\"ct\":\"" + b64enc(buf.get(), n + 16) + "\"}";
}

// Розшифровує конверт {"iv","ct"}; false - підробка або чужий ключ
bool unseal(const char* tp, const uint8_t* payload, size_t len, String& out) {
  JsonDocument env;
  if (deserializeJson(env, payload, len)) return false;
  const char* ivs = env["iv"]; const char* cts = env["ct"];
  if (!ivs || !cts) return false;
  uint8_t iv[16]; size_t ivLen = 0;
  if (mbedtls_base64_decode(iv, sizeof(iv), &ivLen, (const uint8_t*)ivs, strlen(ivs)) || ivLen != 12) return false;
  size_t cap = strlen(cts), ctLen = 0;
  if (cap > 1500) return false;                          // захист від надто великих пакетів
  std::unique_ptr<uint8_t[]> ct(new uint8_t[cap]);
  if (mbedtls_base64_decode(ct.get(), cap, &ctLen, (const uint8_t*)cts, cap) || ctLen <= 16) return false;
  size_t n = ctLen - 16;
  std::unique_ptr<uint8_t[]> pt(new uint8_t[n + 1]);
  mbedtls_gcm_context g;
  mbedtls_gcm_init(&g);
  mbedtls_gcm_setkey(&g, MBEDTLS_CIPHER_ID_AES, aesKey, 256);
  int r = mbedtls_gcm_auth_decrypt(&g, n, iv, 12, (const uint8_t*)tp, strlen(tp),
                                   ct.get() + n, 16, ct.get(), pt.get());
  mbedtls_gcm_free(&g);
  if (r != 0) return false;
  pt[n] = 0;
  out = String((char*)pt.get());
  return true;
}

// ---------------- Журнал подій (кільцевий буфер) ----------------
const int HIST_N = 40;
HomeEvent hist[HIST_N];
int histHead = 0, histCount = 0;

uint32_t nowTs() { time_t t = time(nullptr); return t > 1700000000 ? (uint32_t)t : 0; }

void publishEvent(const HomeEvent& e) {
  if (!keyReady || !mqtt.connected()) return;
  JsonDocument d;
  d["ts"] = e.ts; d["up"] = e.up; d["type"] = e.type; d["msg"] = e.msg;
  String s; serializeJson(d, s);
  const char* tp = topic("evt");
  String sealed = seal(tp, s);
  mqtt.publish(tp, sealed.c_str());
}

void logEvent(const char* type, const char* msg) {
  HomeEvent& e = hist[histHead];
  e.ts = nowTs(); e.up = millis() / 1000;
  strlcpy(e.type, type, sizeof(e.type)); strlcpy(e.msg, msg, sizeof(e.msg));
  histHead = (histHead + 1) % HIST_N;
  if (histCount < HIST_N) histCount++;
  Serial.printf("[%lus] %s: %s\n", millis() / 1000, type, msg);
  publishEvent(e);
}

void publishHistory() {
  JsonDocument d;
  JsonArray a = d["events"].to<JsonArray>();
  for (int i = 0; i < histCount; i++) {
    const HomeEvent& e = hist[(histHead - histCount + i + HIST_N) % HIST_N];
    JsonObject o = a.add<JsonObject>();
    o["ts"] = e.ts; o["up"] = e.up; o["type"] = e.type; o["msg"] = e.msg;
  }
  d["now_up"] = millis() / 1000;
  String s; serializeJson(d, s);
  const char* tp = topic("hist");
  String sealed = seal(tp, s);
  mqtt.publish(tp, sealed.c_str());
}

// ---------------- Допоміжні ----------------
float gasPpm(int raw) {
  if (raw <= CAL_RAW[0]) return pow(10, CAL_LOG[0]);
  if (raw >= CAL_RAW[CAL_N - 1]) return pow(10, CAL_LOG[CAL_N - 1]);
  for (int i = 1; i < CAL_N; i++)
    if (raw <= CAL_RAW[i]) {
      float k = (float)(raw - CAL_RAW[i - 1]) / (CAL_RAW[i] - CAL_RAW[i - 1]);
      return pow(10, CAL_LOG[i - 1] + k * (CAL_LOG[i] - CAL_LOG[i - 1]));
    }
  return 0;
}

AirState nextAir(AirState p) {
  if (gasRaw < RAW_FAULT_LOW || gasRaw > RAW_FAULT_HIGH) return S_FAULT;
  if (ppm >= GAS_DANGER_ON) return S_DANGER;
  if (p == S_DANGER && ppm >= GAS_DANGER_OFF) return S_DANGER;
  if (ppm >= GAS_WARN_ON) return S_WARN;
  if ((p == S_WARN || p == S_DANGER) && ppm >= GAS_WARN_OFF) return S_WARN;
  if (dhtOk && hum > HUM_ON) return S_VENT;
  if (p == S_VENT && dhtOk && hum > HUM_OFF) return S_VENT;
  return S_NORM;
}

void setLeds(bool g, bool y, bool r) {
  digitalWrite(LED_GREEN, g); digitalWrite(LED_YELLOW, y); digitalWrite(LED_RED, r);
}

void camera(int id, const char* why) {
  camId = id; camUntil = millis() + CAM_MS;
  char m[48]; snprintf(m, sizeof(m), "CAM%d: %s", id, why);
  logEvent("CAMERA", m);
}

// ---------------- 1. Кнопки та команди ----------------
void setMode(bool a, const char* src) {
  autoMode = a; manualFan = fanOn;          // безударний перехід
  char m[48]; snprintf(m, sizeof(m), "%s (%s)", a ? "AUTO" : "MANUAL", src);
  logEvent("MODE", m);
}
void setArm(bool on, const char* src) {
  sec = on ? SEC_ARMED : SEC_OFF; guardCalled = false;
  char m[48]; snprintf(m, sizeof(m), "%s (%s)", on ? "ARMED" : "DISARMED", src);
  logEvent("SECURITY", m);
}

void handleButtons() {
  if (wasPressed(bMode)) setMode(!autoMode, "button");
  if (wasPressed(bArm))  setArm(sec == SEC_OFF, "button");
}

// Захист від повтору: останні 16 nonce + перевірка часу
uint32_t seenNonce[16]; int seenIdx = 0;
uint32_t lastCmdTs = 0;
unsigned long cmdWindow = 0; int cmdCount = 0;

void handleCommand(const String& plain) {
  JsonDocument d;
  if (deserializeJson(d, plain)) return;
  // явно беззнакові 32 біти: інакше число > 2^31 читається як 0
  uint32_t ts = d["ts"].as<uint32_t>(), n = d["n"].as<uint32_t>();
  uint32_t now = nowTs();
  if (n == 0) return;
  // Підробити майбутню команду без ключа неможливо (GCM), тому перевіряємо лише «старість»:
  //  - старша за 10 хв від годинника вузла (NTP) - відкидаємо;
  //  - старша за останню прийняту більш ніж на 30 с - відкидаємо (повтор старої команди).
  if ((now && ts + 600 < now) || (lastCmdTs && ts + 30 < lastCmdTs)) { logEvent("REJECT", "command too old"); return; }
  for (uint32_t s : seenNonce) if (s == n) { logEvent("REJECT", "replayed command"); return; }
  seenNonce[seenIdx] = n; seenIdx = (seenIdx + 1) % 16;
  if (ts > lastCmdTs) lastCmdTs = ts;
  if (millis() - cmdWindow > 10000) { cmdWindow = millis(); cmdCount = 0; }
  if (++cmdCount > 15) { logEvent("REJECT", "rate limit"); return; }

  const char* c = d["c"] | "";
  if (!strcmp(c, "mode"))      setMode(!strcmp(d["v"] | "", "AUTO"), "site");
  else if (!strcmp(c, "fan"))  {
    if (autoMode) { logEvent("REJECT", "fan: switch to MANUAL first"); return; }
    manualFan = d["v"] | false; logEvent("FAN", manualFan ? "manual ON (site)" : "manual OFF (site)");
  }
  else if (!strcmp(c, "set"))  {
    float v = d["v"] | targetT;
    targetT = constrain(round(v * 2) / 2.0, 18.0, 30.0);
    char m[48]; snprintf(m, sizeof(m), "setpoint %.1f C (site)", targetT); logEvent("SETPOINT", m);
  }
  else if (!strcmp(c, "arm"))  setArm(d["v"] | false, "site");
  else if (!strcmp(c, "silence")) { silenceUntil = millis() + SILENCE_MS; logEvent("SIREN", "silenced 60 s (site)"); }
  else if (!strcmp(c, "valve")) {
    if (leak) { logEvent("REJECT", "valve: leak still present"); return; }
    valveClosed = !strcmp(d["v"] | "open", "close");
    logEvent("WATER", valveClosed ? "valve CLOSED (site)" : "valve OPEN (site)");
  }
  else if (!strcmp(c, "hist")) publishHistory();
  else if (!strcmp(c, "ping")) logEvent("PING", "pong");
}

void onMqtt(char* tp, byte* payload, unsigned int len) {
  String plain;
  if (!unseal(tp, payload, len, plain)) { Serial.println("[net] dropped: bad signature/key"); return; }
  handleCommand(plain);
}

// ---------------- 2. Датчики ----------------
void readSensors(unsigned long now) {
  if (now - tDht >= DHT_MS) {
    tDht = now;
    temp = dht.readTemperature(); hum = dht.readHumidity();
    dhtOk = !(isnan(temp) || isnan(hum));
    if (dhtOk) hi = dht.computeHeatIndex(temp, hum, false);
  }
  if (now - tFast >= FAST_MS) {
    tFast = now;
    gasRaw = analogRead(GAS_PIN); ppm = gasPpm(gasRaw);
    ldrRaw = analogRead(LDR_PIN);
    tds = map(analogRead(TDS_PIN), 0, 4095, 0, 1000);
    battery = map(analogRead(BAT_PIN), 0, 4095, 0, 100);
    doorOpen = digitalRead(DOOR_PIN) == HIGH;        // обрив = «відчинено»
    motionHome = digitalRead(PIR_HOME) == HIGH;
    motionYard = digitalRead(PIR_YARD) == HIGH;
    leak = digitalRead(LEAK_PIN) == LOW;
    mains = digitalRead(MAINS_PIN) == LOW;
    if (motionHome) lastMotion = now;
    occupied = lastMotion && (now - lastMotion < PRESENCE_MS);
  }
}

// ---------------- 3. Клімат ----------------
void climate(unsigned long now) {
  AirState prev = air;
  air = nextAir(prev);
  if (air == S_FAULT) ppm = 0;
  if (air != prev) {
    char m[48]; snprintf(m, sizeof(m), "%s -> %s, %.0f ppm", AIR_KEYS[prev], AIR_KEYS[air], ppm);
    logEvent(air >= S_DANGER ? "GAS_ALARM" : "AIR", m);
  }
  if (dhtOk) {
    if (hi > targetT + HYST_T) heatDemand = true;
    else if (hi < targetT - HYST_T) heatDemand = false;
  }
  override = (air == S_DANGER || air == S_FAULT);
  bool demand;
  if (override) { demand = true; damper = 90; }
  else if (autoMode) {
    bool comfort = heatDemand && occupied && !shed;   // при економії ДБЖ - без комфорту
    demand = (air != S_NORM) || comfort;
    damper = (air == S_NORM && !comfort) ? 0 : 45;
  } else { demand = manualFan; damper = manualFan ? 45 : 0; }
  if (demand) fanUntil = now + FAN_RUN_MS;
  fanOn = (autoMode || override) ? (long)(fanUntil - now) > 0 : manualFan;
  digitalWrite(RELAY_FAN, fanOn);
  vent.write(damper);
  switch (air) {
    case S_NORM:   setLeds(1, 0, 0); break;
    case S_VENT:   setLeds(1, 1, 0); break;
    case S_WARN:   setLeds(0, 1, 0); break;
    case S_DANGER: setLeds(0, 0, 1); break;
    case S_FAULT:  setLeds(0, 1, 1); break;
  }
}

// ---------------- 4. Безпека, камери, територія ----------------
void security(unsigned long now) {
  static bool lastYard = false, lastDoor = false;
  if (sec == SEC_ARMED && (doorOpen || motionHome)) {
    sec = SEC_ALARM; alarmSince = now; guardCalled = false;
    logEvent("INTRUSION", doorOpen ? "door opened while armed" : "motion in house while armed");
    camera(1, doorOpen ? "entrance, door opened" : "hall, motion");
  }
  if (sec == SEC_ALARM && !guardCalled && now - alarmSince >= GUARD_MS) {
    guardCalled = true;
    logEvent("GUARD", "security company notified");
  }
  if (motionYard && !lastYard) {
    if (night && !shed) { yardUntil = now + YARD_MS; logEvent("YARD", "motion at night, light ON 20 s"); }
    if (sec != SEC_OFF) camera(2, "yard, motion");
  }
  if (doorOpen && !lastDoor && sec == SEC_OFF) logEvent("DOOR", "door opened");
  lastYard = motionYard; lastDoor = doorOpen;
  if (!night && ldrRaw > DARK_ON) { night = true;  logEvent("LIGHT", "night"); }
  if (night && ldrRaw < DARK_OFF) { night = false; logEvent("LIGHT", "day"); }
  yardLight = night && !shed && (long)(yardUntil - now) > 0;
  digitalWrite(LED_YARD, yardLight);
  if ((long)(camUntil - now) <= 0) camId = 0;
  digitalWrite(LED_CAM, camId != 0);
}

// ---------------- 5. Вода ----------------
void water() {
  static bool lastLeak = false, lastFilt = false;
  if (!filterBad && tds > TDS_ON) filterBad = true;
  if (filterBad && tds < TDS_OFF) filterBad = false;
  if (leak && !lastLeak) { valveClosed = true; logEvent("LEAK", "water detected, main valve CLOSED"); }
  if (!leak && lastLeak) logEvent("WATER", "leak sensor dry, valve stays closed until confirmed");
  if (filterBad && !lastFilt) logEvent("FILTER", "TDS high, replace cartridge");
  lastLeak = leak; lastFilt = filterBad;
  digitalWrite(RELAY_VALVE, valveClosed);   // клапан лишається закритим до підтвердження
}

// ---------------- 6. Енергія (ДБЖ) ----------------
void power() {
  static bool lastMains = true, lastLow = false;
  if (!mains && lastMains) logEvent("POWER", "mains lost, running on UPS");
  if (mains && !lastMains) logEvent("POWER", "mains restored");
  bool low = !mains && battery < BAT_LOW;
  if (low && !lastLow) logEvent("POWER", "UPS battery low");
  bool newShed = !mains && battery < BAT_SHED;
  if (newShed != shed) logEvent("POWER", newShed ? "load shedding ON" : "load shedding OFF");
  shed = newShed; lastMains = mains; lastLow = low;
}

// ---------------- 7. Звук ----------------
void buzzer(unsigned long now) {
  byte a = 0;
  bool muted = (long)(silenceUntil - now) > 0;
  if (override) a = 1;                                  // газ не можна приглушити
  else if (sec == SEC_ALARM && !muted) a = 2;
  else if (leak && !muted) a = 3;
  if (!a) { noTone(BUZZER_PIN); return; }
  unsigned long period = a == 1 ? 300 : a == 2 ? 400 : 600;
  if (now - tBeep >= period) {
    tBeep = now; beepPhase = !beepPhase;
    if (a == 2) tone(BUZZER_PIN, beepPhase ? 1500 : 1000);
    else if (beepPhase) tone(BUZZER_PIN, a == 1 ? 2000 : 800);
    else noTone(BUZZER_PIN);
  }
}

// ---------------- 8. LCD ----------------
void field(byte c, byte r, const char* s, byte w) {
  lcd.setCursor(c, r);
  byte n = 0;
  while (s[n] && n < w) lcd.print(s[n++]);
  while (n++ < w) lcd.print(' ');
}

void drawLcd() {
  char b[16];
  snprintf(b, sizeof(b), "G:%ld", (long)(ppm + 0.5)); field(0, 0, b, 8);
  if (dhtOk) { snprintf(b, sizeof(b), "H:%d%%", (int)(hum + 0.5)); field(8, 0, b, 6);
               snprintf(b, sizeof(b), "T:%.1f", temp); field(14, 0, b, 6); }
  else field(8, 0, "DHT ERROR", 12);
  snprintf(b, sizeof(b), "HI:%.1f", hi); field(0, 1, b, 8);
  snprintf(b, sizeof(b), "SET:%.1f", targetT); field(8, 1, b, 9);
  field(17, 1, autoMode ? "AUT" : "MAN", 3);
  snprintf(b, sizeof(b), "AIR:%s", AIR_KEYS[air]); field(0, 2, b, 11);
  field(11, 2, fanOn ? (override ? "F:ON!" : "F:ON") : "F:OFF", 6);
  field(17, 2, occupied ? "P:1" : "P:0", 3);
  const char* s3[] = { "S:OFF", "S:ARM", "S:ALM" };
  field(0, 3, s3[sec], 6);
  field(6, 3, leak ? "W:LEAK" : valveClosed ? "W:SHUT" : filterBad ? "W:FILT" : "W:OK", 7);
  field(13, 3, mains ? "E:AC" : "E:BT", 5);
  const char* netS = !keyReady ? "NK" : mqtt.connected() ? "N+" : "N-";
  field(18, 3, netS, 2);
}

// ---------------- 9. Мережа ----------------
void telemetry() {
  JsonDocument d;
  d["ts"] = nowTs(); d["up"] = millis() / 1000;
  if (dhtOk) { d["t"] = round(temp * 10) / 10.0; d["h"] = round(hum); }
  else        { d["t"] = nullptr; d["h"] = nullptr; }
  d["hi"] = round(hi * 10) / 10.0; d["gas"] = round(ppm); d["air"] = AIR_KEYS[air];
  d["fan"] = fanOn; d["damper"] = damper; d["mode"] = autoMode ? "AUTO" : "MANUAL";
  d["set"] = targetT; d["occ"] = occupied; d["ovr"] = override;
  d["sec"] = SEC_KEYS[sec]; d["door"] = doorOpen; d["pir"] = motionHome; d["yard"] = motionYard;
  d["night"] = night; d["light"] = yardLight; d["cam"] = camId; d["guard"] = guardCalled;
  d["tds"] = tds; d["filt"] = filterBad; d["leak"] = leak; d["valve"] = valveClosed ? "CLOSED" : "OPEN";
  d["mains"] = mains; d["bat"] = battery; d["shed"] = shed;
  d["muted"] = (long)(silenceUntil - millis()) > 0; d["rssi"] = WiFi.RSSI(); d["fp"] = keyFp;
  String s; serializeJson(d, s);
  const char* tp = topic("tele");
  String sealed = seal(tp, s);
  mqtt.publish(tp, sealed.c_str(), true);      // retained: сайт одразу бачить останній стан
}

void network(unsigned long now) {
  if (!keyReady) return;
  if (WiFi.status() != WL_CONNECTED) return;     // Wi-Fi підключається у фоні
  if (!mqtt.connected()) {
    if (now - tNet < 5000) return;
    tNet = now;
    char id[24]; snprintf(id, sizeof(id), "sh4-node-%06lX", (unsigned long)(esp_random() & 0xFFFFFF));
    String st = topic("status");
    if (mqtt.connect(id, st.c_str(), 1, true, "offline")) {
      mqtt.publish(st.c_str(), "online", true);
      mqtt.subscribe(topic("cmd"));
      logEvent("NET", "connected to broker");
      publishHistory();
    } else Serial.printf("[net] MQTT failed, rc=%d\n", mqtt.state());
    return;
  }
  mqtt.loop();
  if (now - tTele >= TELE_MS) { tTele = now; telemetry(); }
}

// Введення пароля в Serial Monitor (без відлуння на екран)
void readPassphrase() {
  while (Serial.available()) {
    char ch = Serial.read();
    if (ch == '\r' || ch == '\n') {
      if (serialLine.length() >= 8 && !keyReady) {
        Serial.println("Generating key (PBKDF2)...");
        lcd.setCursor(0, 3); lcd.print("Generating key...   ");
        if (deriveKey(serialLine)) {
          keyReady = true;
          Serial.printf("Key OK. Fingerprint: %s (compare with the site)\n", keyFp);
          WiFi.begin(WIFI_SSID, "", 6);
          configTime(0, 0, "pool.ntp.org");
        }
      } else if (serialLine.length() > 0 && !keyReady) Serial.println("Passphrase too short (min 8)");
      serialLine = "";                                    // пароль більше ніде не зберігається
    } else if (serialLine.length() < 64) serialLine += ch;
  }
}

void setup() {
  Serial.begin(115200);
  dht.begin();
  vent.attach(SERVO_PIN); vent.write(0);
  const uint8_t outs[] = { RELAY_FAN, RELAY_VALVE, BUZZER_PIN, LED_GREEN, LED_YELLOW, LED_RED, LED_CAM, LED_YARD };
  for (uint8_t p : outs) { pinMode(p, OUTPUT); digitalWrite(p, LOW); }
  const uint8_t ins[] = { DOOR_PIN, LEAK_PIN, MAINS_PIN, BTN_MODE, BTN_ARM };
  for (uint8_t p : ins) pinMode(p, INPUT_PULLUP);
  pinMode(PIR_HOME, INPUT); pinMode(PIR_YARD, INPUT);
  analogReadResolution(12);
  lcd.init(); lcd.backlight();
  mqtt.setServer(MQTT_HOST, MQTT_PORT);
  mqtt.setCallback(onMqtt);
  mqtt.setBufferSize(4096);
  mqtt.setKeepAlive(30);
  WiFi.mode(WIFI_STA);
  Serial.println("=== Smart Home Node v4.0 | house " + String(HOUSE_ID) + " ===");
  Serial.println("Local safety logic is running. Type your passphrase and press Enter to go online:");
}

void loop() {
  unsigned long now = millis();
  readPassphrase();
  handleButtons();
  readSensors(now);
  power();
  climate(now);
  security(now);
  water();
  buzzer(now);
  network(now);
  if (now - tLcd >= LCD_MS) { tLcd = now; drawLcd(); }
}
