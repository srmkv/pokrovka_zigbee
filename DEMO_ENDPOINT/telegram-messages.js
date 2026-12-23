"use strict";

// Only text formatting lives here. Delivery settings and subscriptions stay in server.js.
const clock = new Intl.DateTimeFormat("ru-RU", {
  timeZone: "Europe/Moscow",
  day: "numeric",
  month: "long",
  hour: "2-digit",
  minute: "2-digit",
});

function escapeHtml(value) {
  return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function line(value, limit = 100) {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, limit);
}

function message(icon, title, body, at = Date.now()) {
  const date = new Date(at);
  const time = clock.format(Number.isFinite(date.getTime()) ? date : new Date());
  const head = icon + " <b>" + escapeHtml(line(title, 180)) + "</b>";
  // Never cut an HTML entity or a Telegram formatting tag in half.
  const parts = [head];
  for (const paragraph of body.filter(Boolean)) {
    const next = escapeHtml(line(paragraph, 350));
    if (parts.join("\n").length + next.length > 3800) {
      parts.push("Остальные действия можно посмотреть в панели дома.");
      break;
    }
    parts.push(next);
  }
  return parts.join("\n") + "\n\n" + time + " МСК";
}

const models = {
  TS0205: "Датчик дыма",
  TS1201: "ИК-пульт",
  TS0044: "Кнопка с четырьмя клавишами",
  "lumi.sensor_switch": "Беспроводная кнопка",
  TS0011: "Реле",
  "GL-C-007P": "Контроллер подсветки",
};
const locations = { bath: "Ванная", wardrobe: "Гардеробная" };
function deviceInfo(state, id) {
  const dev = state.zigbee?.devices?.[id] || {};
  const alias = line(state.zigbeeLabels?.[id]);
  const valve = Object.entries(state.waterValves || {}).find(([, v]) => v?.friendlyName === id);
  if (valve) {
    const [slot, config] = valve;
    const [place, supply] = slot.split("-");
    const label = line(config.label);
    const kind = label || (supply === "hot" ? "Горячая" : supply === "cold" ? "Холодная" : "");
    const name = /^горячая( вода)?$/i.test(kind)
      ? "Кран горячей воды"
      : /^холодная( вода)?$/i.test(kind)
        ? "Кран холодной воды"
        : /^кран( |$)/i.test(kind)
          ? kind
          : kind
            ? "Кран «" + kind + "»"
            : "Кран";
    return { name, room: locations[place] || alias, type: "valve" };
  }
  const lamp = state.lightLamps?.find((l) => l.kind === "zigbee" && l.friendlyName === id);
  if (lamp) return { name: "Свет", room: alias || line(lamp.name), type: "light" };
  const exposed = dev.definition?.exposes || [];
  const type =
    dev.modelId === "TS0205" || exposed.some((x) => x.property === "smoke")
      ? "smoke"
      : exposed.some((x) => x.property === "water_leak")
        ? "leak"
        : "device";
  const model =
    (exposed.some((x) => x.property === "occupancy") ? "Датчик движения" : models[dev.modelId]) ||
    (type === "leak"
      ? "Датчик протечки"
      : type === "smoke"
        ? "Датчик дыма"
        : /valve/i.test(dev.definition?.description || "")
          ? "Кран"
          : "");
  const custom = alias || (/^(0x[0-9a-f]+|zigbee:)/i.test(id) ? "" : line(id));
  return { name: model || custom || "Устройство Zigbee", room: model && custom !== model ? custom : "", type };
}

function location(name, room) {
  return room && room.toLowerCase() !== name.toLowerCase() ? room + " · " + name : name;
}

function availability(note, state, getValveStatus) {
  const { deviceId, status } = note.payload;
  const zigbee = deviceId.startsWith("zigbee:");
  const id = zigbee ? deviceId.slice(7) : deviceId;
  const sensor = state.sensorRegistry?.find((s) => s.deviceId === deviceId);
  const d = zigbee
    ? deviceInfo(state, id)
    : {
        name: line(sensor?.name || state.devices?.[deviceId]?.name) || "Датчик",
        room: line(sensor?.location),
        type: sensor?.type,
      };
  const title =
    d.type === "light"
      ? location("Реле света", d.room)
      : !zigbee && d.type === "leak" && !/датчик/i.test(d.name)
        ? location("Датчик протечки", location(d.name, d.room))
        : location(d.name, d.room);
  if (status === "online") {
    const position = d.type === "valve" && getValveStatus?.(id)?.position;
    const text =
      d.type !== "valve"
        ? ""
        : position === "open"
          ? "По данным привода, кран открыт."
          : position === "closed"
            ? "По данным привода, кран закрыт."
            : "Положение крана пока неизвестно.";
    return message("✅", title + " снова на связи", [text], note.createdAt);
  }
  const text =
    d.type === "valve"
      ? "Положение крана неизвестно. Проверьте его на месте."
      : d.type === "smoke"
        ? "Система не получает сигналы о дыме от этого датчика."
        : d.type === "leak"
          ? "Система не получает данные о протечках от этого датчика."
          : d.type === "light"
            ? "Не удаётся определить, включён ли свет."
            : "Проверьте питание устройства и его подключение.";
  return message("⚠️", title + " не отвечает", [text], note.createdAt);
}

function leakNotice(note, state) {
  const rule =
    note.source === "rule:washing-machine-leak-critical" || note.source === "rule:washing-machine-leak-resolved";
  const sensor = state.sensorRegistry?.find((s) =>
    rule ? s.legacyKey === "washingMachineSensor" : s.id === note.payload?.sensorId,
  );
  const name = line(sensor?.name) || (rule ? "Стиральная машина" : "Датчик протечки");
  const place = location(name, line(sensor?.location));
  const dry = note.payload?.reading === "dry" || note.source === "rule:washing-machine-leak-resolved";
  const maintenance = note.payload?.maintenanceActive;
  if (dry) return message("✅", "Датчик больше не обнаруживает воду", [place], note.createdAt);
  return message(
    maintenance ? "ℹ️" : "🚨",
    "Датчик обнаружил воду",
    [place, maintenance ? "Датчик в режиме обслуживания." : "Проверьте место протечки и положение кранов."],
    note.createdAt,
  );
}

function scenarioNotice(run, source, at) {
  const failures = run.steps.filter((s) => s.status === "failed");
  const confirmed = run.steps.filter((s) => s.status === "confirmed");
  const sent = run.steps.filter((s) => s.status === "sent");
  const saved = run.steps.filter((s) => s.status === "saved");
  const title = "Сценарий «" + line(run.name) + "»";
  const result = !run.steps.length
    ? "нет действий"
    : failures.length === run.steps.length
      ? "не выполнен"
      : failures.length
        ? "выполнен частично"
        : confirmed.length === run.steps.length
          ? "выполнен"
          : "запущен без полного подтверждения";
  const lines = [];
  for (const s of [...failures, ...confirmed, ...sent, ...saved]) {
    const detail = s.detail
      .replace("Нет ответа Arduino", "контроллер освещения не ответил")
      .replace("Arduino принял команду · RF без обратной связи", "команда отправлена, состояние ламп неизвестно")
      .replace("Команда принята Arduino", "контроллер принял команду")
      .replace("Без команды · совпадает с сохранённым значением", "без изменений по данным панели")
      .replace(" · без подтверждения", ", устройство не подтвердило результат");
    const icon = { failed: "❌", confirmed: "✅", sent: "↗", saved: "•" }[s.status];
    const action = s.name
      .replace(/ · Горячая$/, " · кран горячей воды")
      .replace(/ · Холодная$/, " · кран холодной воды");
    lines.push(icon + " " + action + " — " + detail);
  }
  if (source === "alice") lines.push("Запуск через Алису.");
  return message(
    failures.length ? "⚠️" : confirmed.length && confirmed.length === run.steps.length ? "✅" : "ℹ️",
    title + " " + result,
    lines,
    at,
  );
}

function notification(note, state, getValveStatus) {
  const payload = note.payload || {};
  if (payload.scenarioId && state.scenarios?.lastRun?.id === payload.scenarioId) {
    return scenarioNotice(state.scenarios.lastRun, note.source, note.createdAt);
  }
  if (
    typeof payload.deviceId === "string" &&
    ["online", "offline"].includes(payload.status) &&
    note.source === payload.deviceId
  ) {
    return availability(note, state, getValveStatus);
  }
  if (
    ["leak", "dry"].includes(payload.reading) ||
    (typeof note.source === "string" && note.source.startsWith("rule:washing-machine-leak-"))
  )
    return leakNotice(note, state);
  if (
    typeof note.source === "string" &&
    note.source.startsWith("zigbee:") &&
    [true, "true"].includes(payload.water_leak)
  ) {
    const { name, room } = deviceInfo(state, note.source.slice(7));
    return message(
      "🚨",
      "Датчик обнаружил воду",
      [location(name, room), "Проверьте место протечки и положение кранов."],
      note.createdAt,
    );
  }
  return message(
    note.priority === "critical" ? "🚨" : note.priority === "warning" ? "⚠️" : "ℹ️",
    note.title || "Умный дом",
    [note.text],
    note.createdAt,
  );
}

const binary = {
  contact: ["Датчик сообщает об открытии", "Датчик сообщает о закрытии"],
  water_leak: ["Датчик больше не обнаруживает воду", "Датчик обнаружил воду"],
  smoke: ["Датчик больше не обнаруживает дым", "Датчик обнаружил дым"],
  gas: ["Датчик больше не обнаруживает газ", "Датчик обнаружил газ"],
  carbon_monoxide: ["Датчик больше не обнаруживает угарный газ", "Датчик обнаружил угарный газ"],
  occupancy: ["Движение прекратилось", "Обнаружено движение"],
  presence: ["Присутствие больше не определяется", "Обнаружено присутствие"],
  tamper: ["Датчик больше не сообщает о вскрытии", "Датчик сообщает о вскрытии корпуса"],
  vibration: ["Вибрация прекратилась", "Обнаружена вибрация"],
  alarm: ["Сигнал тревоги прекратился", "Сработала тревога"],
};
function describe(key, value, device) {
  const v = String(value).toLowerCase();
  const on = ["1", "true", "on", "open", "opened"].includes(v);
  const off = ["0", "false", "off", "close", "closed"].includes(v);
  if (key === "state" && (on || off)) {
    if (device.type === "valve") return on ? "Кран открылся" : "Кран закрылся";
    if (device.type === "light") return on ? "Свет включился" : "Свет выключился";
    if (["open", "opened", "close", "closed"].includes(v)) return on ? "Открыто" : "Закрыто";
    return on ? "Устройство включилось" : "Устройство выключилось";
  }
  if (Object.hasOwn(binary, key) && (on || off)) return binary[key][on ? 1 : 0];
  if (key === "action" || key === "click") {
    const match = /^(?:(\d+)_)?(single|double|triple|hold|release|long|long_release)$/.exec(v);
    if (!match) return "Нажата кнопка";
    const action = {
      single: "Одно нажатие",
      double: "Двойное нажатие",
      triple: "Тройное нажатие",
      hold: "Удержание",
      long: "Долгое нажатие",
      release: "Кнопку отпустили",
      long_release: "Кнопку отпустили",
    }[match[2]];
    return match[1] ? "Клавиша " + match[1] + " · " + action : action;
  }
  if (key === "lock_state")
    return v === "locked" ? "Замок закрыт" : v === "unlocked" ? "Замок открыт" : "Изменилось состояние замка";
  if (key === "brightness" && Number.isFinite(value)) return "Яркость изменилась";
  if (["color", "color_temp", "color_mode"].includes(key)) return "Изменился цвет освещения";
  if (key === "power_on_behavior" || key === "power_outage_memory")
    return "Изменилось поведение устройства при восстановлении питания";
  if (key === "indicator_mode") return "Изменился режим светового индикатора";
  if (key === "sensitivity") return "Изменилась чувствительность датчика";
  if (key === "keep_time") return "Изменилось время сброса сигнала о движении";
  if (key === "illuminance_interval") return "Изменился интервал измерения освещённости";
  if (key === "learned_ir_code") return "Пульт получил новый ИК-код";
  if (key === "effect") return "Изменился режим подсветки";
  return null;
}

function zigbee(state, id, changes, at) {
  const device = deviceInfo(state, id);
  const actions = new Set();
  let emergency = false;
  for (const [key, value] of changes) {
    const text = describe(key, value, device);
    if (text) actions.add(text);
    if (
      ["smoke", "water_leak", "gas", "carbon_monoxide", "alarm"].includes(key) &&
      ["1", "true", "on"].includes(String(value).toLowerCase())
    )
      emergency = true;
  }
  const subject = location(device.name, device.room);
  if (device.type === "valve" && (actions.has("Кран открылся") || actions.has("Кран закрылся"))) {
    const opened = actions.delete("Кран открылся");
    actions.delete("Кран закрылся");
    return message("💧", subject + (opened ? " открыт" : " закрыт"), ["По данным привода.", ...actions], at);
  }
  return message(
    emergency ? "🚨" : "🔔",
    subject,
    actions.size ? [...actions] : ["Изменились параметры устройства. Подробности доступны в панели дома."],
    at,
  );
}

module.exports = {
  notification,
  zigbee,
  testMessage: () => message("✅", "Проверка уведомлений", ["Умный дом подключён к Telegram."]),
};
