const express = require("express");
const cors = require("cors");
const fs = require("fs");
// Предпочитать IPv4 при резолвинге (через VPN IPv6 часто недоступен и запросы виснут).
try { require("dns").setDefaultResultOrder?.("ipv4first"); } catch (_) {}
const path = require("path");
const fetch = require("node-fetch");
const os = require("os");
const { execFile, execSync } = require("child_process");
let mqtt = null;
try {
  mqtt = require("mqtt");
} catch (e) {
  console.warn("MQTT package is not installed yet. Zigbee integration will stay offline until npm install installs mqtt.");
}

const app = express();
const PORT = Number(process.env.PORT || 3010);
const HOST = process.env.HOST || "0.0.0.0";
const MAX_EVENT_LOG = 250;
const MAX_NOTIFICATIONS = 80;
const DEVICE_TIMEOUT_MS = 90 * 1000;
const TELEGRAM_API_BASE = "https://api.telegram.org";

const ARDUINO_IP = "192.168.0.115";
const ARDUINO_PORT = 80;

async function sendToArduino(cmd) {
  try {
    const url = `http://${ARDUINO_IP}:${ARDUINO_PORT}/${cmd}`;
    const resp = await fetch(url, { timeout: 1000 });
    if (!resp.ok) throw new Error("HTTP " + resp.status);
    return await resp.text();
  } catch (e) {
    console.error("Ошибка связи с Arduino:", e.message);
    return null;
  }
}

const STATE_PATH = path.join(__dirname, "state.json");
const SENSORS_PATH = path.join(__dirname, "sensors.json");
const VALID_LEAK_STATUSES = new Set(["dry", "leak", "unknown"]);
const SENSOR_LABELS = {
  leakSensor: "Ванная",
  washingMachineSensor: "Стиральная машина",
  dishwasherSensor: "Посудомойка",
  kitchenSensor: "Кухня"
};

function readStaticSensors() {
  try {
    const raw = fs.readFileSync(SENSORS_PATH, "utf8");
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed;
  } catch (e) {
    console.warn("Не удалось прочитать sensors.json, использую встроенный fallback:", e.message);
  }

  return [
    {
      id: "sensor-bathroom",
      name: "Ванная",
      location: "Ванная",
      type: "leak",
      deviceId: "bathroom-leak-uno",
      icon: "drop",
      resettable: true,
      isBuiltIn: true,
      legacyKey: "leakSensor",
      createdAt: "fallback",
      isActive: true
    },
    {
      id: "sensor-washing-machine",
      name: "Стиральная машина",
      location: "Прачечная / ванная",
      type: "leak",
      deviceId: "washing-machine-leak-uno",
      icon: "washing-machine",
      resettable: true,
      isBuiltIn: true,
      legacyKey: "washingMachineSensor",
      createdAt: "fallback",
      isActive: true
    },
    {
      id: "sensor-dishwasher",
      name: "Посудомойка",
      location: "Кухня",
      type: "leak",
      deviceId: "dishwasher-leak-uno",
      icon: "dishwasher",
      resettable: true,
      isBuiltIn: true,
      legacyKey: "dishwasherSensor",
      createdAt: "fallback",
      isActive: true
    }
  ];
}

function defaultSensorRegistry() {
  return readStaticSensors().map(sensor => ({
    type: "leak",
    icon: "drop",
    resettable: true,
    ip: "",
    mac: "",
    firmwareVersion: "",
    isBuiltIn: true,
    isActive: true,
    ...sensor
  }));
}

// Лампы для сценариев. ВНИМАНИЕ: прихожая/зал/кухня/ванная физически на ОДНОМ
// RF-коде 11868689 (общий канал), гардероб — отдельный 11868692. relay?code= это
// тоггл, поэтому в движке сценариев коды дедуплицируются (см. applyScenarioActions).
const SCENARIO_LAMPS = [
  { tag: "prihozhaya", code: 11868689, label: "Прихожая" },
  { tag: "holl", code: 11868689, label: "Зал" },
  { tag: "kitchen", code: 11868689, label: "Кухня" },
  { tag: "bath", code: 11868689, label: "Ванная" },
  { tag: "garderob", code: 11868692, label: "Гардероб" },
];

// Сценарии — data-driven (хранятся в state.scenarios.items, редактируются из UI).
// Каждое действие поддерживает "skip" — не трогать это устройство.
function defaultScenarios() {
  return [
    { id: "morning", name: "Утро", icon: "🌅",
      description: "Свет на кухне и в прихожей, жалюзи приоткрыты, пол комфортный, вода открыта",
      actions: { lamps: { prihozhaya: "on", holl: "skip", kitchen: "on", bath: "skip", garderob: "skip" },
        led: "on", blinds: { kitchen: 30, holl: 40, room: "skip" },
        floor: { living: { on: true, temp: 25 }, bath: { on: true, temp: 26 } }, valves: "open", ir: [] } },
    { id: "evening", name: "Вечер", icon: "🌆",
      description: "Тёплый свет в зале и на кухне, жалюзи закрыты, пол комфортный",
      actions: { lamps: { prihozhaya: "on", holl: "on", kitchen: "on", bath: "skip", garderob: "skip" },
        led: "on", blinds: { kitchen: 100, holl: 100, room: 100 },
        floor: { living: { on: true, temp: 24 }, bath: { on: true, temp: 25 } }, valves: "skip", ir: [] } },
    { id: "night", name: "Ночь", icon: "🌙",
      description: "Свет выключен, жалюзи закрыты, пол в экономичном режиме, ТВ выключен",
      actions: { lamps: { prihozhaya: "off", holl: "off", kitchen: "off", bath: "off", garderob: "off" },
        led: "off", blinds: { kitchen: 100, holl: 100, room: 100 },
        floor: { living: { on: true, temp: 23 }, bath: { on: true, temp: 24 } }, valves: "skip", ir: [] } },
    { id: "away", name: "Ушёл из дома", icon: "🚪",
      description: "Всё выключено, жалюзи закрыты, пол понижен, вода перекрыта, ТВ выключен",
      actions: { lamps: { prihozhaya: "off", holl: "off", kitchen: "off", bath: "off", garderob: "off" },
        led: "off", blinds: { kitchen: 100, holl: 100, room: 100 },
        floor: { living: { on: false, temp: 20 }, bath: { on: false, temp: 20 } }, valves: "close", ir: [] } },
    { id: "vacation", name: "Отпуск", icon: "✈️",
      description: "Экономичный режим для долгого отсутствия, вода перекрыта, антимороз",
      actions: { lamps: { prihozhaya: "off", holl: "off", kitchen: "off", bath: "off", garderob: "off" },
        led: "off", blinds: { kitchen: 100, holl: 100, room: 100 },
        floor: { living: { on: false, temp: 18 }, bath: { on: false, temp: 18 } }, valves: "close", ir: [] } },
  ];
}

function defaultRules() {
  return [
    {
      id: "washing-machine-leak-critical",
      name: "Критическая протечка стиральной машины",
      description: "Создаёт critical-уведомление при появлении протечки у стиральной машины",
      enabled: true,
      priority: "critical"
    },
    {
      id: "washing-machine-leak-resolved",
      name: "Протечка устранена",
      description: "Уведомляет, когда тревога у стиральной машины снята",
      enabled: true,
      priority: "info"
    },
    {
      id: "device-offline-warning",
      name: "Устройство недоступно",
      description: "Создаёт предупреждение, если heartbeat устройства пропал",
      enabled: true,
      priority: "warning"
    }
  ];
}

function defaultTelegramSettings() {
  return {
    enabled: false,
    botToken: "",
    chatId: "",
    sendCritical: true,
    sendWarning: false,
    sendInfo: false,
    lastTestAt: null,
    lastError: null
  };
}

function defaultSystemSettings() {
  return {
    name: "NanoPi",
    location: "Дом",
    maintenanceDefaultMinutes: 15
  };
}


function defaultZigbeeState() {
  return {
    enabled: process.env.ZIGBEE_DISABLED === "1" ? false : true,
    mqttUrl: process.env.ZIGBEE_MQTT_URL || "mqtt://127.0.0.1:1883",
    baseTopic: process.env.ZIGBEE_BASE_TOPIC || "zigbee2mqtt",
    frontendUrl: process.env.ZIGBEE_FRONTEND_URL || "http://localhost:8081",
    bridgeState: "unknown",
    permitJoin: false,
    permitJoinUntil: null,
    lastSeenAt: null,
    lastError: null,
    lastBridgeEvent: null,
    bridgeInfo: null,
    devices: {},
    values: {},
    responses: []
  };
}

function defaultState() {
  return {
    leakSensor: "dry",
    lastLeak: null,

    washingMachineSensor: "dry",
    lastLeakWashing: null,
    washingMachineResetVersion: 0,
    washingMachineLastResetAt: null,
    washingMachineLastSeenAt: null,
    washingMachineLastPayload: null,

    dishwasherSensor: "dry",
    lastLeakDishwasher: null,

    kitchenSensor: "dry",
    lastLeakKitchen: null,

    blinds: { kitchen: 0, room: 0, holl: 0 },
    light: { brightness: 80, effect: "off" },
    floor: {
      living: { on: true, temp: 26 },
      bath: { on: false, temp: 24 }
    },
    relays: {},
    eventLog: [],
    notifications: [],
    devices: {},
    scenarios: {
      activeScenarioId: null,
      lastAppliedAt: null,
      items: defaultScenarios()
    },
    rules: defaultRules(),
    deviceLinks: [],
    waterValves: {},
    zigbeeNotify: {},
    irRemotes: [],
    aliceAuth: { accessToken: null, refreshToken: null },
    sensorRegistry: defaultSensorRegistry(),
    sensorStates: {},
    settings: {
      telegram: defaultTelegramSettings(),
      system: defaultSystemSettings()
    },
    zigbee: defaultZigbeeState()
  };
}

let state = defaultState();

function nowIso() {
  return new Date().toISOString();
}

function nextId(prefix) {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function loadState() {
  state = defaultState();
  if (fs.existsSync(STATE_PATH)) {
    try {
      const data = fs.readFileSync(STATE_PATH, "utf8");
      state = { ...state, ...JSON.parse(data) };
      state.blinds = { ...defaultState().blinds, ...(state.blinds || {}) };
      state.light = { ...defaultState().light, ...(state.light || {}) };
      state.floor = {
        ...defaultState().floor,
        ...(state.floor || {}),
        living: { ...defaultState().floor.living, ...(state.floor?.living || {}) },
        bath: { ...defaultState().floor.bath, ...(state.floor?.bath || {}) }
      };
      state.scenarios = { ...defaultState().scenarios, ...(state.scenarios || {}) };
      if (!Array.isArray(state.scenarios.items) || state.scenarios.items.length === 0) state.scenarios.items = defaultScenarios();
      state.devices = state.devices || {};
      state.eventLog = Array.isArray(state.eventLog) ? state.eventLog : [];
      state.notifications = Array.isArray(state.notifications) ? state.notifications : [];
      state.rules = mergeRules(state.rules);
      state.deviceLinks = Array.isArray(state.deviceLinks) ? state.deviceLinks : [];
      state.waterValves = (state.waterValves && typeof state.waterValves === "object" && !Array.isArray(state.waterValves)) ? state.waterValves : {};
      state.zigbeeNotify = (state.zigbeeNotify && typeof state.zigbeeNotify === "object" && !Array.isArray(state.zigbeeNotify)) ? state.zigbeeNotify : {};
      state.irRemotes = Array.isArray(state.irRemotes) ? state.irRemotes : [];
      state.aliceAuth = (state.aliceAuth && typeof state.aliceAuth === "object") ? state.aliceAuth : { accessToken: null, refreshToken: null };
      state.sensorRegistry = mergeSensorRegistry(state.sensorRegistry);
      state.sensorStates = state.sensorStates || {};
      state.settings = {
        telegram: { ...defaultTelegramSettings(), ...((state.settings || {}).telegram || {}) },
        system: { ...defaultSystemSettings(), ...((state.settings || {}).system || {}) }
      };
      state.zigbee = {
        ...defaultZigbeeState(),
        ...(state.zigbee || {}),
        devices: { ...(state.zigbee?.devices || {}) },
        values: { ...(state.zigbee?.values || {}) },
        responses: Array.isArray(state.zigbee?.responses) ? state.zigbee.responses.slice(0, 20) : []
      };
      ensureSensorRegistryState();
      console.log("Состояние загружено из файла.");
    } catch (e) {
      throw new Error("Не удалось прочитать state.json, перезапись отменена", { cause: e });
    }
  }
}

function saveState() {
  try {
    const tmp = STATE_PATH + ".tmp-" + process.pid;
    const owner = fs.existsSync(STATE_PATH) && fs.statSync(STATE_PATH);
    try {
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600, flag: "wx" });
      if (owner && process.getuid() === 0) fs.chownSync(tmp, owner.uid, owner.gid);
      fs.renameSync(tmp, STATE_PATH);
    } finally {
      try { fs.unlinkSync(tmp); } catch {}
    }
  } catch (e) {
    console.warn("Ошибка сохранения state.json:", e);
    return false;
  }
  return true;
}

function mergeRules(savedRules) {
  const defaults = defaultRules();
  const savedById = new Map((Array.isArray(savedRules) ? savedRules : []).map(rule => [rule.id, rule]));
  return defaults.map(rule => ({ ...rule, ...(savedById.get(rule.id) || {}) }));
}

function mergeSensorRegistry(savedRegistry) {
  const defaults = defaultSensorRegistry();
  const saved = Array.isArray(savedRegistry) ? savedRegistry : [];
  const savedById = new Map(saved.map(item => [item.id, item]));
  const defaultIds = new Set(defaults.map(item => item.id));
  const mergedDefaults = defaults.map(item => {
    const savedItem = savedById.get(item.id) || {};
    return {
      ...savedItem,
      ...item,
      ip: savedItem.ip ?? item.ip ?? "",
      mac: savedItem.mac ?? item.mac ?? "",
      firmwareVersion: savedItem.firmwareVersion ?? item.firmwareVersion ?? "",
      isBuiltIn: true
    };
  });
  const customItems = saved.filter(item => !defaultIds.has(item.id));
  return [...mergedDefaults, ...customItems];
}

function lastLeakKeyByLegacyKey(legacyKey) {
  return {
    leakSensor: "lastLeak",
    washingMachineSensor: "lastLeakWashing",
    dishwasherSensor: "lastLeakDishwasher",
    kitchenSensor: "lastLeakKitchen"
  }[legacyKey] || null;
}

function ensureSensorRegistryState() {
  if (!Array.isArray(state.sensorRegistry)) state.sensorRegistry = defaultSensorRegistry();
  if (!state.sensorStates || typeof state.sensorStates !== "object") state.sensorStates = {};

  state.sensorRegistry = state.sensorRegistry.map(sensor => ({
    type: "leak",
    icon: "drop",
    resettable: true,
    ip: "",
    mac: "",
    firmwareVersion: "",
    isActive: true,
    ...sensor
  }));

  state.sensorRegistry.forEach(sensor => {
    const legacyLastKey = lastLeakKeyByLegacyKey(sensor.legacyKey);
    const current = state.sensorStates[sensor.id] || {};
    const legacyStatus = sensor.legacyKey ? state[sensor.legacyKey] : undefined;
    const legacyLastTriggerAt = legacyLastKey ? state[legacyLastKey] : null;

    state.sensorStates[sensor.id] = {
      status: current.status || legacyStatus || "unknown",
      lastTriggerAt: current.lastTriggerAt ?? legacyLastTriggerAt ?? null,
      lastSeenAt: current.lastSeenAt || (sensor.legacyKey === "washingMachineSensor" ? state.washingMachineLastSeenAt || null : null),
      lastPayload: current.lastPayload || (sensor.legacyKey === "washingMachineSensor" ? state.washingMachineLastPayload || null : null),
      resetVersion: Number.isFinite(current.resetVersion) ? current.resetVersion : (sensor.legacyKey === "washingMachineSensor" ? state.washingMachineResetVersion || 0 : 0),
      lastResetAt: current.lastResetAt || (sensor.legacyKey === "washingMachineSensor" ? state.washingMachineLastResetAt || null : null),
      maintenanceUntil: current.maintenanceUntil || null,
      maintenanceReason: current.maintenanceReason || ""
    };

    mirrorLegacySensorState(sensor, state.sensorStates[sensor.id]);
  });
}

function findSensorByLegacyKey(legacyKey) {
  ensureSensorRegistryState();
  return (state.sensorRegistry || []).find(sensor => sensor.legacyKey === legacyKey && sensor.isActive !== false);
}

function findSensorByDeviceId(deviceId) {
  ensureSensorRegistryState();
  return (state.sensorRegistry || []).find(sensor => sensor.deviceId === deviceId && sensor.isActive !== false);
}

function mirrorLegacySensorState(sensor, sensorState) {
  if (!sensor?.legacyKey) return;
  const status = sensorState?.status || "unknown";
  const lastKey = lastLeakKeyByLegacyKey(sensor.legacyKey);
  state[sensor.legacyKey] = status;
  if (lastKey) state[lastKey] = status === "leak" ? (sensorState?.lastTriggerAt || nowIso()) : null;

  if (sensor.legacyKey === "washingMachineSensor") {
    state.washingMachineResetVersion = sensorState?.resetVersion || 0;
    state.washingMachineLastResetAt = sensorState?.lastResetAt || null;
    state.washingMachineLastSeenAt = sensorState?.lastSeenAt || null;
    state.washingMachineLastPayload = sensorState?.lastPayload || null;
  }
}

function isRuleEnabled(ruleId) {
  return !!state.rules.find(rule => rule.id === ruleId && rule.enabled);
}

function isSensorInMaintenance(sensorOrState) {
  const sensorState = sensorOrState?.id ? getSensorComputedState(sensorOrState) : sensorOrState;
  if (!sensorState?.maintenanceUntil) return false;
  const until = new Date(sensorState.maintenanceUntil).getTime();
  return Number.isFinite(until) && until > Date.now();
}

function sanitizeTelegramSettings(settings = state.settings?.telegram || {}) {
  const token = String(settings.botToken || "");
  // Маскируем всё, кроме последних 4 символов (первые символы = numeric bot id — не раскрываем).
  const maskedToken = token ? `••••${token.slice(-4)}` : "";
  return {
    enabled: !!settings.enabled,
    botTokenSet: !!token,
    botTokenMasked: maskedToken,
    chatId: String(settings.chatId || ""),
    sendCritical: settings.sendCritical !== false,
    sendWarning: !!settings.sendWarning,
    sendInfo: !!settings.sendInfo,
    lastTestAt: settings.lastTestAt || null,
    lastError: settings.lastError || null
  };
}

function shouldSendTelegramForPriority(priority) {
  const tg = { ...defaultTelegramSettings(), ...((state.settings || {}).telegram || {}) };
  if (!tg.enabled || !tg.botToken || !tg.chatId) return false;
  if (priority === "critical") return tg.sendCritical !== false;
  if (priority === "warning") return !!tg.sendWarning;
  return !!tg.sendInfo;
}

async function sendTelegramMessage(text, { force = false } = {}) {
  const tg = { ...defaultTelegramSettings(), ...((state.settings || {}).telegram || {}) };
  // force=true игнорирует глобальный тумблер enabled (для теста и явных подписок),
  // но всё равно требует токен и chatId.
  if (!tg.botToken || !tg.chatId || (!force && !tg.enabled)) return { skipped: true };

  const url = `${TELEGRAM_API_BASE}/bot${tg.botToken}/sendMessage`;
  const resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: tg.chatId, text, parse_mode: "HTML", disable_web_page_preview: true }),
    timeout: 5000
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(data?.description || `Telegram HTTP ${resp.status}`);
  return data;
}

const telegramMessages = require("./telegram-messages");

function formatNotificationForTelegram(note) {
  return telegramMessages.notification(note, state, valveStatus);
}

function notifyTelegramForNotification(note) {
  if (!shouldSendTelegramForPriority(note.priority)) return;
  sendTelegramMessage(formatNotificationForTelegram(note))
    .then(() => {
      if (state.settings?.telegram) {
        state.settings.telegram.lastError = null;
        saveState();
      }
    })
    .catch((e) => {
      console.warn("Ошибка Telegram уведомления:", e.message);
      if (state.settings?.telegram) {
        state.settings.telegram.lastError = e.message;
        saveState();
      }
    });
}

function readCpuTempC() {
  const candidates = ["/sys/class/thermal/thermal_zone0/temp", "/sys/class/hwmon/hwmon0/temp1_input"];
  for (const file of candidates) {
    try {
      if (!fs.existsSync(file)) continue;
      const raw = Number(String(fs.readFileSync(file, "utf8")).trim());
      if (Number.isFinite(raw)) return raw > 1000 ? Math.round(raw / 100) / 10 : raw;
    } catch (_) {}
  }
  return null;
}

function readDiskInfo() {
  try {
    const out = execSync(`df -k ${__dirname}`, { encoding: "utf8", timeout: 1000 }).trim().split(/\n/);
    const row = out[out.length - 1].split(/\s+/);
    const sizeKb = Number(row[1] || 0);
    const usedKb = Number(row[2] || 0);
    const availableKb = Number(row[3] || 0);
    return {
      filesystem: row[0] || "",
      sizeGb: Math.round((sizeKb / 1024 / 1024) * 10) / 10,
      usedGb: Math.round((usedKb / 1024 / 1024) * 10) / 10,
      availableGb: Math.round((availableKb / 1024 / 1024) * 10) / 10,
      usePercent: row[4] || "",
      mount: row[5] || ""
    };
  } catch (e) {
    return { error: e.message };
  }
}

function systemStatus() {
  reconcileDeviceStates();
  const memTotal = os.totalmem();
  const memFree = os.freemem();
  const memUsed = memTotal - memFree;
  return {
    name: state.settings?.system?.name || "NanoPi",
    location: state.settings?.system?.location || "Дом",
    hostname: os.hostname(),
    platform: os.platform(),
    arch: os.arch(),
    nodeVersion: process.version,
    backend: { online: true, port: PORT, uptimeSeconds: Math.floor(process.uptime()), startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString() },
    nanopi: {
      uptimeSeconds: Math.floor(os.uptime()),
      loadavg: os.loadavg(),
      cpuCount: os.cpus().length,
      cpuModel: os.cpus()[0]?.model || "unknown",
      cpuTempC: readCpuTempC(),
      memory: {
        totalMb: Math.round(memTotal / 1024 / 1024),
        usedMb: Math.round(memUsed / 1024 / 1024),
        freeMb: Math.round(memFree / 1024 / 1024),
        usedPercent: Math.round((memUsed / memTotal) * 100)
      },
      disk: readDiskInfo()
    },
    paths: { statePath: STATE_PATH, sensorsPath: SENSORS_PATH },
    summary: summarizeHomeState(),
    now: nowIso()
  };
}

function trimCollections() {
  state.eventLog = state.eventLog.slice(0, MAX_EVENT_LOG);
  state.notifications = state.notifications.slice(0, MAX_NOTIFICATIONS);
}

function logEvent({ type, title, text, priority = "info", source = "system", payload = null }) {
  state.eventLog.unshift({
    id: nextId("evt"),
    type,
    title,
    text,
    priority,
    source,
    payload,
    createdAt: nowIso()
  });
  trimCollections();
}

function createNotification({ title, text, priority = "info", source = "system", sticky = false, payload = null }) {
  const note = {
    id: nextId("note"),
    title,
    text,
    priority,
    source,
    sticky: sticky || priority === "critical",
    payload,
    acknowledgedAt: null,
    createdAt: nowIso()
  };
  state.notifications.unshift(note);
  trimCollections();
  notifyTelegramForNotification(note);
  return note;
}

function updateLeakTimes() {
  if (state.leakSensor === "leak" && !state.lastLeak) state.lastLeak = nowIso();
  if (state.leakSensor !== "leak") state.lastLeak = null;

  if (state.washingMachineSensor === "leak" && !state.lastLeakWashing) state.lastLeakWashing = nowIso();
  if (state.washingMachineSensor !== "leak") state.lastLeakWashing = null;

  if (state.dishwasherSensor === "leak" && !state.lastLeakDishwasher) state.lastLeakDishwasher = nowIso();
  if (state.dishwasherSensor !== "leak") state.lastLeakDishwasher = null;

  if (state.kitchenSensor === "leak" && !state.lastLeakKitchen) state.lastLeakKitchen = nowIso();
  if (state.kitchenSensor !== "leak") state.lastLeakKitchen = null;
}

// Inventory is authoritative only after the current MQTT session has received bridge/devices.
let inventory = null;
const liveValveReports = new Map();
const valveRequests = new Map();
let pendingRemoval = null;
function registeredDevices() {
  return Object.values(state.devices || {}).filter(d =>
    !d.id.startsWith("zigbee:") || inventory?.has(d.id.slice(7)));
}

function effectiveDeviceStatus(device) {
  if (device?.id?.startsWith("zigbee:")) {
    return zigbeeDeviceRuntimeStatus(state.zigbee.devices[device.id.slice(7)]);
  }
  if (!device?.lastSeenAt) return "unknown";
  const timeoutMs = Number(device?.timeoutMs || DEVICE_TIMEOUT_MS);
  return Date.now() - new Date(device.lastSeenAt).getTime() <= timeoutMs ? "online" : "offline";
}

function touchDevice(deviceId, patch = {}) {
  const current = state.devices[deviceId] || {
    id: deviceId,
    name: patch.name || deviceId,
    source: patch.source || "sensor",
    createdAt: nowIso(),
    status: "online"
  };

  const updated = {
    ...current,
    ...patch,
    id: deviceId,
    lastSeenAt: nowIso(),
    status: "online"
  };

  state.devices[deviceId] = updated;
  return updated;
}

function reconcileDeviceStates() {
  let changed = false;
  registeredDevices().forEach(device => {
    const nextStatus = effectiveDeviceStatus(device);
    if (device.id.startsWith("zigbee:") && !device.observed && nextStatus !== "unknown") {
      device.observed = true;
      device.status = nextStatus;
      return;
    }
    if (device.status !== nextStatus) {
      // Learning the initial status or reconnecting is not a transition.
      if (device.id.startsWith("zigbee:") && (nextStatus === "unknown" || device.status === "unknown")) {
        device.status = nextStatus;
        device.observed = nextStatus !== "unknown";
        changed = true;
        return;
      }
      device.status = nextStatus;
      changed = true;
      logEvent({
        type: "device",
        title: nextStatus === "offline" ? "Устройство недоступно" : "Устройство снова в сети",
        text: `${device.name || device.id}: ${nextStatus === "offline" ? "heartbeat пропал" : "связь восстановлена"}`,
        priority: nextStatus === "offline" ? "warning" : "info",
        source: device.id,
        payload: { deviceId: device.id, status: nextStatus }
      });

      if (isRuleEnabled("device-offline-warning")) {
        createNotification({
          title: nextStatus === "offline" ? "Устройство недоступно" : "Устройство снова в сети",
          text: `${device.name || device.id}: ${nextStatus === "offline" ? "heartbeat не поступает" : "heartbeat восстановлен"}`,
          priority: nextStatus === "offline" ? "warning" : "info",
          source: device.id,
          sticky: nextStatus === "offline",
          payload: { deviceId: device.id, status: nextStatus }
        });
      }
    }
  });

  if (changed) saveState();
}

function compactWashingPayload(body) {
  return {
    device: typeof body.device === "string" ? body.device : undefined,
    seq: typeof body.seq === "number" ? body.seq : undefined,
    reason: typeof body.reason === "string" ? body.reason : undefined,
    alarm: typeof body.alarm === "boolean" ? body.alarm : undefined,
    rain: typeof body.rain === "boolean" ? body.rain : undefined,
    ao: typeof body.ao === "number" ? body.ao : undefined,
    reset_closed: typeof body.reset_closed === "boolean" ? body.reset_closed : undefined
  };
}

function resolveWashingStatus(body) {
  if (typeof body?.status === "string" && VALID_LEAK_STATUSES.has(body.status)) {
    return body.status;
  }
  if (typeof body?.alarm === "boolean") {
    return body.alarm ? "leak" : "dry";
  }
  if (typeof body?.rain === "boolean") {
    return body.rain ? "leak" : "dry";
  }
  return null;
}

function getSensorComputedState(sensor) {
  const saved = state.sensorStates?.[sensor.id] || {};
  const legacyLastKey = lastLeakKeyByLegacyKey(sensor.legacyKey);
  const legacyStatus = sensor.legacyKey ? state[sensor.legacyKey] : undefined;
  const legacyLastTriggerAt = legacyLastKey ? state[legacyLastKey] : null;

  const lastTriggerAt = saved.lastTriggerAt ?? legacyLastTriggerAt ?? null;
  const lastSeenAt = saved.lastSeenAt || (sensor.legacyKey === "washingMachineSensor" ? state.washingMachineLastSeenAt || null : null);
  const age = Date.now() - Date.parse(lastSeenAt);
  const recent = age >= 0 && age <= DEVICE_TIMEOUT_MS;
  const reported = saved.status || legacyStatus;
  // Never clear a leak just because the sensor stopped reporting.
  const status = reported === "leak" ? "leak" : recent && reported === "dry" ? "dry" : "unknown";

  return {
    sensorId: sensor.id,
    status,
    lastTriggerAt,
    lastSeenAt,
    lastPayload: saved.lastPayload || (sensor.legacyKey === "washingMachineSensor" ? state.washingMachineLastPayload || null : null),
    resetVersion: Number.isFinite(saved.resetVersion) ? saved.resetVersion : (sensor.legacyKey === "washingMachineSensor" ? state.washingMachineResetVersion || 0 : 0),
    lastResetAt: saved.lastResetAt || (sensor.legacyKey === "washingMachineSensor" ? state.washingMachineLastResetAt || null : null),
    maintenanceUntil: saved.maintenanceUntil || null,
    maintenanceReason: saved.maintenanceReason || "",
    maintenanceActive: isSensorInMaintenance(saved),
    deviceStatus: sensor.deviceId && state.devices[sensor.deviceId] ? effectiveDeviceStatus(state.devices[sensor.deviceId]) : "unknown"
  };
}

function applySensorState(sensor, status, payload = {}) {
  const previous = getSensorComputedState(sensor);
  const current = state.sensorStates[sensor.id] || {};
  const nextState = {
    status,
    lastTriggerAt: status === "leak" ? (current.lastTriggerAt || nowIso()) : null,
    lastSeenAt: nowIso(),
    lastPayload: payload,
    resetVersion: current.resetVersion || 0,
    lastResetAt: current.lastResetAt || null,
    maintenanceUntil: current.maintenanceUntil || null,
    maintenanceReason: current.maintenanceReason || ""
  };

  state.sensorStates[sensor.id] = nextState;
  mirrorLegacySensorState(sensor, nextState);
  updateLeakTimes();

  if (sensor.deviceId) {
    touchDevice(sensor.deviceId, {
      name: sensor.name,
      source: "arduino",
      meta: payload
    });
  }

  const maintenanceActive = isSensorInMaintenance(nextState);

  logEvent({
    type: "sensor",
    title: `Датчик: ${sensor.name}`,
    text: maintenanceActive && status === "leak" ? `Статус: ${status} (режим обслуживания)` : `Статус: ${status}`,
    priority: status === "leak" ? (maintenanceActive ? "info" : "warning") : "info",
    source: sensor.deviceId || sensor.id,
    payload: { sensorId: sensor.id, status, maintenanceActive, payload }
  });

  if (previous.status !== "leak" && status === "leak") {
    if (maintenanceActive) {
      createNotification({
        title: `Протечка в обслуживании: ${sensor.name}`,
        text: `${sensor.location || sensor.name}: вода обнаружена, но датчик временно в режиме обслуживания`,
        priority: "info",
        source: sensor.deviceId || sensor.id,
        sticky: false,
        payload: { sensorId: sensor.id, reading: status, maintenanceActive: true }
      });
    } else {
      createNotification({
        title: `Протечка: ${sensor.name}`,
        text: `${sensor.location || sensor.name}: обнаружена вода`,
        priority: sensor.resettable ? "critical" : "warning",
        source: sensor.deviceId || sensor.id,
        sticky: true,
        payload: { sensorId: sensor.id, reading: status }
      });
    }
  }

  if (previous.status === "leak" && status === "dry") {
    createNotification({
      title: `Тревога снята: ${sensor.name}`,
      text: `${sensor.location || sensor.name}: состояние вернулось в норму`,
      priority: "info",
      source: sensor.deviceId || sensor.id,
      payload: { sensorId: sensor.id, reading: status }
    });
  }

  saveState();
  return getSensorComputedState(sensor);
}

function resetRegisteredSensor(sensor) {
  const current = state.sensorStates[sensor.id] || {};
  const nextState = {
    ...current,
    status: current.status === "leak" ? "leak" : "unknown",
    lastTriggerAt: current.lastTriggerAt || null,
    lastResetAt: nowIso(),
    lastSeenAt: current.lastSeenAt || null,
    resetVersion: (current.resetVersion || 0) + 1,
    maintenanceUntil: current.maintenanceUntil || null,
    maintenanceReason: current.maintenanceReason || ""
  };

  state.sensorStates[sensor.id] = nextState;
  mirrorLegacySensorState(sensor, nextState);
  updateLeakTimes();

  logEvent({
    type: "sensor",
    title: `Сброс тревоги: ${sensor.name}`,
    text: "Сервер запросил удалённый сброс тревоги",
    priority: "info",
    source: "ui",
    payload: { sensorId: sensor.id }
  });
  saveState();
  return getSensorComputedState(sensor);
}

function summarizeHomeState() {
  ensureSensorRegistryState();
  const devices = registeredDevices();
  const onlineDevices = devices.filter(d => effectiveDeviceStatus(d) === "online").length;
  const offlineDevices = devices.filter(d => effectiveDeviceStatus(d) === "offline").length;
  const sensorItems = (state.sensorRegistry || []).filter(sensor => sensor.isActive !== false);
  const activeLeakItems = sensorItems
    .map(sensor => ({ sensor, state: getSensorComputedState(sensor) }))
    .filter(item => item.state.status === "leak");
  const unreadCritical = state.notifications.filter(note => !note.acknowledgedAt && note.priority === "critical").length;
  const unreadWarning = state.notifications.filter(note => !note.acknowledgedAt && note.priority === "warning").length;
  const sensorsUnknown = sensorItems.filter(sensor => getSensorComputedState(sensor).status === "unknown").length;
  const safety = safetyStatus();
  const overallStatus = activeLeakItems.length > 0 || unreadCritical > 0 || safety.alarms.length > 0
    ? "critical"
    : (offlineDevices > 0 || unreadWarning > 0 || sensorsUnknown || !safety.connected ? "warning" : "normal");

  return {
    overallStatus,
    activeScenarioId: state.scenarios?.activeScenarioId || null,
    onlineDevices,
    offlineDevices,
    totalDevices: devices.length,
    sensorsTotal: sensorItems.length,
    sensorsOk: sensorItems.filter(sensor => getSensorComputedState(sensor).status === "dry").length,
    sensorsUnknown,
    safety,
    activeScenarioName: state.scenarios?.items?.find(i => i.id === state.scenarios.activeScenarioId)?.name || null,
    lastRun: state.scenarios?.lastRun || null,
    activeLeaks: activeLeakItems.length,
    activeLeakSensors: activeLeakItems.map(item => ({
      id: item.sensor.id,
      name: item.sensor.name,
      location: item.sensor.location,
      deviceId: item.sensor.deviceId,
      lastTriggerAt: item.state.lastTriggerAt
    })),
    unreadNotifications: state.notifications.filter(note => !note.acknowledgedAt).length,
    unreadCritical,
    unreadWarning,
    eventsCount: state.eventLog.length,
    lastEvent: state.eventLog[0] || null
  };
}

function washingMachineResponse() {
  ensureSensorRegistryState();
  const sensor = findSensorByLegacyKey("washingMachineSensor");
  const computed = sensor ? getSensorComputedState(sensor) : {};
  updateLeakTimes();
  return {
    washingMachineSensor: computed.status || state.washingMachineSensor,
    lastLeakWashing: computed.lastTriggerAt || state.lastLeakWashing,
    washingMachineResetVersion: computed.resetVersion || 0,
    washingMachineLastResetAt: computed.lastResetAt || null,
    washingMachineLastSeenAt: computed.lastSeenAt || null,
    washingMachineLastPayload: computed.lastPayload || null
  };
}

function runRules({ previous }) {
  if (!previous) return;

  if (previous.washingMachineSensor !== "leak" && state.washingMachineSensor === "leak") {
    logEvent({
      type: "rule",
      title: "Сработало правило: протечка стиральной машины",
      text: "Датчик протечки стиральной машины перешёл в аварийный режим",
      priority: "critical",
      source: "rule:washing-machine-leak-critical"
    });

    if (isRuleEnabled("washing-machine-leak-critical")) {
      createNotification({
        title: "Критическая протечка",
        text: "Стиральная машина: обнаружена вода под датчиком",
        priority: "critical",
        source: "rule:washing-machine-leak-critical",
        sticky: true,
        payload: { sensor: "washing-machine" }
      });
    }
  }

  if (previous.washingMachineSensor === "leak" && state.washingMachineSensor === "dry") {
    logEvent({
      type: "rule",
      title: "Сработало правило: тревога снята",
      text: "Протечка у стиральной машины снята",
      priority: "info",
      source: "rule:washing-machine-leak-resolved"
    });

    if (isRuleEnabled("washing-machine-leak-resolved")) {
      createNotification({
        title: "Тревога снята",
        text: "Стиральная машина: аварийное состояние сброшено",
        priority: "info",
        source: "rule:washing-machine-leak-resolved"
      });
    }
  }
}

function ensureScenarioState() {
  if (!state.scenarios || typeof state.scenarios !== "object") {
    state.scenarios = { activeScenarioId: null, lastAppliedAt: null, items: defaultScenarios() };
  }
  if (!Array.isArray(state.scenarios.items) || state.scenarios.items.length === 0) {
    state.scenarios.items = defaultScenarios();
  }
  return state.scenarios;
}

// Приводит набор устройств к состоянию из сценария. "skip"/отсутствие = не трогать.
async function applyScenarioActions(actions) {
  const steps = [];
  const step = (name,status,detail) => steps.push({ name, status, detail });
  actions = (actions && typeof actions === "object") ? actions : {};

  // Лампы: дедуп по RF-коду (общий канал), тоггл только если состояние отличается.
  const lampWants = (actions.lamps && typeof actions.lamps === "object") ? actions.lamps : {};
  const byCode = new Map();
  for (const l of SCENARIO_LAMPS) {
    const w = lampWants[l.tag];
    if (w !== "on" && w !== "off") continue;
    const cur = byCode.get(l.code) || { want: false, set: false };
    cur.want = cur.set ? (cur.want || w === "on") : (w === "on"); // конфликт в общем канале → "on" побеждает
    cur.set = true;
    byCode.set(l.code, cur);
  }
  for (const [code, info] of byCode) {
    const anyTag = (SCENARIO_LAMPS.find(l => l.code === code) || {}).tag;
    const current = !!(state.relays && state.relays[anyTag]);
    const name = SCENARIO_LAMPS.filter(l => l.code === code).map(l => l.label).join(", ");
    if (current === info.want) {
      step(name, "saved", "Без команды · совпадает с сохранённым значением");
      continue;
    }
    const result = await sendToArduino(`relay?code=${code}`);
    await new Promise(r => setTimeout(r, 400));
    if (result === null) {
      step(name, "failed", "Нет ответа Arduino");
      continue;
    }
    step(name, "sent", "Arduino принял команду · RF без обратной связи");
    state.relays ||= {};
    for (const l of SCENARIO_LAMPS) if (l.code === code) state.relays[l.tag] = info.want;
  }
  if (actions.led === "on" || actions.led === "off") {
    if (await sendToArduino(actions.led) === null) step("Подсветка", "failed", "Нет ответа Arduino");
    else {
      state.light ||= {};
      state.light.effect = actions.led;
      step("Подсветка", "sent", "Команда принята Arduino");
    }
  }

  // Жалюзи (state-driven, как в UI).
  const bl = (actions.blinds && typeof actions.blinds === "object") ? actions.blinds : {};
  state.blinds = state.blinds || {};
  for (const zone of ["kitchen", "holl", "room"]) {
    if (typeof bl[zone] === "number") {
      state.blinds[zone] = Math.max(0, Math.min(100, Math.round(bl[zone])));
      const room = { kitchen:"Кухня", holl:"Зал", room:"Комната" }[zone];
      step("Жалюзи · " + room, "saved", "Задано " + state.blinds[zone] + "% · без подтверждения");
    }
  }

  // Тёплый пол.
  const fl = (actions.floor && typeof actions.floor === "object") ? actions.floor : {};
  state.floor = state.floor || {};
  for (const key of ["living", "bath"]) {
    const v = fl[key];
    if (v && typeof v === "object" && typeof v.on === "boolean") {
      const temp = Math.max(15, Math.min(35, Math.round(Number(v.temp) || 20)));
      state.floor[key] = { on: v.on, temp };
      step("Пол · " + (key === "bath" ? "Ванная" : "Прихожая"), "saved",
        "Задано " + (v.on ? temp + " °C" : "выключение") + " · без подтверждения");
    }
  }

  // Краны водоснабжения (все настроенные).
  if (actions.valves === "open" || actions.valves === "close") {
    const valves = Object.entries(state.waterValves || {}).filter(([,v])=>v?.friendlyName);
    if (!valves.length) step("Вода", "failed", "Нет привязанных кранов");
    await Promise.all(valves.map(async ([id,cfg]) => {
      const room = id.startsWith("bath") ? "Ванная" : "Гардеробная";
      const label = room + " · " + (cfg.label || "Вода");
      const open = actions.valves === "open";
      const v = resolveTargetStateValues(cfg.friendlyName);
      try {
        await setValve(cfg.friendlyName, open ? v.on : v.off);
        step(label, "confirmed", open ? "Кран сообщил об открытии" : "Кран сообщил о закрытии");
      } catch (e) {
        step(label, "failed", (open ? "Открытие" : "Закрытие") + " не подтверждено. " + e.message);
      }
    }));
  }
  for (const ref of (Array.isArray(actions.ir) ? actions.ir : [])) {
    const remote = (state.irRemotes || []).find(r => r?.id === ref?.remoteId);
    const btn = remote?.buttons?.find(b => b?.id === ref?.buttonId);
    const title = "ИК · " + (remote?.name || "Пульт");
    try {
      if (!remote?.blaster || !btn || zigbeeDeviceRuntimeStatus(state.zigbee.devices[remote.blaster]) !== "online") throw new Error();
      await zigbeePublish(`${remote.blaster}/set`, {ir_code_to_send:btn.code});
      step(title,"sent","Отправлено · без подтверждения");
    } catch { step(title,"failed","Команда ИК не отправлена"); }
  }
  return steps;
}

// Валидация/нормализация actions из редактора.
function sanitizeScenarioActions(input) {
  const a = (input && typeof input === "object") ? input : {};
  const lampVal = (v) => (v === "on" || v === "off") ? v : "skip";
  const lamps = {};
  for (const l of SCENARIO_LAMPS) lamps[l.tag] = lampVal((a.lamps || {})[l.tag]);
  const blinds = {};
  for (const zone of ["kitchen", "holl", "room"]) {
    const v = (a.blinds || {})[zone];
    blinds[zone] = (typeof v === "number") ? Math.max(0, Math.min(100, Math.round(v))) : "skip";
  }
  const floor = {};
  for (const key of ["living", "bath"]) {
    const v = (a.floor || {})[key];
    if (v && typeof v === "object" && typeof v.on === "boolean") {
      floor[key] = { on: v.on, temp: Math.max(15, Math.min(35, Math.round(Number(v.temp) || 20))) };
    } else floor[key] = "skip";
  }
  const ir = Array.isArray(a.ir)
    ? a.ir.filter(x => x && typeof x.remoteId === "string" && typeof x.buttonId === "string")
        .map(x => ({ remoteId: x.remoteId, buttonId: x.buttonId }))
    : [];
  return {
    lamps,
    led: (a.led === "on" || a.led === "off") ? a.led : "skip",
    blinds,
    floor,
    valves: (a.valves === "open" || a.valves === "close") ? a.valves : "skip",
    ir,
  };
}

let scenarioRunning = false;
async function applyScenario(scenarioId, source = "ui") {
  ensureScenarioState();
  const scenario = state.scenarios.items.find(item => item.id === scenarioId);
  if (!scenario) return null;
  if (scenarioRunning) throw new Error("Сценарий уже выполняется");
  scenarioRunning = true;
  try {
    const steps = await applyScenarioActions(scenario.actions);
    const errors = steps.filter(x => x.status === "failed");
    const result = !steps.length ? "Нет действий" : errors.length === steps.length ? "Не выполнено"
      : errors.length ? "Выполнено частично" : steps.every(x => x.status === "confirmed") ?
        "Подтверждено" : "Без полного подтверждения";
    const run = { id: scenario.id, name: scenario.name, at: nowIso(), result, steps, ok: !!steps.length && !errors.length };
    state.scenarios.lastRun = run;
    state.scenarios.activeScenarioId = run.ok ? scenario.id : null;
    state.scenarios.lastAppliedAt = run.at;
    const title = scenario.name + " · " + result;
    const text = (errors.length ? errors : steps).map(x => x.name + " — " + x.detail).join("\n") || "Действия не выбраны";
    const note = { title, text, priority: run.ok ? "info" : "warning", source, payload: {scenarioId} };
    logEvent({type:"scenario", ...note});
    createNotification(note);
    saveState();
    return run;
  } finally { scenarioRunning = false; }
}

// ===== Zigbee / Zigbee2MQTT integration =====
const ZIGBEE_DEVICE_TIMEOUT_MS = Number(process.env.ZIGBEE_DEVICE_TIMEOUT_MS || 2 * 60 * 60 * 1000);
// Сколько держим «движение/присутствие» = true без свежих сообщений датчика.
// Tuya-PIR иногда теряет «clear»-пакет и occupancy залипает в true. После этого окна
// считаем движение завершённым (keep_time таких датчиков обычно 10–120с).
const MOTION_HOLD_MS = Number(process.env.MOTION_HOLD_MS || 120 * 1000);

// Готовит значения датчика для отдачи в UI. Не мутирует хранилище (работает на копии).
// 1) Гасит МОМЕНТАЛЬНОЕ движение/присутствие, залипшее из-за потерянного clear-пакета.
// 2) ЛАТЧИНГОВЫЕ тревоги (дым/протечка/газ/tamper/контакт) по таймеру НЕ трогает —
//    при offline лишь помечает данные устаревшими (_stale), чтобы UI не выдавал
//    5-дневный пакет за «живую» тревогу.
// 3) Убирает накопленные «мусорные» ключи, которых нет в exposes устройства
//    (например, залипший contact у кнопки — устройство такой ключ никогда не шлёт).
function effectiveZigbeeValues(values, effectiveStatus, exposesProps) {
  if (!values || typeof values !== "object") return values || {};
  const out = { ...values };

  if (out.occupancy === true || out.presence === true) {
    const ref = out._motionAt || out._updatedAt;
    const t = ref ? new Date(ref).getTime() : 0;
    if (!t || (Date.now() - t) > MOTION_HOLD_MS) {
      out._motionStale = true;
      if (out.occupancy === true) out.occupancy = false;
      if (out.presence === true) out.presence = false;
    }
  }

  if (effectiveStatus !== "online") out._stale = true;

  if (exposesProps && exposesProps.size) {
    for (const k of Object.keys(out)) {
      if (k.startsWith("_")) continue;
      if (!exposesProps.has(k)) delete out[k];
    }
  }
  return out;
}
let zigbeeClient = null;
let zigbeeSaveTimer = null;

function ensureZigbeeState() {
  // ВАЖНО: нормализуем состояние НА МЕСТЕ и возвращаем ВСЕГДА один и тот же объект.
  // Раньше функция пересоздавала state.zigbee при каждом вызове, из-за чего ссылка z,
  // взятая в начале обработчика MQTT, устаревала после вложенного вызова (upsert),
  // и запись z.values[...]/z.lastSeenAt уходила в "осиротевший" объект — состояния
  // устройств (например action кнопки) терялись.
  if (!state.zigbee || typeof state.zigbee !== "object") {
    state.zigbee = defaultZigbeeState();
  }
  const z = state.zigbee;
  const defaults = defaultZigbeeState();
  for (const key of Object.keys(defaults)) {
    if (z[key] === undefined) z[key] = defaults[key];
  }
  if (!z.devices || typeof z.devices !== "object") z.devices = {};
  if (!z.values || typeof z.values !== "object") z.values = {};
  if (!Array.isArray(z.responses)) z.responses = [];
  return z;
}

function saveStateSoon() {
  if (zigbeeSaveTimer) return;
  zigbeeSaveTimer = setTimeout(() => {
    zigbeeSaveTimer = null;
    saveState();
  }, 350);
}

function parseMqttPayload(payload) {
  const raw = Buffer.isBuffer(payload) ? payload.toString("utf8") : String(payload || "");
  if (!raw) return "";
  try { return JSON.parse(raw); } catch (_) { return raw; }
}

function normalizeZigbeeFriendlyName(name) {
  return String(name || "").trim();
}

function getZigbeeBaseTopic() {
  return String(ensureZigbeeState().baseTopic || process.env.ZIGBEE_BASE_TOPIC || "zigbee2mqtt").replace(/^\/+|\/+$/g, "");
}

function zigbeeDeviceKey(device) {
  return normalizeZigbeeFriendlyName(device?.friendly_name || device?.friendlyName || device?.ieee_address || device?.ieeeAddress || device?.id);
}

function compactZigbeeDefinition(device) {
  const definition = device?.definition || {};
  return {
    model: definition.model || device?.model_id || device?.model || "",
    vendor: definition.vendor || device?.manufacturer || "",
    description: definition.description || "",
    exposes: Array.isArray(definition.exposes) ? definition.exposes : (Array.isArray(device?.exposes) ? device.exposes : [])
  };
}


const ZIGBEE_ACCESS_STATE = 1;
const ZIGBEE_ACCESS_SET = 2;
const ZIGBEE_ACCESS_GET = 4;

function zigbeeAccessFlags(access) {
  const value = Number(access || 0);
  return {
    published: (value & ZIGBEE_ACCESS_STATE) === ZIGBEE_ACCESS_STATE,
    writable: (value & ZIGBEE_ACCESS_SET) === ZIGBEE_ACCESS_SET,
    gettable: (value & ZIGBEE_ACCESS_GET) === ZIGBEE_ACCESS_GET,
    raw: value
  };
}

function zigbeeControlLabel(property, fallback) {
  const key = String(property || fallback || '').toLowerCase();
  const labels = {
    state: 'Питание',
    brightness: 'Яркость',
    color_temp: 'Температура цвета',
    color_temp_startup: 'Температура цвета при старте',
    position: 'Позиция',
    cover_position: 'Позиция шторы',
    motor_state: 'Состояние мотора',
    lock_state: 'Состояние замка',
    child_lock: 'Защита от детей',
    power_on_behavior: 'Поведение после питания',
    occupancy: 'Движение',
    contact: 'Контакт',
    water_leak: 'Протечка',
    smoke: 'Дым',
    gas: 'Газ',
    temperature: 'Температура',
    humidity: 'Влажность',
    battery: 'Батарея',
    linkquality: 'Качество связи',
    voltage: 'Напряжение',
    current: 'Ток',
    power: 'Мощность',
    energy: 'Энергия',
    action: 'Действие',
    mode: 'Режим',
    system_mode: 'Режим системы',
    preset: 'Пресет',
    local_temperature: 'Температура в комнате',
    occupied_heating_setpoint: 'Целевая температура',
    running_state: 'Работа',
    fan_mode: 'Режим вентилятора',
    valve_position: 'Положение клапана'
  };
  return labels[key] || fallback || property || 'Параметр';
}

function zigbeeControlKind(expose) {
  const type = String(expose?.type || '').toLowerCase();
  const property = String(expose?.property || expose?.name || '').toLowerCase();
  if (property === 'state') return 'switch';
  if (type === 'binary') return 'binary';
  if (type === 'numeric') return 'numeric';
  if (type === 'enum') return 'enum';
  if (type === 'text') return 'text';
  if (type === 'list') return 'list';
  if (type === 'composite') return 'composite';
  return type || 'unknown';
}

function buildZigbeeControlsFromExposes(exposes, parentPath = []) {
  if (!Array.isArray(exposes)) return [];
  const out = [];

  for (const expose of exposes) {
    if (!expose || typeof expose !== 'object') continue;
    const name = expose.name || expose.property || expose.type || 'feature';
    const pathItems = [...parentPath, String(name)];
    const nested = [];
    if (Array.isArray(expose.features)) nested.push(...expose.features);
    if (Array.isArray(expose.exposes)) nested.push(...expose.exposes);
    if (nested.length) out.push(...buildZigbeeControlsFromExposes(nested, pathItems));

    const property = expose.property || expose.name;
    const flags = zigbeeAccessFlags(expose.access);
    const readable = flags.published || flags.gettable || flags.writable;
    if (!property || !readable) continue;

    out.push({
      key: pathItems.join('.'),
      property,
      name: expose.name || property,
      label: zigbeeControlLabel(property, expose.label || expose.name || property),
      type: expose.type || 'unknown',
      kind: zigbeeControlKind(expose),
      access: flags.raw,
      readable: flags.published || flags.gettable,
      writable: flags.writable,
      gettable: flags.gettable,
      description: expose.description || '',
      unit: expose.unit || '',
      valueOn: expose.value_on,
      valueOff: expose.value_off,
      valueToggle: expose.value_toggle,
      values: Array.isArray(expose.values) ? expose.values : [],
      min: typeof expose.value_min === 'number' ? expose.value_min : null,
      max: typeof expose.value_max === 'number' ? expose.value_max : null,
      step: typeof expose.value_step === 'number' ? expose.value_step : null,
      endpoint: expose.endpoint || null,
      path: pathItems
    });
  }

  const seen = new Set();
  return out.filter((control) => {
    const id = `${control.property}:${control.kind}:${control.key}`;
    const propertyId = `${control.property}:${control.kind}`;
    if (seen.has(id) || seen.has(propertyId)) return false;
    seen.add(id);
    seen.add(propertyId);
    return true;
  });
}

const ZIGBEE_FALLBACK_WRITABLE_KEYS = new Set([
  'state',
  'brightness',
  'color_temp',
  'color_temp_startup',
  'position',
  'cover_position',
  'child_lock',
  'power_on_behavior',
  'system_mode',
  'preset',
  'occupied_heating_setpoint',
  'fan_mode',
  'mode'
]);

const ZIGBEE_FALLBACK_READONLY_KEYS = new Set([
  'linkquality',
  'temperature',
  'humidity',
  'battery',
  'voltage',
  'current',
  'power',
  'energy',
  'occupancy',
  'contact',
  'water_leak',
  'smoke',
  'gas',
  'action',
  'local_temperature',
  'running_state'
]);

function fallbackZigbeeControlFromStateKey(property, value) {
  if (!property || String(property).startsWith('_')) return null;
  const key = String(property).toLowerCase();
  const isWritable = ZIGBEE_FALLBACK_WRITABLE_KEYS.has(key) || key === 'state';
  const isReadOnly = ZIGBEE_FALLBACK_READONLY_KEYS.has(key) || !isWritable;

  if (key === 'state') {
    return {
      key: 'fallback.state',
      property,
      name: property,
      label: zigbeeControlLabel(property, property),
      type: 'binary',
      kind: 'switch',
      access: 3,
      readable: true,
      writable: true,
      gettable: false,
      description: 'Fallback-кнопки построены по текущему state, потому что Zigbee2MQTT не отдал exposes для этого метода.',
      unit: '',
      valueOn: 'ON',
      valueOff: 'OFF',
      valueToggle: 'TOGGLE',
      values: ['ON', 'OFF', 'TOGGLE'],
      min: null,
      max: null,
      step: null,
      endpoint: null,
      path: ['fallback', property]
    };
  }

  if (key === 'power_on_behavior') {
    return {
      key: 'fallback.power_on_behavior',
      property,
      name: property,
      label: zigbeeControlLabel(property, property),
      type: 'enum',
      kind: 'enum',
      access: 3,
      readable: true,
      writable: true,
      gettable: false,
      description: 'Поведение устройства после появления питания.',
      unit: '',
      values: ['off', 'on', 'toggle', 'previous'],
      min: null,
      max: null,
      step: null,
      endpoint: null,
      path: ['fallback', property]
    };
  }

  const numericRanges = {
    brightness: { min: 0, max: 255, step: 1, unit: '' },
    color_temp: { min: 150, max: 500, step: 1, unit: '' },
    color_temp_startup: { min: 150, max: 500, step: 1, unit: '' },
    position: { min: 0, max: 100, step: 1, unit: '%' },
    cover_position: { min: 0, max: 100, step: 1, unit: '%' },
    occupied_heating_setpoint: { min: 5, max: 35, step: 0.5, unit: '°C' }
  };

  if (numericRanges[key] || typeof value === 'number') {
    const range = numericRanges[key] || { min: 0, max: 100, step: 1, unit: '' };
    return {
      key: `fallback.${property}`,
      property,
      name: property,
      label: zigbeeControlLabel(property, property),
      type: 'numeric',
      kind: 'numeric',
      access: isWritable ? 3 : 1,
      readable: true,
      writable: isWritable,
      gettable: false,
      description: '',
      unit: range.unit || '',
      values: [],
      min: range.min,
      max: range.max,
      step: range.step,
      endpoint: null,
      path: ['fallback', property]
    };
  }

  if (typeof value === 'boolean') {
    return {
      key: `fallback.${property}`,
      property,
      name: property,
      label: zigbeeControlLabel(property, property),
      type: 'binary',
      kind: 'binary',
      access: isWritable ? 3 : 1,
      readable: true,
      writable: isWritable,
      gettable: false,
      description: '',
      unit: '',
      valueOn: true,
      valueOff: false,
      values: [true, false],
      min: null,
      max: null,
      step: null,
      endpoint: null,
      path: ['fallback', property]
    };
  }

  const enumValues = {
    child_lock: ['LOCK', 'UNLOCK'],
    system_mode: ['off', 'heat', 'cool', 'auto'],
    preset: ['manual', 'schedule', 'eco', 'comfort', 'boost'],
    fan_mode: ['off', 'low', 'medium', 'high', 'auto'],
    mode: ['auto', 'manual', 'off']
  };

  if (enumValues[key] || (isWritable && typeof value === 'string')) {
    const values = enumValues[key] || Array.from(new Set([String(value), 'ON', 'OFF']));
    return {
      key: `fallback.${property}`,
      property,
      name: property,
      label: zigbeeControlLabel(property, property),
      type: 'enum',
      kind: 'enum',
      access: 3,
      readable: true,
      writable: true,
      gettable: false,
      description: '',
      unit: '',
      values,
      min: null,
      max: null,
      step: null,
      endpoint: null,
      path: ['fallback', property]
    };
  }

  if (isReadOnly) {
    return {
      key: `fallback.${property}`,
      property,
      name: property,
      label: zigbeeControlLabel(property, property),
      type: typeof value === 'string' ? 'text' : 'unknown',
      kind: 'text',
      access: 1,
      readable: true,
      writable: false,
      gettable: false,
      description: '',
      unit: '',
      values: [],
      min: null,
      max: null,
      step: null,
      endpoint: null,
      path: ['fallback', property]
    };
  }

  return null;
}

function buildZigbeeControlsFromState(state = {}) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return [];
  return Object.entries(state)
    .map(([property, value]) => fallbackZigbeeControlFromStateKey(property, value))
    .filter(Boolean);
}

function mergeZigbeeControls(...groups) {
  const merged = [];
  const seen = new Set();
  groups.flat().forEach(control => {
    if (!control || !control.property) return;
    const id = `${control.property}:${control.kind}`;
    if (seen.has(id)) return;
    seen.add(id);
    merged.push(control);
  });
  return merged;
}

function zigbeeDeviceControls(device, runtimeState = {}) {
  return mergeZigbeeControls(
    buildZigbeeControlsFromExposes(device?.definition?.exposes || []),
    buildZigbeeControlsFromState(runtimeState)
  );
}

function upsertZigbeeDevice(device, patch = {}) {
  const z = ensureZigbeeState();
  const friendlyName = zigbeeDeviceKey(device || patch);
  if (!friendlyName) return null;
  const current = z.devices[friendlyName] || { friendlyName, createdAt: nowIso() };
  // Сообщения state/availability приходят как { friendly_name } без definition.
  // Нельзя позволять им затирать уже известные exposes/описание устройства —
  // иначе карточка теряет элементы управления при каждой публикации устройства.
  // Если на том же friendly_name появилось ДРУГОЕ физическое устройство (сменился ieee),
  // сбрасываем накопленную definition, чтобы старые exposes/описание не залипли навсегда.
  const incomingIeee = device?.ieee_address || device?.ieeeAddress || "";
  const identityChanged = !!(incomingIeee && current.ieeeAddress && incomingIeee !== current.ieeeAddress);
  const incomingDef = compactZigbeeDefinition(device || current);
  const currentDef = identityChanged ? {} : (current.definition || {});
  const definition = {
    model: incomingDef.model || currentDef.model || "",
    vendor: incomingDef.vendor || currentDef.vendor || "",
    description: incomingDef.description || currentDef.description || "",
    exposes: Array.isArray(incomingDef.exposes) && incomingDef.exposes.length
      ? incomingDef.exposes
      : (Array.isArray(currentDef.exposes) ? currentDef.exposes : [])
  };
  const next = {
    ...current,
    ...patch,
    friendlyName,
    ieeeAddress: device?.ieee_address || device?.ieeeAddress || patch.ieeeAddress || current.ieeeAddress || "",
    type: device?.type || patch.type || current.type || "EndDevice",
    manufacturer: device?.manufacturer || patch.manufacturer || current.manufacturer || definition.vendor || "",
    modelId: device?.model_id || patch.modelId || current.modelId || definition.model || "",
    powerSource: device?.power_source || patch.powerSource || current.powerSource || "",
    interviewCompleted: typeof device?.interview_completed === "boolean" ? device.interview_completed : (patch.interviewCompleted ?? current.interviewCompleted ?? null),
    supported: typeof device?.supported === "boolean" ? device.supported : (patch.supported ?? current.supported ?? null),
    definition,
    updatedAt: nowIso()
  };
  z.devices[friendlyName] = next;
  return next;
}

function getKnownZigbeeFriendlyNames() {
  return Object.keys(ensureZigbeeState().devices || {}).sort((a, b) => b.length - a.length);
}

function resolveFriendlyNameFromRelativeTopic(relativeTopic) {
  if (!relativeTopic) return "";
  for (const name of getKnownZigbeeFriendlyNames()) {
    if (relativeTopic === name || relativeTopic.startsWith(`${name}/`)) return name;
  }
  return relativeTopic.split("/")[0] || relativeTopic;
}

function extractAvailability(payload) {
  if (typeof payload === "string") return payload;
  if (payload && typeof payload === "object") return payload.state || payload.status || payload.availability || "unknown";
  return "unknown";
}

function looksLikeZigbeeStatePayload(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  const ignored = new Set(["device", "endpoint", "linkquality"]);
  return Object.keys(payload).some(key => !ignored.has(key));
}

function recordZigbeeEventForHomeLog(friendlyName, payload) {
  if (!payload || typeof payload !== "object") return;
  if (payload.action) {
    logEvent({
      type: "zigbee",
      title: `Zigbee действие: ${friendlyName}`,
      text: String(payload.action),
      priority: "info",
      source: `zigbee:${friendlyName}`,
      payload
    });
    return;
  }
  if (payload.water_leak === true || payload.water_leak === "true") {
    createNotification({
      title: `Zigbee протечка: ${friendlyName}`,
      text: "Zigbee-датчик сообщил water_leak=true",
      priority: "critical",
      source: `zigbee:${friendlyName}`,
      sticky: true,
      payload
    });
    logEvent({ type: "zigbee", title: `Zigbee протечка: ${friendlyName}`, text: "water_leak=true", priority: "critical", source: `zigbee:${friendlyName}`, payload });
    return;
  }
  if (payload.contact === false || payload.occupancy === true || payload.smoke === true || payload.gas === true) {
    logEvent({
      type: "zigbee",
      title: `Zigbee событие: ${friendlyName}`,
      text: JSON.stringify(payload),
      priority: payload.smoke || payload.gas ? "critical" : "info",
      source: `zigbee:${friendlyName}`,
      payload
    });
  }
}

function handleZigbeeBridgeTopic(relativeTopic, payload) {
  const z = ensureZigbeeState();
  if (relativeTopic === "bridge/state") {
    z.bridgeState = typeof payload === "string" ? payload : (payload?.state || "unknown");
    if (z.bridgeState !== "online") {
      liveValveReports.clear();
      for (const d of Object.values(z.devices)) d.availability = "unknown";
    }
    z.lastSeenAt = nowIso();
    return;
  }

  if (relativeTopic === "bridge/devices" && Array.isArray(payload)) {
    const names = new Set();
    for (const device of payload) {
      const next = upsertZigbeeDevice(device);
      if (!next || next.type === "Coordinator") continue;
      const name = next.friendlyName;
      names.add(name);
      const id = "zigbee:" + name;
      const entry = state.devices[id] ||= { id, createdAt: nowIso(), status: "unknown" };
      entry.name = zigbeeTitle(name);
      entry.source = "zigbee";
      if (!entry.lastSeenAt) entry.lastSeenAt = next.lastMessageAt || null;
      entry.timeoutMs = ZIGBEE_DEVICE_TIMEOUT_MS;
    }
    inventory = names;
    checkRemoval();
    for (const name of liveValveReports.keys()) if (!names.has(name)) liveValveReports.delete(name);
    z.lastSeenAt = nowIso();
    return;
  }

  if (relativeTopic === "bridge/info") {
    z.bridgeInfo = payload && typeof payload === "object" ? payload : { raw: payload };
    if (payload?.config?.permit_join != null) z.permitJoin = !!payload.config.permit_join;
    z.lastSeenAt = nowIso();
    return;
  }

  if (relativeTopic === "bridge/response/permit_join") {
    z.responses.unshift({ topic: relativeTopic, payload, createdAt: nowIso() });
    z.responses = z.responses.slice(0, 20);
    if (payload?.status === "ok") {
      const time = Number(payload?.data?.time || 0);
      z.permitJoin = time > 0;
      z.permitJoinUntil = time > 0 ? new Date(Date.now() + time * 1000).toISOString() : null;
      z.lastError = null;
      logEvent({ type: "zigbee", title: z.permitJoin ? "Zigbee pairing открыт" : "Zigbee pairing закрыт", text: z.permitJoin ? `Новые устройства можно добавлять ${time} сек.` : "Добавление новых устройств выключено", priority: "info", source: "zigbee2mqtt", payload });
    } else if (payload?.status === "error") {
      z.lastError = payload.error || "Zigbee2MQTT request error";
      logEvent({ type: "zigbee", title: "Ошибка Zigbee2MQTT", text: z.lastError, priority: "warning", source: "zigbee2mqtt", payload });
    }
    return;
  }

  if (relativeTopic === "bridge/event" || relativeTopic.startsWith("bridge/event/")) {
    z.lastBridgeEvent = { topic: relativeTopic, payload, createdAt: nowIso() };
    const eventType = payload?.type || payload?.event || "event";
    if (["device_joined", "device_announce", "device_interview", "device_leave"].includes(eventType)) {
      logEvent({ type: "zigbee", title: `Zigbee: ${eventType}`, text: JSON.stringify(payload?.data || payload), priority: "info", source: "zigbee2mqtt", payload });
    }
    return;
  }

  if (relativeTopic.startsWith("bridge/response/")) {
    if (relativeTopic === "bridge/response/device/remove") checkRemoval(payload);
    z.responses.unshift({ topic: relativeTopic, payload, createdAt: nowIso() });
    z.responses = z.responses.slice(0, 20);
    if (payload?.status === "error") z.lastError = payload.error || "Zigbee2MQTT response error";
  }
}

// Берём реальные value_on/value_off/value_toggle цели из её exposes — разные устройства
// используют разные значения (TS0001-кран принимает ON/OFF/TOGGLE, а не OPEN/CLOSE).
function resolveTargetStateValues(friendlyName) {
  const z = ensureZigbeeState();
  const exposes = z.devices?.[friendlyName]?.definition?.exposes || [];
  const result = { on: "ON", off: "OFF", toggle: "TOGGLE" };
  const visit = (arr) => {
    for (const e of arr || []) {
      if (!e || typeof e !== "object") continue;
      if ((e.property || e.name) === "state") {
        if (e.value_on != null) result.on = e.value_on;
        if (e.value_off != null) result.off = e.value_off;
        if (e.value_toggle != null) result.toggle = e.value_toggle;
      }
      if (Array.isArray(e.features)) visit(e.features);
      if (Array.isArray(e.exposes)) visit(e.exposes);
    }
  };
  visit(exposes);
  return result;
}

function linkCommandToPayload(command, targetFriendlyName) {
  const v = resolveTargetStateValues(targetFriendlyName);
  switch (String(command || "").toLowerCase()) {
    case "on": case "open": return { state: v.on };
    case "off": case "close": return { state: v.off };
    case "toggle":
    default: return { state: v.toggle };
  }
}

// Бинарные ключи датчиков, по смене которых срабатывают связки.
const LINK_BINARY_KEYS = ["occupancy", "presence", "contact", "water_leak", "smoke", "gas", "vibration", "tamper", "carbon_monoxide"];

// Связки устройств: по событию (action) источника выполняем команду на цели.
function runDeviceLinks(sourceFriendlyName, action) {
  const links = Array.isArray(state.deviceLinks) ? state.deviceLinks : [];
  for (const link of links) {
    if (!link || link.enabled === false) continue;
    if (link.source?.friendlyName !== sourceFriendlyName) continue;
    const token = String(action || "").toLowerCase();
    const wantAction = String(link.source?.action || "any").toLowerCase();
    // "any" совпадает только с событиями-нажатиями (без "="); токены датчиков (occupancy=true и т.п.) — точное совпадение.
    if (!(wantAction === token || (wantAction === "any" && !token.includes("=")))) continue;
    const target = link.target?.friendlyName;
    if (!target) continue;
    const payload = linkCommandToPayload(link.target?.command, target);
    // zigbeePublish бросает СИНХРОННО, если брокер отвалился — оборачиваем в промис,
    // чтобы исключение стало reject (попадёт в .catch), а цикл по связкам не прервался.
    Promise.resolve()
      .then(() => zigbeePublish(`${target}/set`, payload))
      .then(() => logEvent({
        type: "zigbee",
        title: `Связка сработала: ${link.name || sourceFriendlyName}`,
        text: `${sourceFriendlyName} (${action}) → ${target} ${JSON.stringify(payload)}`,
        priority: "info",
        source: `link:${link.id}`,
        payload: { linkId: link.id, target, payload }
      }))
      .catch((e) => logEvent({
        type: "zigbee",
        title: `Ошибка связки: ${link.name || sourceFriendlyName}`,
        text: e.message || String(e),
        priority: "warning",
        source: `link:${link.id}`,
        payload: { linkId: link.id, target }
      }));
  }
}

// Шумные/непрерывные ключи — по ним НЕ оповещаем (иначе спам).
const ZIGBEE_NOISY_KEYS = new Set([
  "linkquality", "voltage", "battery", "energy", "power", "current",
  "temperature", "humidity", "update", "update_available", "last_seen", "elapsed", "illuminance", "illuminance_lux"
]);

// Оповещение в Telegram о смене состояния подписанного устройства.
function handleZigbeeNotify(friendlyName, before, payload) {
  if (!state.zigbeeNotify || !state.zigbeeNotify[friendlyName]) return;
  const changes = [];
  for (const [key, value] of Object.entries(payload || {})) {
    if (key.startsWith("_") || ZIGBEE_NOISY_KEYS.has(key)) continue;
    if (value === "" || value == null) continue;
    const prev = before ? before[key] : undefined;
    if (prev === undefined) continue; // не оповещаем о самом первом значении
    if (JSON.stringify(prev) === JSON.stringify(value)) continue;
    changes.push([key, value]);
  }
  if (!changes.length) return;
  const text = telegramMessages.zigbee(state, friendlyName, changes);
  sendTelegramMessage(text, { force: true }).catch((e) => console.warn("Zigbee notify Telegram:", e.message));
}

function handleZigbeeMqttMessage(topic, payloadBuffer, packet = {}) {
  const z = ensureZigbeeState();
  const base = getZigbeeBaseTopic();
  if (topic !== base && !topic.startsWith(`${base}/`)) return;
  const relativeTopic = topic === base ? "" : topic.slice(base.length + 1);
  const payload = parseMqttPayload(payloadBuffer);

  try {
    if (relativeTopic.startsWith("bridge/")) {
      handleZigbeeBridgeTopic(relativeTopic, payload);
      saveStateSoon();
      return;
    }

    if (!relativeTopic || relativeTopic.endsWith("/set") || relativeTopic.endsWith("/get")) return;

    if (relativeTopic.endsWith("/availability")) {
      const friendlyName = relativeTopic.slice(0, -"/availability".length);
      const device = upsertZigbeeDevice({ friendly_name: friendlyName }, { availability: extractAvailability(payload), availabilityUpdatedAt: nowIso() });
      if (device?.availability !== "online") liveValveReports.delete(friendlyName);
      saveStateSoon();
      return;
    }

    const friendlyName = resolveFriendlyNameFromRelativeTopic(relativeTopic);
    if (!friendlyName) return;

    // Replayed MQTT states must not run links, send commands or freshen readings.
    if (packet.retain) {
      // Restore alarm values on reconnect without triggering any automations.
      if (payload && typeof payload === "object") {
        for (const key of ["smoke", "gas", "water_leak"]) {
          if (payload[key] === true) (z.values[friendlyName] ||= {})[key] = true;
        }
      }
      return;
    }
    upsertZigbeeDevice({ friendly_name: friendlyName }, { lastMessageAt: nowIso() });
    if (looksLikeZigbeeStatePayload(payload)) {
      const before = z.values[friendlyName];
      const merged = {
        ...(z.values[friendlyName] || {}),
        ...payload,
        _updatedAt: nowIso(),
        _topic: topic
      };
      // Кнопки/сцены (Aqara и пр.) шлют моментальное action/click и тут же сбрасывают
      // его в пусто — опрос раз в 3с почти всегда видит пустое. Запоминаем ПОСЛЕДНЕЕ
      // непустое событие отдельно, чтобы UI стабильно показывал его и время.
      const actionValue = payload.action ?? payload.click;
      if (actionValue != null && String(actionValue).trim() !== "") {
        merged._lastAction = String(actionValue);
        merged._lastActionAt = nowIso();
      }
      // Метка времени движения — для устойчивости к потерянным «clear»-пакетам PIR.
      if (payload.occupancy === true || payload.presence === true) {
        merged._motionAt = nowIso();
      } else if (payload.occupancy === false || payload.presence === false) {
        merged._motionAt = null;
      }
      z.values[friendlyName] = merged;
      const entry = state.devices["zigbee:" + friendlyName];
      if (entry) entry.lastSeenAt = nowIso();
      if (payload.state != null && zigbeeDeviceRuntimeStatus(z.devices[friendlyName]) === "online") {
        liveValveReports.set(friendlyName, { value: payload.state, at: nowIso() });
        valveRequests.get(friendlyName)?.(payload.state);
      }
      recordZigbeeEventForHomeLog(friendlyName, payload);
      handleZigbeeNotify(friendlyName, before, payload);
      if (actionValue != null && String(actionValue).trim() !== "") {
        runDeviceLinks(friendlyName, String(actionValue));
      }
      // Триггеры связок по смене состояния датчиков (движение/контакт/протечка и т.п.)
      for (const key of LINK_BINARY_KEYS) {
        if (!(key in payload)) continue;
        const v = payload[key];
        if (typeof v !== "boolean") continue;
        const prev = before ? before[key] : undefined;
        if (prev === v) continue;
        runDeviceLinks(friendlyName, `${key}=${v}`);
      }
      if ("state" in payload && before && before.state !== undefined) {
        const onNow = ["on", "open", "opened", "true", "1"].includes(String(payload.state).toLowerCase());
        const onPrev = ["on", "open", "opened", "true", "1"].includes(String(before.state).toLowerCase());
        if (onNow !== onPrev) runDeviceLinks(friendlyName, `state=${onNow ? "on" : "off"}`);
      }
    }
    z.lastSeenAt = nowIso();
    saveStateSoon();
  } catch (e) {
    z.lastError = e.message || String(e);
    console.warn("Zigbee MQTT parse error:", e.message);
    saveStateSoon();
  }
}

function connectZigbeeMqtt() {
  const z = ensureZigbeeState();
  if (!z.enabled || process.env.ZIGBEE_DISABLED === "1") {
    z.lastError = "Zigbee integration disabled by ZIGBEE_DISABLED=1";
    return;
  }
  if (!mqtt) {
    z.lastError = "Node package mqtt is not installed";
    return;
  }
  if (zigbeeClient) return;

  const mqttUrl = z.mqttUrl || process.env.ZIGBEE_MQTT_URL || "mqtt://127.0.0.1:1883";
  const base = getZigbeeBaseTopic();
  zigbeeClient = mqtt.connect(mqttUrl, {
    clientId: `pokrovka-api-${process.pid}-${Math.random().toString(16).slice(2)}`,
    reconnectPeriod: 5000,
    connectTimeout: 8000,
    keepalive: 45,
    clean: true
  });

  zigbeeClient.on("connect", () => {
    const stateRef = ensureZigbeeState();
    stateRef.lastError = null;
    stateRef.mqttConnected = true;
    stateRef.mqttUrl = mqttUrl;
    stateRef.baseTopic = base;
    stateRef.lastSeenAt = nowIso();
    zigbeeClient.subscribe(`${base}/#`, (err) => {
      if (err) {
        stateRef.lastError = err.message;
      } else {
        console.log(`Zigbee MQTT subscribed: ${base}/#`);
      }
      saveStateSoon();
    });
  });

  zigbeeClient.on("reconnect", () => {
    const stateRef = ensureZigbeeState();
    stateRef.mqttConnected = false;
    stateRef.bridgeState = stateRef.bridgeState === "online" ? "unknown" : stateRef.bridgeState;
  });

  zigbeeClient.on("close", () => {
    liveValveReports.clear();
    state.zigbee.bridgeState = "unknown";
    for (const dev of Object.values(state.zigbee.devices)) dev.availability = "unknown";
    const stateRef = ensureZigbeeState();
    stateRef.mqttConnected = false;
    saveStateSoon();
  });

  zigbeeClient.on("error", (err) => {
    const stateRef = ensureZigbeeState();
    stateRef.lastError = err.message || String(err);
    stateRef.mqttConnected = false;
    console.warn("Zigbee MQTT error:", stateRef.lastError);
    saveStateSoon();
  });

  zigbeeClient.on("message", handleZigbeeMqttMessage);
}

function zigbeePublish(relativeTopic, payload) {
  const z = ensureZigbeeState();
  if (!zigbeeClient || !zigbeeClient.connected) {
    throw new Error("MQTT broker is not connected");
  }
  const topic = `${getZigbeeBaseTopic()}/${relativeTopic.replace(/^\/+/, "")}`;
  const body = typeof payload === "string" ? payload : JSON.stringify(payload ?? {});
  return new Promise((resolve, reject) => {
    zigbeeClient.publish(topic, body, { qos: 0, retain: false }, (err) => {
      if (err) reject(err);
      else resolve({ topic, payload });
    });
  });
}

function zigbeeDeviceRuntimeStatus(device) {
  if (!device || !zigbeeClient?.connected || state.zigbee.bridgeState !== "online") return "unknown";
  if (device.type === "Coordinator") return "online";
  if (!inventory?.has(device.friendlyName)) return "unknown";
  return ["offline", "online"].includes(device.availability) ? device.availability : "unknown";
}

function zigbeeTitle(name) {
  const d = state.zigbee.devices[name];
  const types = { TS0205:"Датчик дыма", TS0601:"Датчик движения", TS1201:"ИК-пульт",
    TS0044:"Кнопка", TS0001:"Кран", TS0011:"Реле", "lumi.sensor_switch":"Кнопка" };
  return state.zigbeeLabels?.[name] || (types[d?.modelId] || "Устройство") + " · " + name.slice(-4);
}

function valveStatus(name) {
  const online = zigbeeDeviceRuntimeStatus(state.zigbee.devices[name]) === "online";
  const report = online && liveValveReports.get(name);
  const values = resolveTargetStateValues(name);
  const fresh = report && Date.now() - Date.parse(report.at) < 15 * 60 * 1000;
  const position = !fresh ? null : report.value === values.on ? "open" : report.value === values.off ? "closed" : null;
  return { online, position, at: report?.at || null };
}

function safetyStatus() {
  const connected = !!(zigbeeClient?.connected && inventory && state.zigbee.bridgeState === "online");
  const names = Array.from(inventory || []);
  const alarms = [];
  const smoke = [];
  for (const name of names) {
    const d = state.zigbee.devices[name];
    const v = state.zigbee.values[name] || {};
    const online = zigbeeDeviceRuntimeStatus(d) === "online";
    if (d.modelId === "TS0205" || "smoke" in v) smoke.push({ name: zigbeeTitle(name), online });
    for (const [key,label] of [["smoke","Дым"],["gas","Газ"],["water_leak","Протечка"]]) {
      if (v[key] === true || v[key] === "true") alarms.push({key, text: label + " · " + zigbeeTitle(name), online});
    }
  }
  const valves = Object.entries(state.waterValves || {}).filter(([,v])=>v?.friendlyName)
    .map(([id,v])=>({id,label:v.label || "Вода", ...valveStatus(v.friendlyName)}));
  return { connected, alarms, smoke, valves, count:names.length,
    online:names.filter(n=>zigbeeDeviceRuntimeStatus(state.zigbee.devices[n]) === "online").length };
}

function setValve(name, value) {
  if (pendingRemoval?.name === name) return Promise.reject(new Error("Идёт удаление крана из Zigbee"));
  if (!valveStatus(name).online) return Promise.reject(new Error("Кран вне сети"));
  if (valveRequests.has(name)) return Promise.reject(new Error("Кран уже выполняет команду"));
  const v = resolveTargetStateValues(name);
  if (value !== v.on && value !== v.off) return Promise.reject(new Error("Укажите открытие или закрытие"));
  liveValveReports.delete(name);
  return new Promise((resolve,reject) => {
    let finished = false;
    const done = error => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      valveRequests.delete(name);
      if (error) reject(error); else resolve();
    };
    const timer = setTimeout(()=>done(new Error("Кран не подтвердил положение")), 22000);
    valveRequests.set(name, actual => { if (actual === value && valveStatus(name).online) done(); });
    try { zigbeePublish(name + "/set", {state:value}).catch(()=>done(new Error("Ошибка отправки команды"))); }
    catch { done(new Error("Нет связи с Zigbee")); }
  });
}

function deviceBindings(name) {
  const bindings = [];
  for (const valve of Object.values(state.waterValves || {})) {
    if (valve?.friendlyName === name) bindings.push("кран «" + (valve.label || "Вода") + "»");
  }
  for (const lamp of state.lightLamps || []) {
    if (lamp.kind === "zigbee" && lamp.friendlyName === name) bindings.push("свет «" + lamp.name + "»");
  }
  for (const remote of state.irRemotes || []) {
    if (remote.blaster === name) bindings.push("пульт «" + remote.name + "»");
  }
  const links = (state.deviceLinks || []).filter(link =>
    link.source?.friendlyName === name || link.target?.friendlyName === name);
  if (links.length) bindings.push("связки устройств (" + links.length + ")");
  if (state.zigbeeNotify?.[name]) bindings.push("уведомления в Telegram");
  return bindings;
}

// MQTT publication alone does not confirm removal. The bridge sends both a
// transaction response and a new inventory. Accept them in either order.
function checkRemoval(response) {
  const request = pendingRemoval;
  if (!request) return;
  if (response) {
    if (response.transaction !== request.transaction) return;
    if (response.status !== "ok") {
      return request.finish(502, "Шлюз не смог удалить устройство. Проверьте питание и связь. Если датчик спит, разбудите его и повторите попытку.");
    }
    if (response.data?.id !== request.id) return;
    request.accepted = true;
  }
  if (!request.accepted || !inventory || inventory.has(request.name)) return;
  if ([...inventory].some(name => state.zigbee.devices[name]?.ieeeAddress === request.id)) return;
  request.finish(200);
}

function removeZigbeeDevice(name, id) {
  return new Promise(resolve => {
    const transaction = nextId("z2m_remove");
    const finish = (status, error) => {
      if (pendingRemoval?.transaction !== transaction) return;
      clearTimeout(timer);
      pendingRemoval = null;
      resolve({status, error});
    };
    const timer = setTimeout(() => finish(504, "Шлюз не подтвердил удаление за 30 секунд. Проверьте список устройств перед повторной попыткой."), 30000);
    pendingRemoval = { name, id, transaction, finish };
    const failed = () => finish(502, "Не удалось передать запрос на шлюз Zigbee.");
    try {
      zigbeePublish("bridge/request/device/remove", { id, transaction, force: false, block: false }).catch(failed);
    } catch { failed(); }
  });
}

function zigbeeStatusResponse() {
  const z = ensureZigbeeState();
  const devices = Object.values(z.devices || {})
    .filter(d => d.type === "Coordinator" || inventory?.has(d.friendlyName))
    .map(device => {
      const effectiveStatus = zigbeeDeviceRuntimeStatus(device);
      const values = effectiveZigbeeValues(z.values?.[device.friendlyName] || {}, effectiveStatus, deviceExposeProps(device));
      const valve = valveStatus(device.friendlyName);
      if (!valve.position && Object.values(state.waterValves || {}).some(v => v?.friendlyName === device.friendlyName)) {
        delete values.state;
      }
      return {
        ...device,
        state: values,
        controls: zigbeeDeviceControls(device, values),
        effectiveStatus,
        valve,
        bindings: deviceBindings(device.friendlyName),
        notify: !!(state.zigbeeNotify && state.zigbeeNotify[device.friendlyName]),
        label: (state.zigbeeLabels && state.zigbeeLabels[device.friendlyName]) || null
      };
    })
    .sort((a, b) => String(a.friendlyName || "").localeCompare(String(b.friendlyName || ""), "ru"));

  return {
    ok: true,
    enabled: z.enabled,
    mqttConnected: !!(zigbeeClient && zigbeeClient.connected),
    mqttUrl: z.mqttUrl,
    baseTopic: z.baseTopic,
    frontendUrl: z.frontendUrl,
    bridgeState: z.bridgeState || "unknown",
    permitJoin: !!z.permitJoin,
    permitJoinUntil: z.permitJoinUntil || null,
    lastSeenAt: z.lastSeenAt || null,
    lastError: z.lastError || null,
    lastBridgeEvent: z.lastBridgeEvent || null,
    bridgeInfo: z.bridgeInfo || null,
    devicesCount: devices.filter(d => d.type !== "Coordinator").length,
    onlineDevices: devices.filter(d => d.type !== "Coordinator" && d.effectiveStatus === "online").length,
    devices,
    responses: z.responses || []
  };
}

// CORS: пускаем only same-origin (нет заголовка Origin) и явный allow-list.
// SPA ходит на /api в ТОМ ЖЕ origin (REACT_APP_API_BASE=/api), поэтому ограничение
// её не ломает — закрываем только межсайтовые браузерные запросы (CSRF).
// Список настраивается через env CORS_ORIGINS (через запятую).
const CORS_ALLOW = (process.env.CORS_ORIGINS ||
  "https://home.system-logos.ru,http://localhost:3000,http://localhost:3010")
  .split(",").map((s) => s.trim()).filter(Boolean);
app.use(cors({
  origin(origin, cb) {
    if (!origin || CORS_ALLOW.includes(origin)) return cb(null, true);
    return cb(null, false); // чужой origin — без CORS-заголовков
  },
}));
app.use(express.json());
app.use(express.urlencoded({ extended: false })); // для OAuth-форм Яндекс Алисы
loadState();
state.zigbee.bridgeState = "unknown";
state.zigbee.mqttConnected = false;
for (const dev of Object.values(state.zigbee.devices)) dev.availability = "unknown";
for (const entry of Object.values(state.devices)) if (entry.id.startsWith("zigbee:")) entry.observed = false;
ensureSensorRegistryState();
saveState();
reconcileDeviceStates();
setInterval(reconcileDeviceStates, 10000);
connectZigbeeMqtt();

app.get("/api/home", (req, res) => {
  updateLeakTimes();
  // Only public panel fields. Never serialize application credentials.
  const { relays, light, floor, blinds } = state;
  const view = { relays, light, floor, blinds };
  for (const sensor of state.sensorRegistry) {
    if (!Object.hasOwn(SENSOR_LABELS, sensor.legacyKey)) continue;
    const reading = getSensorComputedState(sensor);
    view[sensor.legacyKey] = reading.status;
    view[lastLeakKeyByLegacyKey(sensor.legacyKey)] = reading.lastTriggerAt;
  }
  res.json(view);
});

app.get("/api/system/summary", (req, res) => {
  reconcileDeviceStates();
  res.json(summarizeHomeState());
});

app.get("/api/system/status", (req, res) => {
  res.json(systemStatus());
});

app.get("/api/settings/telegram", (req, res) => {
  state.settings = state.settings || {};
  state.settings.telegram = { ...defaultTelegramSettings(), ...(state.settings.telegram || {}) };
  res.json(sanitizeTelegramSettings(state.settings.telegram));
});

app.put("/api/settings/telegram", (req, res) => {
  const current = { ...defaultTelegramSettings(), ...((state.settings || {}).telegram || {}) };
  const body = req.body || {};
  const next = {
    ...current,
    enabled: typeof body.enabled === "boolean" ? body.enabled : current.enabled,
    chatId: typeof body.chatId === "string" ? body.chatId.trim() : current.chatId,
    sendCritical: typeof body.sendCritical === "boolean" ? body.sendCritical : current.sendCritical,
    sendWarning: typeof body.sendWarning === "boolean" ? body.sendWarning : current.sendWarning,
    sendInfo: typeof body.sendInfo === "boolean" ? body.sendInfo : current.sendInfo
  };
  if (typeof body.botToken === "string") {
    const token = body.botToken.trim();
    if (token) next.botToken = token;
    if (body.clearBotToken === true) next.botToken = "";
  }
  state.settings = state.settings || {};
  state.settings.telegram = next;
  saveState();
  logEvent({ type: "settings", title: "Настройки Telegram обновлены", text: next.enabled ? "Telegram-уведомления включены или изменены" : "Telegram-уведомления выключены", priority: "info", source: "ui" });
  res.json(sanitizeTelegramSettings(next));
});

app.post("/api/settings/telegram/test", async (req, res) => {
  try {
    const result = await sendTelegramMessage(telegramMessages.testMessage(), { force: true });
    if (result && result.skipped) {
      const msg = "Не заданы Bot Token или Chat ID";
      state.settings.telegram.lastError = msg;
      saveState();
      return res.status(400).json({ ok: false, error: msg, settings: sanitizeTelegramSettings(state.settings.telegram) });
    }
    state.settings.telegram.lastTestAt = nowIso();
    state.settings.telegram.lastError = null;
    saveState();
    res.json({ ok: true, settings: sanitizeTelegramSettings(state.settings.telegram) });
  } catch (e) {
    state.settings.telegram.lastError = e.message;
    saveState();
    res.status(502).json({ ok: false, error: e.message, settings: sanitizeTelegramSettings(state.settings.telegram) });
  }
});

app.get("/api/events", (req, res) => {
  const limit = Math.max(1, Math.min(100, Number(req.query.limit || 20)));
  res.json(state.eventLog.slice(0, limit));
});

app.post("/api/notifications/ack-visible", (req,res) => {
  const ids = new Set(Array.isArray(req.body?.ids) ? req.body.ids : []);
  const at = nowIso();
  const acknowledged = [];
  for (const n of state.notifications) {
    if (!n.acknowledgedAt && ids.has(n.id)) {
      n.acknowledgedAt = at;
      acknowledged.push(n.id);
    }
  }
  if (!saveState()) {
    for (const n of state.notifications) if (acknowledged.includes(n.id)) n.acknowledgedAt=null;
    return res.status(503).json({error:"Отметки не сохранены"});
  }
  res.json({acknowledged});
});

app.get("/api/notifications", (req, res) => {
  const limit = Math.max(1, Math.min(100, Number(req.query.limit || 20)));
  const notes = state.notifications.slice(0,limit).map(n => {
    const name = typeof n.source === "string" && n.source.startsWith("zigbee:") && zigbeeTitle(n.source.slice(7));
    if (!name) return n;
    return { ...n, source: name, text: n.type === "device" || n.title === "Устройство недоступно"
      ? "Нет связи с устройством" : n.text.replace(n.source.slice(7), name) };
  });
  res.json(notes);
});

app.post("/api/notifications/:id/ack", (req, res) => {
  const note = state.notifications.find(item => item.id === req.params.id);
  if (!note) return res.status(404).json({ error: "Not found" });
  note.acknowledgedAt = nowIso();
  saveState();
  res.json({ ok: true, id: note.id, acknowledgedAt: note.acknowledgedAt });
});

app.get("/api/devices", (req, res) => {
  reconcileDeviceStates();
  const devices = registeredDevices()
    .map(device => ({ ...device, effectiveStatus: effectiveDeviceStatus(device) }))
    .sort((a, b) => String(a.name || a.id).localeCompare(String(b.name || b.id), "ru"));
  res.json(devices);
});

app.post("/api/device/heartbeat", (req, res) => {
  const { deviceId, name, source, meta } = req.body || {};
  if (!deviceId || typeof deviceId !== "string") {
    return res.status(400).json({ error: "deviceId is required" });
  }
  const device = touchDevice(deviceId, { name: name || deviceId, source: source || "sensor", meta: meta || null });
  saveState();
  res.json({ ok: true, device });
});

app.get("/api/scenarios", (req, res) => {
  ensureScenarioState();
  res.json({
    activeScenarioId: state.scenarios.activeScenarioId || null,
    items: state.scenarios.items.map(item => ({
      id: item.id,
      name: item.name,
      icon: item.icon || "",
      description: item.description || "",
      actions: item.actions || {},
      active: state.scenarios.activeScenarioId === item.id
    }))
  });
});

// Доступные «цели» для редактора сценариев (лампы/жалюзи/пол/краны/ИК-кнопки).
app.get("/api/scenarios/targets", (req, res) => {
  const valves = Object.entries((state.waterValves && typeof state.waterValves === "object") ? state.waterValves : {})
    .filter(([, c]) => c && c.friendlyName)
    .map(([slot, c]) => ({ slot, label: c.label || slot }));
  const irButtons = [];
  for (const r of (Array.isArray(state.irRemotes) ? state.irRemotes : [])) {
    for (const b of (r.buttons || [])) irButtons.push({ remoteId: r.id, buttonId: b.id, label: `${r.name}: ${b.name}` });
  }
  res.json({
    lamps: SCENARIO_LAMPS.map(l => ({ tag: l.tag, label: l.label, code: l.code })),
    blinds: [{ zone: "kitchen", label: "Кухня" }, { zone: "holl", label: "Зал" }, { zone: "room", label: "Комната" }],
    floor: [{ key: "living", label: "Прихожая" }, { key: "bath", label: "Ванная" }],
    valvesConfigured: valves.length > 0,
    valves,
    irButtons,
  });
});

app.post("/api/scenarios/apply", async (req, res) => {
  const { scenarioId } = req.body || {};
  if (scenarioRunning) return res.status(409).json({error:"Другой сценарий ещё выполняется"});
  const scenario = await applyScenario(scenarioId, "ui");
  if (!scenario) return res.status(400).json({ error: "Unknown scenario" });
  res.json({ ok: scenario.ok, activeScenarioId: state.scenarios.activeScenarioId, scenarioId: scenario.id, run: scenario });
});

// Редактирование сценария (имя/иконка/описание/действия).
app.put("/api/scenarios/:id", (req, res) => {
  ensureScenarioState();
  const item = state.scenarios.items.find(s => s.id === req.params.id);
  if (!item) return res.status(404).json({ error: "Unknown scenario" });
  const { name, icon, description, actions } = req.body || {};
  if (typeof name === "string" && name.trim()) item.name = name.trim().slice(0, 40);
  if (typeof icon === "string") item.icon = icon.slice(0, 8);
  if (typeof description === "string") item.description = description.slice(0, 200);
  if (actions && typeof actions === "object") item.actions = sanitizeScenarioActions(actions);
  saveState();
  res.json({ ok: true, item });
});

app.get("/api/rules", (req, res) => {
  res.json(state.rules);
});

app.post("/api/rules/:id/toggle", (req, res) => {
  const rule = state.rules.find(item => item.id === req.params.id);
  if (!rule) return res.status(404).json({ error: "Rule not found" });
  if (typeof req.body?.enabled !== "boolean") {
    return res.status(400).json({ error: "enabled must be boolean" });
  }
  rule.enabled = req.body.enabled;
  saveState();
  logEvent({
    type: "rule",
    title: `Правило ${rule.enabled ? "включено" : "выключено"}`,
    text: rule.name,
    priority: "info",
    source: "ui",
    payload: { ruleId: rule.id, enabled: rule.enabled }
  });
  res.json(rule);
});

[
  { sensor: "bathroom", key: "leakSensor", lastKey: "lastLeak" },
  { sensor: "dishwasher", key: "dishwasherSensor", lastKey: "lastLeakDishwasher" },
  { sensor: "kitchen", key: "kitchenSensor", lastKey: "lastLeakKitchen" }
].forEach(({ sensor, key, lastKey }) => {
  app.get(`/api/${sensor}`, (req, res) => {
    updateLeakTimes();
    const registrySensor = findSensorByLegacyKey(key);
    const computed = registrySensor ? getSensorComputedState(registrySensor) : null;
    res.json({
      [key]: computed?.status || state[key],
      [lastKey]: computed?.lastTriggerAt || state[lastKey]
    });
  });

  app.post(`/api/${sensor}`, (req, res) => {
    const { status } = req.body || {};
    if (!VALID_LEAK_STATUSES.has(status)) {
      return res.status(400).json({ error: "Bad status" });
    }

    const previous = { ...state };
    const registrySensor = findSensorByLegacyKey(key);
    if (registrySensor) {
      const computed = applySensorState(registrySensor, status, { source: `legacy:/api/${sensor}`, ...req.body });
      runRules({ previous });
      return res.json({ [key]: computed.status, [lastKey]: computed.lastTriggerAt });
    }

    state[key] = status;
    updateLeakTimes();
    logEvent({
      type: "sensor",
      title: `Состояние датчика: ${SENSOR_LABELS[key]}`,
      text: `Статус изменён на ${status}`,
      priority: status === "leak" ? "warning" : "info",
      source: sensor,
      payload: { sensor, status }
    });
    saveState();
    runRules({ previous });
    res.json({ [key]: state[key], [lastKey]: state[lastKey] });
  });
});

app.get("/api/washing-machine", (req, res) => {
  res.json(washingMachineResponse());
});

app.post("/api/washing-machine", (req, res) => {
  const status = resolveWashingStatus(req.body || {});
  if (!status) {
    return res.status(400).json({ error: "Bad payload" });
  }

  const previous = { ...state };
  const deviceId = typeof req.body?.deviceId === "string" ? req.body.deviceId : (typeof req.body?.device === "string" ? req.body.device : "washing-machine-leak-uno");
  const sensor = findSensorByDeviceId(deviceId) || findSensorByLegacyKey("washingMachineSensor");
  if (!sensor) return res.status(404).json({ error: "Washing machine sensor binding not found" });

  sensor.ip = String(req.body?.ip || sensor.ip || "").trim();
  sensor.mac = String(req.body?.mac || sensor.mac || "").trim();
  sensor.firmwareVersion = String(req.body?.firmwareVersion || sensor.firmwareVersion || "").trim();

  const result = applySensorState(sensor, status, compactWashingPayload(req.body || {}));
  saveState();
  runRules({ previous });
  saveState();
  res.json({ ...washingMachineResponse(), state: result });
});

app.get("/api/washing-machine/command", (req, res) => {
  const sensor = findSensorByLegacyKey("washingMachineSensor");
  const computed = sensor ? getSensorComputedState(sensor) : {};
  res.json({
    resetVersion: computed.resetVersion || 0,
    lastResetAt: computed.lastResetAt || null,
    washingMachineSensor: computed.status || state.washingMachineSensor
  });
});

app.post("/api/washing-machine/reset", (req, res) => {
  const previous = { ...state };
  const sensor = findSensorByLegacyKey("washingMachineSensor");
  if (!sensor) return res.status(404).json({ error: "Washing machine sensor not found" });
  const computed = resetRegisteredSensor(sensor);
  runRules({ previous });
  saveState();

  res.json({
    ok: true,
    washingMachineSensor: computed.status,
    lastLeakWashing: computed.lastTriggerAt,
    washingMachineResetVersion: computed.resetVersion,
    washingMachineLastResetAt: computed.lastResetAt
  });
});

["kitchen", "room", "holl"].forEach(zone => {
  app.get(`/api/blinds/${zone}`, (req, res) => {
    res.json({ position: state.blinds[zone] });
  });

  app.post(`/api/blinds/${zone}`, (req, res) => {
    let { position } = req.body;
    if (typeof position !== "number" || position < 0 || position > 100) {
      return res.status(400).json({ error: "Bad position" });
    }
    state.blinds[zone] = Math.round(position);
    saveState();
    res.json({ position: state.blinds[zone] });
  });
});

app.get("/api/light/slider", (req, res) => {
  res.json({ brightness: state.light.brightness });
});

app.post("/api/light/slider", async (req, res) => {
  const { brightness } = req.body;
  if (typeof brightness !== "number" || brightness < 0 || brightness > 100) {
    return res.status(400).json({ error: "Bad brightness" });
  }
  const arduinoResp = await sendToArduino(`brightness?val=${brightness}`);
  if (arduinoResp === null) {
    return res.status(502).json({ error: "Не удалось связаться с Arduino" });
  }
  state.light.brightness = brightness;
  saveState();
  res.json({ brightness: state.light.brightness });
});

app.post("/api/light/color", async (req, res) => {
  const { r, g, b } = req.body;
  if (
    typeof r !== "number" || r < 0 || r > 255 ||
    typeof g !== "number" || g < 0 || g > 255 ||
    typeof b !== "number" || b < 0 || b > 255
  ) {
    return res.status(400).json({ error: "Bad color" });
  }
  const arduinoResp = await sendToArduino(`color?r=${r}&g=${g}&b=${b}`);
  if (arduinoResp === null) {
    return res.status(502).json({ error: "Не удалось связаться с Arduino" });
  }
  res.json({ r, g, b });
});

const EFFECT_MAP = {
  off: "off",
  on: "on",
  fire: "fire",
  firebounce: "firebounce",
  default: "default",
  fade: "fade",
  relay: "relay"
};

app.get("/api/light/effects", (req, res) => {
  res.json({ effect: state.light.effect });
});

app.post("/api/light/effects", async (req, res) => {
  const { effect } = req.body;
  if (!(effect in EFFECT_MAP)) {
    return res.status(400).json({ error: "Bad effect" });
  }

  const arduinoResp = await sendToArduino(EFFECT_MAP[effect]);
  if (arduinoResp === null) {
    return res.status(502).json({ error: "Не удалось связаться с Arduino" });
  }
  state.light.effect = effect;
  saveState();
  res.json({ effect: state.light.effect });
});

["living", "bath"].forEach(room => {
  app.get(`/api/floor/${room}`, (req, res) => {
    res.json(state.floor[room]);
  });

  app.post(`/api/floor/${room}`, (req, res) => {
    const { on, temp } = req.body;
    if (typeof on !== "boolean" || typeof temp !== "number") {
      return res.status(400).json({ error: "Bad payload" });
    }
    state.floor[room] = { on, temp };
    saveState();
    res.json(state.floor[room]);
  });
});

app.post("/api/relay/send-multiple", async (req, res) => {
  const { codes } = req.body;
  if (!Array.isArray(codes) || !codes.every(c => typeof c === "object" && /^\d{6,26}$/.test(String(c.code)))) {
    return res.status(400).json({ error: "Invalid codes array" });
  }

  let results = [];
  for (const { code, tag, state: on } of codes) {
    const resp = await sendToArduino(`relay?code=${code}`);
    results.push({ code, tag, state: on, success: resp !== null });

    if (resp !== null && typeof tag === "string" && typeof on === "boolean") {
      state.relays = state.relays || {};
      state.relays[tag] = on;
    }
    await new Promise(resolve => setTimeout(resolve, 500));
  }

  saveState();
  res.json({ sent: results });
});

app.get("/api/sensors", (req, res) => {
  ensureSensorRegistryState();
  const sensors = (state.sensorRegistry || [])
    .filter(sensor => sensor.isActive !== false)
    .map(sensor => ({
      ...sensor,
      state: getSensorComputedState(sensor),
      eventEndpoint: "/api/sensors/event",
      commandEndpoint: sensor.deviceId ? `/api/sensors/by-device/${encodeURIComponent(sensor.deviceId)}/command` : null,
      resetEndpoint: sensor.resettable ? `/api/sensors/${sensor.id}/reset` : null
    }));
  res.json(sensors);
});

app.post("/api/sensors", (req, res) => {
  const body = req.body || {};
  const name = String(body.name || "").trim();
  const deviceId = String(body.deviceId || "").trim();
  if (!name || !deviceId) {
    return res.status(400).json({ error: "name and deviceId are required" });
  }
  if ((state.sensorRegistry || []).some(sensor => sensor.deviceId === deviceId && sensor.isActive !== false)) {
    return res.status(400).json({ error: "deviceId already exists" });
  }

  const sensor = {
    id: nextId("sensor"),
    name,
    location: String(body.location || "").trim() || name,
    type: String(body.type || "leak"),
    icon: String(body.icon || "drop"),
    deviceId,
    ip: String(body.ip || "").trim(),
    mac: String(body.mac || "").trim(),
    firmwareVersion: String(body.firmwareVersion || "").trim(),
    resettable: body.resettable !== false,
    isBuiltIn: false,
    legacyKey: null,
    createdAt: nowIso(),
    isActive: true
  };

  state.sensorRegistry.push(sensor);
  ensureSensorRegistryState();
  logEvent({
    type: "sensor-admin",
    title: "Добавлен новый датчик",
    text: `${sensor.name} (${sensor.deviceId})`,
    priority: "info",
    source: "ui",
    payload: { sensorId: sensor.id }
  });
  saveState();
  res.status(201).json({ ...sensor, state: getSensorComputedState(sensor) });
});

app.put("/api/sensors/:id", (req, res) => {
  const sensor = (state.sensorRegistry || []).find(item => item.id === req.params.id);
  if (!sensor) return res.status(404).json({ error: "Sensor not found" });

  const nextDeviceId = String(req.body?.deviceId || sensor.deviceId || "").trim();
  if ((state.sensorRegistry || []).some(item => item.id !== sensor.id && item.deviceId === nextDeviceId && item.isActive !== false)) {
    return res.status(400).json({ error: "deviceId already exists" });
  }

  sensor.name = String(req.body?.name || sensor.name).trim() || sensor.name;
  sensor.location = String(req.body?.location || sensor.location || sensor.name).trim() || sensor.location || sensor.name;
  sensor.deviceId = nextDeviceId || sensor.deviceId;
  sensor.icon = String(req.body?.icon || sensor.icon || "drop");
  sensor.ip = String(req.body?.ip ?? sensor.ip ?? "").trim();
  sensor.mac = String(req.body?.mac ?? sensor.mac ?? "").trim();
  sensor.firmwareVersion = String(req.body?.firmwareVersion ?? sensor.firmwareVersion ?? "").trim();
  sensor.resettable = typeof req.body?.resettable === "boolean" ? req.body.resettable : sensor.resettable;
  sensor.isActive = typeof req.body?.isActive === "boolean" ? req.body.isActive : sensor.isActive;
  saveState();
  res.json({ ...sensor, state: getSensorComputedState(sensor) });
});

app.delete("/api/sensors/:id", (req, res) => {
  const sensor = (state.sensorRegistry || []).find(item => item.id === req.params.id);
  if (!sensor) return res.status(404).json({ error: "Sensor not found" });
  if (sensor.isBuiltIn) {
    return res.status(400).json({ error: "Built-in sensor cannot be removed" });
  }
  sensor.isActive = false;
  saveState();
  res.json({ ok: true, id: sensor.id });
});

app.post("/api/sensors/event", (req, res) => {
  const deviceId = String(req.body?.deviceId || req.body?.device || "").trim();
  if (!deviceId) return res.status(400).json({ error: "deviceId is required" });

  const sensor = (state.sensorRegistry || []).find(item => item.deviceId === deviceId && item.isActive !== false);
  if (!sensor) return res.status(404).json({ error: "Sensor binding not found" });

  const status = typeof req.body?.status === "string"
    ? req.body.status
    : (typeof req.body?.alarm === "boolean" ? (req.body.alarm ? "leak" : "dry") : (typeof req.body?.rain === "boolean" ? (req.body.rain ? "leak" : "dry") : null));

  if (!VALID_LEAK_STATUSES.has(status)) {
    return res.status(400).json({ error: "Bad status" });
  }

  sensor.ip = String(req.body?.ip || sensor.ip || "").trim();
  sensor.mac = String(req.body?.mac || sensor.mac || "").trim();
  sensor.firmwareVersion = String(req.body?.firmwareVersion || sensor.firmwareVersion || "").trim();

  const result = applySensorState(sensor, status, req.body || {});
  res.json({ ok: true, sensorId: sensor.id, state: result, sensor });
});

app.get("/api/sensors/by-device/:deviceId/command", (req, res) => {
  const sensor = (state.sensorRegistry || []).find(item => item.deviceId === req.params.deviceId && item.isActive !== false);
  if (!sensor) return res.status(404).json({ error: "Sensor binding not found" });
  const computed = getSensorComputedState(sensor);
  res.json({
    sensorId: sensor.id,
    resetVersion: computed.resetVersion || 0,
    lastResetAt: computed.lastResetAt || null,
    status: computed.status || "unknown"
  });
});

app.post("/api/sensors/:id/maintenance", (req, res) => {
  const sensor = (state.sensorRegistry || []).find(item => item.id === req.params.id && item.isActive !== false);
  if (!sensor) return res.status(404).json({ error: "Sensor not found" });
  const minutes = Number(req.body?.minutes || 0);
  const current = state.sensorStates[sensor.id] || {};
  if (!Number.isFinite(minutes) || minutes <= 0) {
    current.maintenanceUntil = null;
    current.maintenanceReason = "";
  } else {
    const safeMinutes = Math.min(Math.max(Math.round(minutes), 1), 24 * 60);
    current.maintenanceUntil = new Date(Date.now() + safeMinutes * 60 * 1000).toISOString();
    current.maintenanceReason = String(req.body?.reason || "Ручное обслуживание").trim();
  }
  state.sensorStates[sensor.id] = {
    status: current.status || getSensorComputedState(sensor).status || "unknown",
    lastTriggerAt: current.lastTriggerAt || null,
    lastSeenAt: current.lastSeenAt || null,
    lastPayload: current.lastPayload || null,
    resetVersion: current.resetVersion || 0,
    lastResetAt: current.lastResetAt || null,
    maintenanceUntil: current.maintenanceUntil || null,
    maintenanceReason: current.maintenanceReason || ""
  };
  logEvent({
    type: "sensor-maintenance",
    title: current.maintenanceUntil ? `Обслуживание: ${sensor.name}` : `Обслуживание выключено: ${sensor.name}`,
    text: current.maintenanceUntil ? `Тревоги приглушены до ${new Date(current.maintenanceUntil).toLocaleString("ru-RU")}` : "Датчик снова работает в штатном режиме",
    priority: "info",
    source: "ui",
    payload: { sensorId: sensor.id, maintenanceUntil: current.maintenanceUntil }
  });
  saveState();
  res.json({ ok: true, sensorId: sensor.id, state: getSensorComputedState(sensor) });
});

app.post("/api/sensors/:id/reset", (req, res) => {
  const sensor = (state.sensorRegistry || []).find(item => item.id === req.params.id && item.isActive !== false);
  if (!sensor) return res.status(404).json({ error: "Sensor not found" });
  if (!sensor.resettable) return res.status(400).json({ error: "Sensor is not resettable" });
  const result = resetRegisteredSensor(sensor);
  res.json({ ok: true, sensorId: sensor.id, state: result });
});



// ===== Zigbee API =====
app.get("/api/zigbee/status", (req, res) => {
  res.json(zigbeeStatusResponse());
});

app.post("/api/zigbee/permit-join", async (req, res) => {
  try {
    const enabled = req.body?.enabled !== false;
    const secondsRaw = Number(req.body?.seconds || req.body?.time || 254);
    const seconds = enabled ? Math.min(Math.max(Math.round(secondsRaw || 254), 1), 254) : 0;
    const transaction = nextId("z2m_join");
    await zigbeePublish("bridge/request/permit_join", { time: seconds, transaction });
    const z = ensureZigbeeState();
    z.permitJoin = seconds > 0;
    z.permitJoinUntil = seconds > 0 ? new Date(Date.now() + seconds * 1000).toISOString() : null;
    saveState();
    res.json({ ok: true, permitJoin: z.permitJoin, permitJoinUntil: z.permitJoinUntil, transaction });
  } catch (e) {
    res.status(502).json({ ok: false, error: e.message || String(e), status: zigbeeStatusResponse() });
  }
});

app.post("/api/zigbee/bridge/restart", async (req, res) => {
  try {
    const transaction = nextId("z2m_restart");
    await zigbeePublish("bridge/request/restart", { transaction });
    res.json({ ok: true, transaction });
  } catch (e) {
    res.status(502).json({ ok: false, error: e.message || String(e), status: zigbeeStatusResponse() });
  }
});

app.post("/api/zigbee/bridge/health-check", async (req, res) => {
  try {
    const transaction = nextId("z2m_health");
    await zigbeePublish("bridge/request/health_check", { transaction });
    res.json({ ok: true, transaction });
  } catch (e) {
    res.status(502).json({ ok: false, error: e.message || String(e), status: zigbeeStatusResponse() });
  }
});


// The panel has no separate administrator login. For this destructive operation
// only trust X-Real-IP from the local nginx, which overwrites it with $remote_addr.
function localRemovalRequest(req) {
  const net = require("node:net");
  const peer = (req.socket?.remoteAddress || "").replace(/^::ffff:/i, "");
  const forwarded = (peer === "127.0.0.1" || peer === "::1") && req.headers?.["x-real-ip"];
  const address = String(forwarded || peer).replace(/^::ffff:/i, "");
  if (net.isIPv4(address)) return /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)/.test(address);
  return net.isIPv6(address) && (address === "::1" || /^f[cd]/i.test(address));
}

app.delete("/api/zigbee/devices/:friendlyName", async (req, res) => {
  // Express has already decoded the route parameter. Match the physical address
  // shown in the confirmation in case a friendly name was reassigned.
  const name = req.params.friendlyName;
  const device = state.zigbee.devices[name];
  const id = device?.ieeeAddress;
  const fail = (status, error) => res.status(status).json({ ok: false, error });
  if (!localRemovalRequest(req)) return fail(403, "Для удаления подключитесь к домашней сети или домашнему VPN.");
  if (device?.type === "Coordinator" || name === "Coordinator") return fail(403, "Координатор сети удалить нельзя.");
  if (!zigbeeClient?.connected || state.zigbee.bridgeState !== "online" || !inventory) {
    return fail(503, "Нет связи со шлюзом Zigbee.");
  }
  if (!device || !inventory.has(name)) return fail(404, "Устройства уже нет в сети Zigbee. Обновите список.");
  if (!/^0x[0-9a-f]{16}$/i.test(id) || req.body?.ieeeAddress !== id) {
    return fail(409, "Адрес устройства изменился или не указан. Обновите список.");
  }
  if (pendingRemoval) return fail(409, "Дождитесь завершения предыдущего удаления.");
  if (valveRequests.has(name)) return fail(409, "Кран выполняет команду. Дождитесь результата.");
  const {status, error} = await removeZigbeeDevice(name, id);
  if (error) return fail(status, error);

  // Forget cached measurements only. Keep the user's configuration for re-pairing.
  if (!inventory?.has(name) && state.zigbee.devices[name]?.ieeeAddress === id) {
    delete state.zigbee.values[name];
    delete state.zigbee.devices[name];
    delete state.devices["zigbee:" + name];
  }
  logEvent({type: "zigbee", title: "Устройство удалено из Zigbee", text: state.zigbeeLabels?.[name] || name, source: "zigbee2mqtt"});
  saveStateSoon();
  res.json({ ok: true });
});

app.get("/api/zigbee/devices/:friendlyName/methods", (req, res) => {
  const friendlyName = decodeURIComponent(req.params.friendlyName || "");
  const z = ensureZigbeeState();
  const device = z.devices?.[friendlyName];
  if (!friendlyName || !device) return res.status(404).json({ ok: false, error: "Zigbee device not found" });
  const values = effectiveZigbeeValues(z.values?.[friendlyName] || {}, zigbeeDeviceRuntimeStatus(device), deviceExposeProps(device));
  const controls = zigbeeDeviceControls(device, values);
  res.json({
    ok: true,
    friendlyName,
    topicSet: `${getZigbeeBaseTopic()}/${friendlyName}/set`,
    topicGet: `${getZigbeeBaseTopic()}/${friendlyName}/get`,
    state: values,
    controls,
    writableControls: controls.filter(control => control.writable),
    readOnlyControls: controls.filter(control => !control.writable),
    exposes: device.definition?.exposes || []
  });
});

app.post("/api/zigbee/devices/:friendlyName/set", async (req, res) => {
  try {
    const friendlyName = decodeURIComponent(req.params.friendlyName || "");
    if (!friendlyName) return res.status(400).json({ ok: false, error: "friendlyName is required" });
    if (/[#+]/.test(friendlyName)) return res.status(400).json({ ok: false, error: "Недопустимые символы в имени устройства" });
    const payload = req.body?.payload && typeof req.body.payload === "object" ? req.body.payload : (req.body || {});
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return res.status(400).json({ ok: false, error: "JSON object payload is required" });
    }
    const valve = Object.values(state.waterValves || {}).some(v => v?.friendlyName === friendlyName);
    if (valve && payload.state != null) await setValve(friendlyName,payload.state);
    else await zigbeePublish(`${friendlyName}/set`, payload);
    res.json({ ok: true, friendlyName, payload });
  } catch (e) {
    res.status(502).json({ ok: false, error: e.message || String(e), status: zigbeeStatusResponse() });
  }
});

app.post("/api/zigbee/devices/:friendlyName/get", async (req, res) => {
  try {
    const friendlyName = decodeURIComponent(req.params.friendlyName || "");
    if (!friendlyName) return res.status(400).json({ ok: false, error: "friendlyName is required" });
    if (/[#+]/.test(friendlyName)) return res.status(400).json({ ok: false, error: "Недопустимые символы в имени устройства" });
    const payload = req.body?.payload && typeof req.body.payload === "object" ? req.body.payload : (req.body || {});
    await zigbeePublish(`${friendlyName}/get`, payload);
    res.json({ ok: true, friendlyName, payload });
  } catch (e) {
    res.status(502).json({ ok: false, error: e.message || String(e), status: zigbeeStatusResponse() });
  }
});

// ===== Связки устройств: событие источника -> команда на целевом устройстве =====
function nextLinkId() {
  return `link_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

const LINK_COMMANDS = ["toggle", "on", "off", "open", "close"];

app.get("/api/zigbee/links", (req, res) => {
  res.json({ ok: true, links: Array.isArray(state.deviceLinks) ? state.deviceLinks : [] });
});

app.post("/api/zigbee/links", (req, res) => {
  const body = req.body || {};
  const source = body.source || {};
  const target = body.target || {};
  if (!source.friendlyName || !target.friendlyName) {
    return res.status(400).json({ ok: false, error: "source.friendlyName и target.friendlyName обязательны" });
  }
  // friendlyName уходит в MQTT-топик — запрещаем wildcard-символы.
  if (/[#+]/.test(String(source.friendlyName)) || /[#+]/.test(String(target.friendlyName))) {
    return res.status(400).json({ ok: false, error: "Недопустимые символы в имени устройства" });
  }
  const command = LINK_COMMANDS.includes(String(target.command || "").toLowerCase()) ? String(target.command).toLowerCase() : "toggle";
  const link = {
    id: nextLinkId(),
    enabled: body.enabled !== false,
    name: String(body.name || "").slice(0, 80) || `${source.friendlyName} → ${target.friendlyName}`,
    source: { friendlyName: String(source.friendlyName), action: String(source.action || "any") },
    target: { friendlyName: String(target.friendlyName), command },
    createdAt: nowIso()
  };
  if (!Array.isArray(state.deviceLinks)) state.deviceLinks = [];
  state.deviceLinks.push(link);
  saveState();
  res.json({ ok: true, link });
});

app.post("/api/zigbee/links/:id/toggle", (req, res) => {
  const link = (state.deviceLinks || []).find(l => l.id === req.params.id);
  if (!link) return res.status(404).json({ ok: false, error: "Связка не найдена" });
  link.enabled = typeof req.body?.enabled === "boolean" ? req.body.enabled : !link.enabled;
  saveState();
  res.json({ ok: true, link });
});

app.post("/api/zigbee/links/:id/test", async (req, res) => {
  const link = (state.deviceLinks || []).find(l => l.id === req.params.id);
  if (!link) return res.status(404).json({ ok: false, error: "Связка не найдена" });
  try {
    const payload = linkCommandToPayload(link.target?.command, link.target?.friendlyName);
    await zigbeePublish(`${link.target.friendlyName}/set`, payload);
    res.json({ ok: true, payload });
  } catch (e) {
    res.status(502).json({ ok: false, error: e.message || String(e) });
  }
});

app.delete("/api/zigbee/links/:id", (req, res) => {
  const before = (state.deviceLinks || []).length;
  state.deviceLinks = (state.deviceLinks || []).filter(l => l.id !== req.params.id);
  saveState();
  res.json({ ok: true, removed: before - state.deviceLinks.length });
});

// Подписка устройства на Telegram-оповещения о смене состояния.
app.post("/api/zigbee/devices/:friendlyName/notify", (req, res) => {
  const friendlyName = decodeURIComponent(req.params.friendlyName || "");
  if (!friendlyName) return res.status(400).json({ ok: false, error: "friendlyName is required" });
  if (!state.zigbeeNotify || typeof state.zigbeeNotify !== "object") state.zigbeeNotify = {};
  const enabled = !!(req.body && req.body.enabled);
  if (enabled) state.zigbeeNotify[friendlyName] = true;
  else delete state.zigbeeNotify[friendlyName];
  saveState();
  res.json({ ok: true, friendlyName, enabled: !!state.zigbeeNotify[friendlyName] });
});

// Пользовательская подпись устройства (например «Комната») — общая для всех клиентов.
app.post("/api/zigbee/devices/:friendlyName/label", (req, res) => {
  const friendlyName = decodeURIComponent(req.params.friendlyName || "");
  if (!friendlyName) return res.status(400).json({ ok: false, error: "friendlyName is required" });
  if (!state.zigbeeLabels || typeof state.zigbeeLabels !== "object") state.zigbeeLabels = {};
  const label = String((req.body && req.body.label) || "").trim().slice(0, 64);
  if (label) state.zigbeeLabels[friendlyName] = label;
  else delete state.zigbeeLabels[friendlyName];
  saveState();
  res.json({ ok: true, friendlyName, label: state.zigbeeLabels[friendlyName] || null });
});

// ===== Лампы блока «Освещение» (общие для всех клиентов) =====
// Каждая лампа: { id, name, kind: "zigbee"|"rf", friendlyName? , rfTag?, rfCode? }.
// Дефолт повторяет прежние захардкоженные виджеты + «Комната» на Zigbee-реле.
const DEFAULT_LIGHT_LAMPS = [
  { id: "prihozhaya", name: "Прихожая", kind: "rf", rfTag: "prihozhaya", rfCode: 11868689 },
  { id: "holl", name: "Зал", kind: "rf", rfTag: "holl", rfCode: 11868689 },
  { id: "kitchen", name: "Кухня", kind: "rf", rfTag: "kitchen", rfCode: 11868689 },
  { id: "bath", name: "Ванная", kind: "rf", rfTag: "bath", rfCode: 11868689 },
  { id: "garderob", name: "Гардероб", kind: "rf", rfTag: "garderob", rfCode: 11868692 },
  { id: "room", name: "Комната", kind: "zigbee", friendlyName: "0xa4c138738e1c25c0" },
];

function sanitizeLightLamp(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = String(raw.id || "").trim().slice(0, 40);
  const name = String(raw.name || "").trim().slice(0, 64);
  const kind = raw.kind === "rf" ? "rf" : "zigbee";
  if (!id || !name) return null;
  if (kind === "zigbee") {
    const friendlyName = String(raw.friendlyName || "").trim().slice(0, 80);
    if (!friendlyName) return null;
    return { id, name, kind, friendlyName };
  }
  const rfTag = String(raw.rfTag || "").trim().slice(0, 40);
  const rfCode = Number(raw.rfCode);
  if (!rfTag || !Number.isFinite(rfCode)) return null;
  return { id, name, kind, rfTag, rfCode };
}

app.get("/api/light-lamps", (req, res) => {
  if (!Array.isArray(state.lightLamps)) {
    state.lightLamps = DEFAULT_LIGHT_LAMPS.map(l => ({ ...l }));
    saveState();
  }
  res.json({ ok: true, lamps: state.lightLamps });
});

app.put("/api/light-lamps", (req, res) => {
  const raw = req.body?.lamps;
  if (!Array.isArray(raw)) return res.status(400).json({ ok: false, error: "Ожидается массив lamps" });
  if (raw.length > 50) return res.status(400).json({ ok: false, error: "Слишком много ламп (максимум 50)" });
  const lamps = raw.map(sanitizeLightLamp).filter(Boolean);
  if (lamps.length !== raw.length) return res.status(400).json({ ok: false, error: "Некорректная лампа в списке (нужны id, name и привязка)" });
  const ids = new Set(lamps.map(l => l.id));
  if (ids.size !== lamps.length) return res.status(400).json({ ok: false, error: "Дублируются id ламп" });
  state.lightLamps = lamps;
  saveState();
  res.json({ ok: true, lamps });
});

// ===== Привязки карточек "Водоснабжение" (общие для всех клиентов) =====
app.get("/api/water-valves", (req, res) => {
  const config = (state.waterValves && typeof state.waterValves === "object") ? state.waterValves : {};
  res.json({ ok: true, config });
});

app.put("/api/water-valves", (req, res) => {
  const cfg = req.body?.config;
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) {
    return res.status(400).json({ ok: false, error: "Ожидается объект config" });
  }
  const clean = {};
  for (const [key, value] of Object.entries(cfg)) {
    if (!value || typeof value !== "object") continue;
    clean[String(key).slice(0, 40)] = {
      friendlyName: String(value.friendlyName || "").slice(0, 80),
      label: String(value.label || "").slice(0, 60),
    };
  }
  state.waterValves = clean;
  saveState();
  res.json({ ok: true, config: state.waterValves });
});

// ===== AmneziaWG VPN control =====
const AWG_INTERFACE = process.env.POKROVKA_AWG_INTERFACE || "awg0";
const AWG_CONFIG_PATH = process.env.POKROVKA_AWG_CONFIG || "/etc/amnezia/amneziawg/awg0.conf";
const AWG_IMPL = process.env.POKROVKA_AWG_IMPL || "/usr/local/bin/amneziawg-go";

function runExecFile(command, args, options = {}) {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: options.timeout || 10000, maxBuffer: 1024 * 1024, env: options.env || process.env }, (error, stdout = "", stderr = "") => {
      resolve({
        ok: !error,
        code: error && typeof error.code !== "undefined" ? error.code : 0,
        stdout: String(stdout || "").trim(),
        stderr: String(stderr || "").trim(),
      });
    });
  });
}

// awg-quick запускает userspace-реализацию amneziawg-go через эту переменную окружения.
function awgEnv() {
  return { ...process.env, WG_QUICK_USERSPACE_IMPLEMENTATION: AWG_IMPL };
}

async function readVpnStatus() {
  const configured = fs.existsSync(AWG_CONFIG_PATH);
  const linkResult = await runExecFile("ip", ["link", "show", "dev", AWG_INTERFACE]);
  const addrResult = await runExecFile("ip", ["-4", "addr", "show", "dev", AWG_INTERFACE]);
  const showResult = await runExecFile("awg", ["show", AWG_INTERFACE], { env: awgEnv() });

  const addressMatch = addrResult.stdout.match(/inet\s+([^\s]+)/);
  const peerCount = (showResult.stdout.match(/peer:/g) || []).length;
  const linkUp = linkResult.ok;

  return {
    ok: true,
    interface: AWG_INTERFACE,
    configPath: AWG_CONFIG_PATH,
    configured,
    active: linkUp,
    linkUp,
    address: addressMatch ? addressMatch[1] : null,
    peerCount,
    message: configured ? "AmneziaWG настроен" : `Не найден конфиг ${AWG_CONFIG_PATH}`,
    diagnostics: {
      link: linkResult.stderr || linkResult.stdout,
      awg: showResult.stderr || showResult.stdout,
    },
  };
}

app.get("/api/vpn/status", async (req, res) => {
  try {
    res.json(await readVpnStatus());
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message || String(error) });
  }
});

app.post("/api/vpn/up", async (req, res) => {
  try {
    if (!fs.existsSync(AWG_CONFIG_PATH)) {
      return res.status(400).json({ ok: false, error: `Не найден конфиг ${AWG_CONFIG_PATH}` });
    }
    const result = await runExecFile("awg-quick", ["up", AWG_CONFIG_PATH], { timeout: 30000, env: awgEnv() });
    const status = await readVpnStatus();
    const ok = result.ok || status.active;
    res.status(ok ? 200 : 500).json({
      ok,
      action: "up",
      error: ok ? null : (result.stderr || result.stdout || "Не удалось поднять VPN"),
      status,
    });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message || String(error) });
  }
});

app.post("/api/vpn/down", async (req, res) => {
  try {
    const result = await runExecFile("awg-quick", ["down", AWG_CONFIG_PATH], { timeout: 30000, env: awgEnv() });
    const status = await readVpnStatus();
    const ok = result.ok || !status.active;
    res.status(ok ? 200 : 500).json({
      ok,
      action: "down",
      error: ok ? null : (result.stderr || result.stdout || "Не удалось выключить VPN"),
      status,
    });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message || String(error) });
  }
});

// ===== Прокси погоды (open-meteo) — внешние запросы идут с бэкенда, web ходит сюда =====
const WEATHER_CACHE = new Map();
const WEATHER_INFLIGHT = new Map();
function rawQuery(req) {
  const i = req.url.indexOf("?");
  return i >= 0 ? req.url.slice(i + 1) : "";
}
function fetchWeatherUpstream(key) {
  // дедуп параллельных запросов одного ключа
  if (WEATHER_INFLIGHT.has(key)) return WEATHER_INFLIGHT.get(key);
  // Тянем через curl: на этом боксе node-fetch к api.open-meteo.com периодически
  // зависает на чтении тела (особенность VPN/процесса), а curl стабильно отдаёт за ~0.6с.
  const p = new Promise((resolve, reject) => {
    execFile("curl", ["-sS", "--compressed", "--max-time", "15", "-A", "pokrovka-smarthome", key],
      { maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) return reject(new Error((stderr && String(stderr).trim()) || err.message));
        try {
          const data = JSON.parse(stdout);
          WEATHER_CACHE.set(key, { at: Date.now(), data });
          if (WEATHER_CACHE.size > 80) WEATHER_CACHE.delete(WEATHER_CACHE.keys().next().value);
          resolve(data);
        } catch (_) {
          reject(new Error("bad json from upstream"));
        }
      });
  }).finally(() => WEATHER_INFLIGHT.delete(key));
  WEATHER_INFLIGHT.set(key, p);
  return p;
}
// stale-while-revalidate: свежий кэш — сразу; устаревший — отдаём старое и обновляем в фоне;
// нет кэша — ждём ответ; при сбое апстрима отдаём последнее, что есть в кэше.
async function proxyWeather(upstreamBase, qs, ttlMs) {
  const key = `${upstreamBase}?${qs}`;
  const cached = WEATHER_CACHE.get(key);
  if (cached) {
    if (Date.now() - cached.at >= ttlMs) fetchWeatherUpstream(key).catch(() => {});
    return cached.data;
  }
  try {
    return await fetchWeatherUpstream(key);
  } catch (e) {
    const any = WEATHER_CACHE.get(key);
    if (any) return any.data;
    throw e;
  }
}

app.get("/api/weather/forecast", async (req, res) => {
  try {
    const data = await proxyWeather("https://api.open-meteo.com/v1/forecast", rawQuery(req), 3 * 60 * 1000);
    res.json(data);
  } catch (e) {
    res.status(502).json({ error: e.message || String(e) });
  }
});

app.get("/api/weather/air-quality", async (req, res) => {
  try {
    const data = await proxyWeather("https://air-quality-api.open-meteo.com/v1/air-quality", rawQuery(req), 5 * 60 * 1000);
    res.json(data);
  } catch (e) {
    res.status(502).json({ error: e.message || String(e) });
  }
});

// ===== ИК-устройства (IR remotes через Zigbee ИК-бластер, напр. Moes UFO-R11) =====
// Модель хранения: state.irRemotes = [{ id, name, blaster, icon, buttons:[{id,name,icon,code}] }]
// Бластер — это zigbee-устройство, у которого в exposes есть ir_code_to_send/learn_ir_code.

function deviceExposeProps(device) {
  const props = new Set();
  const walk = (arr) => {
    for (const e of arr || []) {
      if (!e || typeof e !== "object") continue;
      const p = e.property || e.name;
      if (p) props.add(p);
      if (Array.isArray(e.features)) walk(e.features);
      if (Array.isArray(e.exposes)) walk(e.exposes);
    }
  };
  walk(device?.definition?.exposes || []);
  return props;
}

// Список доступных ИК-бластеров (устройства, умеющие слать ИК-коды).
function listIrBlasters() {
  const z = ensureZigbeeState();
  return Object.values(z.devices || {})
    .filter((d) => d && d.type !== "Coordinator" && deviceExposeProps(d).has("ir_code_to_send"))
    .map((d) => ({
      friendlyName: d.friendlyName,
      name: d.friendlyName,
      vendor: d.definition?.vendor || null,
      model: d.definition?.model || null,
      canLearn: deviceExposeProps(d).has("learn_ir_code"),
      status: zigbeeDeviceRuntimeStatus(d),
      learnedCode: (z.values?.[d.friendlyName] || {}).learned_ir_code || null
    }));
}

function findIrRemote(id) {
  if (!Array.isArray(state.irRemotes)) state.irRemotes = [];
  return state.irRemotes.find((r) => r && r.id === id) || null;
}

function irRemotePublicView(remote) {
  const z = ensureZigbeeState();
  const dev = z.devices?.[remote.blaster];
  return {
    ...remote,
    buttons: Array.isArray(remote.buttons) ? remote.buttons : [],
    blasterOnline: dev ? zigbeeDeviceRuntimeStatus(dev) === "online" : false,
    blasterKnown: !!dev
  };
}

// Список ИК-пультов + доступные бластеры.
app.get("/api/ir/remotes", (req, res) => {
  if (!Array.isArray(state.irRemotes)) state.irRemotes = [];
  res.json({
    ok: true,
    remotes: state.irRemotes.map(irRemotePublicView),
    blasters: listIrBlasters()
  });
});

// Создать пульт.
app.post("/api/ir/remotes", (req, res) => {
  const name = String(req.body?.name || "").trim();
  const blaster = String(req.body?.blaster || "").trim();
  if (!name) return res.status(400).json({ error: "name is required" });
  if (!blaster) return res.status(400).json({ error: "blaster is required" });
  if (!Array.isArray(state.irRemotes)) state.irRemotes = [];
  const remote = {
    id: nextId("ir"),
    name,
    blaster,
    icon: String(req.body?.icon || "").trim() || "remote",
    buttons: [],
    createdAt: nowIso()
  };
  state.irRemotes.push(remote);
  saveState();
  res.json({ ok: true, remote: irRemotePublicView(remote) });
});

// Обновить пульт (имя/бластер/иконка).
app.put("/api/ir/remotes/:id", (req, res) => {
  const remote = findIrRemote(req.params.id);
  if (!remote) return res.status(404).json({ error: "remote not found" });
  if (req.body?.name != null) remote.name = String(req.body.name).trim() || remote.name;
  if (req.body?.blaster != null) remote.blaster = String(req.body.blaster).trim() || remote.blaster;
  if (req.body?.icon != null) remote.icon = String(req.body.icon).trim() || remote.icon;
  saveState();
  res.json({ ok: true, remote: irRemotePublicView(remote) });
});

// Удалить пульт.
app.delete("/api/ir/remotes/:id", (req, res) => {
  if (!Array.isArray(state.irRemotes)) state.irRemotes = [];
  const before = state.irRemotes.length;
  state.irRemotes = state.irRemotes.filter((r) => r && r.id !== req.params.id);
  if (state.irRemotes.length === before) return res.status(404).json({ error: "remote not found" });
  saveState();
  res.json({ ok: true });
});

// Добавить кнопку с готовым ИК-кодом.
app.post("/api/ir/remotes/:id/buttons", (req, res) => {
  const remote = findIrRemote(req.params.id);
  if (!remote) return res.status(404).json({ error: "remote not found" });
  const name = String(req.body?.name || "").trim();
  const code = String(req.body?.code || "").trim();
  if (!name) return res.status(400).json({ error: "name is required" });
  if (!code) return res.status(400).json({ error: "code is required" });
  if (!Array.isArray(remote.buttons)) remote.buttons = [];
  const button = {
    id: nextId("irbtn"),
    name,
    code,
    icon: String(req.body?.icon || "").trim() || "",
    createdAt: nowIso()
  };
  remote.buttons.push(button);
  saveState();
  res.json({ ok: true, button, remote: irRemotePublicView(remote) });
});

// Обновить кнопку.
app.put("/api/ir/remotes/:id/buttons/:btnId", (req, res) => {
  const remote = findIrRemote(req.params.id);
  if (!remote) return res.status(404).json({ error: "remote not found" });
  const button = (remote.buttons || []).find((b) => b && b.id === req.params.btnId);
  if (!button) return res.status(404).json({ error: "button not found" });
  if (req.body?.name != null) button.name = String(req.body.name).trim() || button.name;
  if (req.body?.code != null) button.code = String(req.body.code).trim() || button.code;
  if (req.body?.icon != null) button.icon = String(req.body.icon).trim();
  saveState();
  res.json({ ok: true, button, remote: irRemotePublicView(remote) });
});

// Удалить кнопку.
app.delete("/api/ir/remotes/:id/buttons/:btnId", (req, res) => {
  const remote = findIrRemote(req.params.id);
  if (!remote) return res.status(404).json({ error: "remote not found" });
  const before = (remote.buttons || []).length;
  remote.buttons = (remote.buttons || []).filter((b) => b && b.id !== req.params.btnId);
  if (remote.buttons.length === before) return res.status(404).json({ error: "button not found" });
  saveState();
  res.json({ ok: true, remote: irRemotePublicView(remote) });
});

// Нажать кнопку — отправить ИК-код через бластер.
app.post("/api/ir/remotes/:id/buttons/:btnId/send", async (req, res) => {
  const remote = findIrRemote(req.params.id);
  if (!remote) return res.status(404).json({ error: "remote not found" });
  const button = (remote.buttons || []).find((b) => b && b.id === req.params.btnId);
  if (!button) return res.status(404).json({ error: "button not found" });
  try {
    await zigbeePublish(`${remote.blaster}/set`, { ir_code_to_send: button.code });
    logEvent({
      type: "zigbee",
      title: `ИК: ${remote.name} → ${button.name}`,
      text: `Код отправлен через ${remote.blaster}`,
      priority: "info",
      source: `ir:${remote.id}`,
      payload: { remote: remote.id, button: button.id }
    });
    res.json({ ok: true });
  } catch (e) {
    res.status(502).json({ error: e.message || String(e) });
  }
});

// Отправить произвольный код напрямую (для теста перед сохранением кнопки).
app.post("/api/ir/send", async (req, res) => {
  const blaster = String(req.body?.blaster || "").trim();
  const code = String(req.body?.code || "").trim();
  if (!blaster) return res.status(400).json({ error: "blaster is required" });
  if (!code) return res.status(400).json({ error: "code is required" });
  try {
    await zigbeePublish(`${blaster}/set`, { ir_code_to_send: code });
    res.json({ ok: true });
  } catch (e) {
    res.status(502).json({ error: e.message || String(e) });
  }
});

// Запустить обучение: переводим бластер в режим захвата кода с пульта.
app.post("/api/ir/learn/start", async (req, res) => {
  const blaster = String(req.body?.blaster || "").trim();
  if (!blaster) return res.status(400).json({ error: "blaster is required" });
  const z = ensureZigbeeState();
  // Запоминаем последний известный код ДО обучения, чтобы отличить новый.
  const prev = (z.values?.[blaster] || {}).learned_ir_code || null;
  state._irLearn = state._irLearn || {};
  state._irLearn[blaster] = { startedAt: nowIso(), prevCode: prev };
  try {
    await zigbeePublish(`${blaster}/set`, { learn_ir_code: "ON" });
    res.json({ ok: true });
  } catch (e) {
    res.status(502).json({ error: e.message || String(e) });
  }
});

// Опрос результата обучения: новый learned_ir_code, появившийся после старта.
app.get("/api/ir/learn/result", (req, res) => {
  const blaster = String(req.query?.blaster || "").trim();
  if (!blaster) return res.status(400).json({ error: "blaster is required" });
  const z = ensureZigbeeState();
  const current = (z.values?.[blaster] || {}).learned_ir_code || null;
  const session = (state._irLearn || {})[blaster] || null;
  const ready = !!(current && session && current !== session.prevCode);
  res.json({
    ok: true,
    learning: !!session,
    ready,
    code: ready ? current : null
  });
});

// =====================================================================
// Интеграция с Яндекс Алисой — провайдер «Умный дом» (Smart Home API)
// Документация протокола: yandex.ru/dev/dialogs/smart-home
// OAuth 2.0 (привязка аккаунта) + 4 эндпоинта устройств под /alice/v1.0.
// Каждое устройство приводится к тем же действиям, что и кнопка в UI.
// =====================================================================
const crypto = require("crypto");

const ALICE = {
  clientId: process.env.ALICE_CLIENT_ID || "",
  clientSecret: process.env.ALICE_CLIENT_SECRET || "",
  password: process.env.ALICE_PASSWORD || "",
  userId: process.env.ALICE_USER_ID || "home"
};
const aliceConfigured = () => !!(ALICE.clientId && ALICE.clientSecret && ALICE.password);
const aliceCodes = new Map(); // authorization code -> { redirectUri, exp } (короткоживущие, в памяти)
const aliceRandom = (n = 32) => crypto.randomBytes(n).toString("hex");
const aliceReqId = (req) => req.headers["x-request-id"] || aliceRandom(8);
function aliceBearer(req) {
  const m = String(req.headers.authorization || "").match(/^Bearer\s+(.+)$/i);
  return m ? m[1] : null;
}
function aliceAuthed(req) {
  const t = aliceBearer(req);
  return !!t && state.aliceAuth && t === state.aliceAuth.accessToken;
}

// ---- Описания устройств (статическая часть) ----
const ALICE_LAMPS = [
  { id: "relay:prihozhaya", tag: "prihozhaya", code: 11868689, name: "Свет в прихожей", room: "Прихожая" },
  { id: "relay:holl", tag: "holl", code: 11868689, name: "Свет в зале", room: "Зал" },
  { id: "relay:kitchen", tag: "kitchen", code: 11868689, name: "Свет на кухне", room: "Кухня" },
  { id: "relay:bath", tag: "bath", code: 11868689, name: "Свет в ванной", room: "Ванная" },
  { id: "relay:garderob", tag: "garderob", code: 11868692, name: "Свет в гардеробной", room: "Гардероб" }
];
const ALICE_BLINDS = [
  { id: "blind:kitchen", zone: "kitchen", name: "Шторы на кухне", room: "Кухня" },
  { id: "blind:holl", zone: "holl", name: "Шторы в зале", room: "Зал" },
  { id: "blind:room", zone: "room", name: "Шторы в комнате", room: "Комната" }
];
const ALICE_FLOOR = [
  { id: "floor:living", key: "living", name: "Тёплый пол в гостиной", room: "Прихожая" },
  { id: "floor:bath", key: "bath", name: "Тёплый пол в ванной", room: "Ванная" }
];
const ALICE_VALVE_LABELS = {
  "bath-hot": "Горячая вода в ванной", "bath-cold": "Холодная вода в ванной",
  "wardrobe-hot": "Горячая вода в гардеробной", "wardrobe-cold": "Холодная вода в гардеробной"
};

const capOnOff = (retrievable = true) => ({ type: "devices.capabilities.on_off", retrievable, reportable: false });
const capRange = (instance, unit, min, max, retrievable = true) => ({
  type: "devices.capabilities.range", retrievable, reportable: false,
  parameters: { instance, unit, range: { min, max, precision: 1 } }
});

// Полный список устройств для discovery (динамика: краны/ИК/сценарии).
function aliceBuildDevices() {
  const devices = [];

  for (const l of ALICE_LAMPS) {
    devices.push({ id: l.id, name: l.name, room: l.room, type: "devices.types.light",
      capabilities: [capOnOff()], device_info: { manufacturer: "Pokrovka", model: "relay" } });
  }

  devices.push({
    id: "led:strip", name: "Подсветка", type: "devices.types.light",
    capabilities: [
      capOnOff(),
      capRange("brightness", "unit.percent", 0, 100),
      { type: "devices.capabilities.color_setting", retrievable: false, reportable: false, parameters: { color_model: "rgb" } }
    ],
    device_info: { manufacturer: "Pokrovka", model: "led-strip" }
  });

  for (const b of ALICE_BLINDS) {
    devices.push({ id: b.id, name: b.name, room: b.room, type: "devices.types.openable.curtain",
      capabilities: [capOnOff(), capRange("open", "unit.percent", 0, 100)],
      device_info: { manufacturer: "Pokrovka", model: "blinds" } });
  }

  for (const f of ALICE_FLOOR) {
    devices.push({ id: f.id, name: f.name, room: f.room, type: "devices.types.thermostat",
      capabilities: [capOnOff(), capRange("temperature", "unit.temperature.celsius", 15, 35)],
      device_info: { manufacturer: "Pokrovka", model: "floor-heating" } });
  }

  const valves = (state.waterValves && typeof state.waterValves === "object") ? state.waterValves : {};
  for (const [slot, cfg] of Object.entries(valves)) {
    if (!cfg || !cfg.friendlyName) continue;
    devices.push({ id: `valve:${slot}`, name: cfg.label || ALICE_VALVE_LABELS[slot] || `Кран ${slot}`,
      type: "devices.types.openable", capabilities: [capOnOff()],
      device_info: { manufacturer: "Pokrovka", model: "water-valve" } });
  }

  for (const remote of (Array.isArray(state.irRemotes) ? state.irRemotes : [])) {
    for (const btn of (remote.buttons || [])) {
      devices.push({ id: `ir:${remote.id}:${btn.id}`, name: `${remote.name}: ${btn.name}`,
        type: "devices.types.other", capabilities: [capOnOff(false)],
        device_info: { manufacturer: "Pokrovka", model: "ir-button" } });
    }
  }

  for (const sc of ((state.scenarios && Array.isArray(state.scenarios.items)) ? state.scenarios.items : [])) {
    devices.push({ id: `scene:${sc.id}`, name: `Сценарий: ${sc.name}`,
      type: "devices.types.other", capabilities: [capOnOff()],
      device_info: { manufacturer: "Pokrovka", model: "scenario" } });
  }

  return devices;
}

const stOnOff = (value) => ({ type: "devices.capabilities.on_off", state: { instance: "on", value: !!value } });
const stRange = (instance, value) => ({ type: "devices.capabilities.range", state: { instance, value } });
// Текущее состояние одного устройства (capabilities) для query.
function aliceDeviceState(id) {
  const caps = [];
  if (id.startsWith("relay:")) {
    const l = ALICE_LAMPS.find(x => x.id === id);
    caps.push(stOnOff(l && state.relays && state.relays[l.tag]));
  } else if (id === "led:strip") {
    caps.push(stOnOff(state.light && state.light.effect && state.light.effect !== "off"));
    caps.push(stRange("brightness", (state.light && typeof state.light.brightness === "number") ? state.light.brightness : 0));
  } else if (id.startsWith("blind:")) {
    const b = ALICE_BLINDS.find(x => x.id === id);
    const pos = (b && state.blinds && typeof state.blinds[b.zone] === "number") ? state.blinds[b.zone] : 0;
    const open = 100 - pos; // у нас 0=открыто,100=закрыто → у Яндекса open%: 100=открыто
    caps.push(stOnOff(open > 0));
    caps.push(stRange("open", open));
  } else if (id.startsWith("floor:")) {
    const f = ALICE_FLOOR.find(x => x.id === id);
    const cur = (f && state.floor && state.floor[f.key]) || { on: false, temp: 20 };
    caps.push(stOnOff(cur.on));
    caps.push(stRange("temperature", typeof cur.temp === "number" ? cur.temp : 20));
  } else if (id.startsWith("valve:")) {
    const slot = id.slice("valve:".length);
    const fn = ((state.waterValves || {})[slot] || {}).friendlyName;
    const position = fn && valveStatus(fn).position;
    if (!position) return null;
    caps.push(stOnOff(position === "open"));
  } else if (id.startsWith("scene:")) {
    const sid = id.slice("scene:".length);
    caps.push(stOnOff(state.scenarios && state.scenarios.activeScenarioId === sid));
  }
  return caps;
}

// Выполнение одной capability. Возвращает action_result.
async function aliceExecCapability(id, cap) {
  const inst = cap.state && cap.state.instance;
  const val = cap.state && cap.state.value;
  const rel = !!(cap.state && cap.state.relative);

  if (id.startsWith("relay:")) {
    const l = ALICE_LAMPS.find(x => x.id === id);
    const want = !!val;
    if (!!(state.relays && state.relays[l.tag]) !== want) {
      const resp = await sendToArduino(`relay?code=${l.code}`);
      if (resp === null) throw new Error("arduino");
      state.relays = state.relays || {}; state.relays[l.tag] = want;
    }
    return { instance: "on" };
  }

  if (id === "led:strip") {
    if (cap.type === "devices.capabilities.on_off") {
      const eff = val ? "on" : "off";
      if ((await sendToArduino(eff)) === null) throw new Error("arduino");
      state.light.effect = eff;
      return { instance: "on" };
    }
    if (cap.type === "devices.capabilities.range" && inst === "brightness") {
      let b = rel ? (Number(state.light.brightness) || 0) + Number(val) : Number(val);
      b = Math.max(0, Math.min(100, Math.round(b)));
      if ((await sendToArduino(`brightness?val=${b}`)) === null) throw new Error("arduino");
      state.light.brightness = b;
      return { instance: "brightness" };
    }
    if (cap.type === "devices.capabilities.color_setting") {
      const n = Number(val) || 0;
      const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
      if ((await sendToArduino(`color?r=${r}&g=${g}&b=${b}`)) === null) throw new Error("arduino");
      state.light.rgb = { r, g, b };
      return { instance: "rgb" };
    }
  }

  if (id.startsWith("blind:")) {
    const bl = ALICE_BLINDS.find(x => x.id === id);
    state.blinds = state.blinds || {};
    if (cap.type === "devices.capabilities.on_off") {
      state.blinds[bl.zone] = val ? 0 : 100; // вкл = открыть
      return { instance: "on" };
    }
    if (cap.type === "devices.capabilities.range" && inst === "open") {
      const curOpen = 100 - (Number(state.blinds[bl.zone]) || 0);
      let open = rel ? curOpen + Number(val) : Number(val);
      open = Math.max(0, Math.min(100, Math.round(open)));
      state.blinds[bl.zone] = 100 - open;
      return { instance: "open" };
    }
  }

  if (id.startsWith("floor:")) {
    const f = ALICE_FLOOR.find(x => x.id === id);
    state.floor[f.key] = state.floor[f.key] || { on: false, temp: 20 };
    const cur = state.floor[f.key];
    if (cap.type === "devices.capabilities.on_off") {
      state.floor[f.key] = { on: !!val, temp: cur.temp };
      return { instance: "on" };
    }
    if (cap.type === "devices.capabilities.range" && inst === "temperature") {
      let t = rel ? (Number(cur.temp) || 20) + Number(val) : Number(val);
      t = Math.max(15, Math.min(35, Math.round(t)));
      state.floor[f.key] = { on: cur.on, temp: t };
      return { instance: "temperature" };
    }
  }

  if (id.startsWith("valve:")) {
    const slot = id.slice("valve:".length);
    const fn = ((state.waterValves || {})[slot] || {}).friendlyName;
    if (!fn) throw new Error("not linked");
    const v = resolveTargetStateValues(fn);
    await setValve(fn, val ? v.on : v.off);
    return { instance: "on" };
  }

  if (id.startsWith("ir:")) {
    const [, remoteId, btnId] = id.split(":");
    const remote = (state.irRemotes || []).find(r => r.id === remoteId);
    const btn = remote && (remote.buttons || []).find(b => b.id === btnId);
    if (!remote || !btn) throw new Error("ir not found");
    if (val) await zigbeePublish(`${remote.blaster}/set`, { ir_code_to_send: btn.code });
    return { instance: "on" };
  }

  if (id.startsWith("scene:")) {
    const sid = id.slice("scene:".length);
    if (val) {
      const sc = await applyScenario(sid, "alice");
      if (!sc?.ok) throw new Error("scenario not completed");
    }
    return { instance: "on" };
  }

  throw new Error("unknown device");
}

// ---- OAuth 2.0 (привязка аккаунта Яндекса) ----
function aliceLoginPage({ redirectUri, stateParam, error }) {
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Покровка · вход для Алисы</title>
<style>body{margin:0;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#0f1120;color:#e8eaf2;display:flex;min-height:100vh;align-items:center;justify-content:center}
.card{width:340px;background:#171a2c;border:1px solid #2a2b46;border-radius:18px;padding:26px}
h1{font-size:18px;margin:0 0 4px}p{color:#8b8fa7;font-size:13px;margin:0 0 18px}
input{width:100%;box-sizing:border-box;background:#0f1120;border:1px solid #2a2b46;border-radius:12px;padding:12px;color:#e8eaf2;font-size:15px;outline:none}
input:focus{border-color:#3b82f6}button{width:100%;margin-top:14px;background:#2563eb;border:0;border-radius:12px;padding:12px;color:#fff;font-size:15px;font-weight:600;cursor:pointer}
button:hover{background:#3b82f6}.err{color:#f87171;font-size:13px;margin-top:10px}.logo{font-size:26px;margin-bottom:8px}</style></head>
<body><form class="card" method="post" action="/alice/oauth/authorize">
<div class="logo">🏠</div><h1>Покровка · Умный дом</h1>
<p>Введите пароль дома, чтобы привязать навык Алисы.</p>
<input type="password" name="password" placeholder="Пароль дома" autofocus autocomplete="current-password">
<input type="hidden" name="redirect_uri" value="${String(redirectUri || "").replace(/"/g, "&quot;")}">
<input type="hidden" name="state" value="${String(stateParam || "").replace(/"/g, "&quot;")}">
<button type="submit">Привязать</button>
${error ? `<div class="err">${error}</div>` : ""}
</form></body></html>`;
}

// Constant-time сравнение секретов (против тайминг-атак).
function safeEqual(a, b) {
  const ba = Buffer.from(String(a ?? ""), "utf8");
  const bb = Buffer.from(String(b ?? ""), "utf8");
  if (ba.length !== bb.length) return false;
  try { return crypto.timingSafeEqual(ba, bb); } catch (_) { return false; }
}

// Простой in-memory лимитер попыток входа Алисы (без внешних зависимостей).
// За прокси req.ip = адрес прокси, поэтому бакет фактически глобальный — но он и
// нужен лишь чтобы сбить брутфорс пароля (МАХ попыток в окне на всех вместе).
const aliceLoginHits = new Map();
function aliceLoginRateLimited(req) {
  const ip = req.ip || req.connection?.remoteAddress || "unknown";
  const now = Date.now();
  const WINDOW = 10 * 60 * 1000;
  const MAX = 10;
  let rec = aliceLoginHits.get(ip);
  if (!rec || rec.resetAt < now) { rec = { count: 0, resetAt: now + WINDOW }; aliceLoginHits.set(ip, rec); }
  rec.count += 1;
  return rec.count > MAX;
}

app.get("/alice/oauth/authorize", (req, res) => {
  if (!aliceConfigured()) return res.status(503).send("Alice integration is not configured");
  if (!safeEqual(req.query.client_id, ALICE.clientId)) return res.status(400).send("invalid client_id");
  res.set("Content-Type", "text/html; charset=utf-8");
  res.send(aliceLoginPage({ redirectUri: req.query.redirect_uri, stateParam: req.query.state }));
});

app.post("/alice/oauth/authorize", (req, res) => {
  if (!aliceConfigured()) return res.status(503).send("Alice integration is not configured");
  const { password, redirect_uri, state: stateParam } = req.body || {};
  if (aliceLoginRateLimited(req)) {
    res.set("Content-Type", "text/html; charset=utf-8");
    return res.status(429).send(aliceLoginPage({ redirectUri: redirect_uri, stateParam, error: "Слишком много попыток, подождите" }));
  }
  if (!safeEqual(password, ALICE.password)) {
    res.set("Content-Type", "text/html; charset=utf-8");
    return res.status(401).send(aliceLoginPage({ redirectUri: redirect_uri, stateParam, error: "Неверный пароль" }));
  }
  const code = aliceRandom(24);
  aliceCodes.set(code, { redirectUri: redirect_uri, exp: Date.now() + 10 * 60 * 1000 });
  const sep = String(redirect_uri).includes("?") ? "&" : "?";
  res.redirect(302, `${redirect_uri}${sep}code=${encodeURIComponent(code)}&state=${encodeURIComponent(stateParam || "")}`);
});

app.post("/alice/oauth/token", (req, res) => {
  if (!aliceConfigured()) return res.status(503).json({ error: "not_configured" });
  const b = req.body || {};
  if (!safeEqual(b.client_id, ALICE.clientId) || !safeEqual(b.client_secret, ALICE.clientSecret)) {
    return res.status(401).json({ error: "invalid_client" });
  }
  if (b.grant_type === "authorization_code") {
    const rec = aliceCodes.get(b.code);
    if (!rec || rec.exp < Date.now()) return res.status(400).json({ error: "invalid_grant" });
    aliceCodes.delete(b.code);
  } else if (b.grant_type === "refresh_token") {
    if (!b.refresh_token || !state.aliceAuth?.refreshToken || !safeEqual(b.refresh_token, state.aliceAuth.refreshToken)) {
      return res.status(400).json({ error: "invalid_grant" });
    }
  } else {
    return res.status(400).json({ error: "unsupported_grant_type" });
  }
  const accessToken = aliceRandom(32);
  const refreshToken = aliceRandom(32);
  state.aliceAuth = { accessToken, refreshToken };
  saveState();
  res.json({ access_token: accessToken, token_type: "bearer", expires_in: 31536000, refresh_token: refreshToken });
});

// ---- Smart Home API ----
app.head("/alice/v1.0", (req, res) => res.status(200).end());
app.get("/alice/v1.0", (req, res) => res.json({ ok: true }));

app.post("/alice/v1.0/user/unlink", (req, res) => {
  if (aliceAuthed(req)) { state.aliceAuth = { accessToken: null, refreshToken: null }; saveState(); }
  res.json({ request_id: aliceReqId(req) });
});

app.get("/alice/v1.0/user/devices", (req, res) => {
  if (!aliceAuthed(req)) return res.status(401).json({ request_id: aliceReqId(req) });
  res.json({ request_id: aliceReqId(req), payload: { user_id: ALICE.userId, devices: aliceBuildDevices() } });
});

app.post("/alice/v1.0/user/devices/query", (req, res) => {
  if (!aliceAuthed(req)) return res.status(401).json({ request_id: aliceReqId(req) });
  const asked = ((req.body && req.body.devices) || []);
  const devices = asked.map(d => {
    const capabilities = aliceDeviceState(d.id);
    return capabilities === null ? {id:d.id, error_code:"DEVICE_UNREACHABLE"} : {id:d.id,capabilities};
  });
  res.json({ request_id: aliceReqId(req), payload: { devices } });
});

app.post("/alice/v1.0/user/devices/action", async (req, res) => {
  if (!aliceAuthed(req)) return res.status(401).json({ request_id: aliceReqId(req) });
  const asked = ((req.body && req.body.payload && req.body.payload.devices) || []);
  const devices = [];
  for (const d of asked) {
    const caps = [];
    for (const cap of (d.capabilities || [])) {
      try {
        const r = await aliceExecCapability(d.id, cap);
        caps.push({ type: cap.type, state: { instance: r.instance, action_result: { status: "DONE" } } });
      } catch (e) {
        const inst = (cap.state && cap.state.instance) || "on";
        caps.push({ type: cap.type, state: { instance: inst, action_result: { status: "ERROR", error_code: "DEVICE_UNREACHABLE" } } });
      }
    }
    devices.push({ id: d.id, capabilities: caps });
  }
  saveState();
  res.json({ request_id: aliceReqId(req), payload: { devices } });
});

app.get("/api/health", (req, res) => res.json({ ok: true }));

app.listen(PORT, HOST, () => {
  console.log(`API started on http://${HOST}:${PORT}`);
});
