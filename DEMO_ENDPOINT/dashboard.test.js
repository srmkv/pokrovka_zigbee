// Run with node --test dashboard.test.js. No network, actual state, devices or credentials.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { EventEmitter } = require("node:events");
const source = fs.readFileSync(path.join(__dirname, "server.js"), "utf8");

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pokrovka-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const mqtt = new EventEmitter();
  mqtt.connected = true;
  const published = [];
  const messages = [];
  mqtt.publish = (topic, body, options, cb) => {
    published.push([topic, body]);
    cb();
  };
  mqtt.subscribe = (topic, cb) => cb();
  const routes = new Map();
  const app = { use() {}, listen() {} };
  for (const key of ["get", "post", "put", "delete", "patch", "head"])
    app[key] = (p, fn) => routes.set(key + p, fn);
  const express = Object.assign(() => app, { json() {}, urlencoded() {} });
  const ctx = vm.createContext({
    __dirname: dir,
    Buffer,
    URL,
    URLSearchParams,
    console: { log() {}, warn() {}, error() {} },
    process: { pid: process.pid, env: {}, getuid: process.getuid },
    setInterval() {},
    setTimeout: (fn, delay) => setTimeout(fn, Math.min(50, delay)),
    clearTimeout,
    require(key) {
      if (key === "node-fetch")
        return async (url, options) => {
          if (url.startsWith("https://api.telegram.org/")) {
            messages.push(JSON.parse(options.body));
            return { ok: true, json: async () => ({ ok: true }) };
          }
          throw Error("offline");
        };
      if (key === "express") return express;
      if (key === "mqtt") return { connect: () => mqtt };
      if (key === "cors") return () => {};
      if (key === "child_process" || key === "dns") return {};
      return require(key);
    },
  });
  fs.writeFileSync(path.join(dir, "sensors.json"), "[]");
  vm.runInContext(source, ctx);
  const state = vm.runInContext("state", ctx);
  const send = (topic, msg, retain = false) =>
    mqtt.emit("message", "zigbee2mqtt/" + topic, Buffer.from(JSON.stringify(msg)), { retain });
  mqtt.emit("connect");
  send("bridge/state", { state: "online" }, true);
  send(
    "bridge/devices",
    [
      { friendly_name: "v", type: "Router", model_id: "TS0001" },
      { friendly_name: "p", type: "EndDevice", model_id: "TS0205" },
    ],
    true,
  );
  send("v/availability", { state: "online" }, true);
  send("p/availability", { state: "offline" }, true);
  return { state, send, published, ctx, routes, messages };
}

test("no dry reading without a recent report, and reset alone cannot clear a leak", (t) => {
  const { ctx, state } = setup(t);
  const sensor = { id: "test", name: "Тест", deviceId: "sensor1", isActive: true };
  state.sensorRegistry = [sensor];
  state.sensorStates.test = { status: "dry", lastSeenAt: null };
  assert.equal(ctx.summarizeHomeState().sensorsUnknown, 1);
  assert.equal(ctx.resetRegisteredSensor(sensor).lastSeenAt, null);
  ctx.applySensorState(sensor, "dry");
  assert.equal(ctx.getSensorComputedState(sensor).status, "dry");
  state.sensorStates.test.lastSeenAt = "2000-01-01T00:00:00Z";
  assert.equal(ctx.getSensorComputedState(sensor).status, "unknown");
  ctx.applySensorState(sensor, "leak");
  assert.equal(ctx.resetRegisteredSensor(sensor).status, "leak");
  assert.equal(ctx.summarizeHomeState().activeLeaks, 1);
});
test("availability is authoritative and retained states never run device links", (t) => {
  const { ctx, state, send, published } = setup(t);
  send("p", { action: "single", smoke: true }, true);
  assert.equal(ctx.summarizeHomeState().safety.alarms.length, 1);
  assert.equal(ctx.summarizeHomeState().onlineDevices, 1);
  assert.equal(ctx.zigbeeStatusResponse().onlineDevices, 1);
  send("bridge/devices", [{ friendly_name: "v", type: "Router" }]);
  assert.equal(ctx.summarizeHomeState().totalDevices, 1);
  assert.equal(ctx.zigbeeStatusResponse().devicesCount, 1);
  assert.equal(published.length, 0);
  assert.equal(state.devices["zigbee:p"].lastSeenAt, null);
});
test("valve requires a new matching report, stale messages and timeouts cannot confirm", async (t) => {
  const { ctx, send } = setup(t);
  const attempt = ctx.setValve("v", "OFF");
  send("v", { state: "OFF" }, true);
  assert.equal(ctx.valveStatus("v").position, null);
  await assert.rejects(attempt, /не подтвердил/);
  const ok = ctx.setValve("v", "OFF");
  send("v", { state: "OFF" });
  await ok;
  assert.equal(ctx.valveStatus("v").position, "closed");
  send("v/availability", { state: "offline" });
  assert.equal(ctx.valveStatus("v").position, null);
  await assert.rejects(ctx.setValve("v", "ON"), /вне сети/);
});
test("a failed scenario cannot claim success or change relay state", async (t) => {
  const { ctx, state, send, published } = setup(t);
  send("v/availability", { state: "offline" });
  state.waterValves = { bath: { friendlyName: "v", label: "Тест" } };
  state.relays = { prihozhaya: false };
  state.scenarios.items = [
    {
      id: "s",
      name: "Тест",
      actions: {
        valves: "close",
        lamps: { prihozhaya: "on" },
        led: "off",
        floor: { bath: { on: false, temp: 20 } },
      },
    },
  ];
  const run = await ctx.applyScenario("s");
  assert.equal(run.ok, false);
  assert.equal(run.result, "Выполнено частично");
  assert.equal(run.steps.filter((x) => x.status === "failed").length, 3);
  assert.equal(state.scenarios.activeScenarioId, null);
  assert.equal(state.relays.prihozhaya, false);
  assert.equal(published.length, 0);
});
test("public panel omits private settings and acknowledgements only affect listed items", (t) => {
  const { state, routes } = setup(t);
  state.aliceAuth = { accessToken: "private" };
  let out;
  const res = {
    json: (data) => {
      out = data;
    },
  };
  routes.get("get/api/home")({}, res);
  assert.ok(!("settings" in out) && !("aliceAuth" in out));
  state.notifications = [{ id: "1" }, { id: "2" }];
  routes.get("post/api/notifications/ack-visible")({ body: { ids: ["1"] } }, res);
  assert.equal(out.acknowledged.length, 1);
  assert.ok(!state.notifications[1].acknowledgedAt);
});

function telegramSetup(t) {
  const bundle = setup(t);
  const { state } = bundle;
  state.settings.telegram = {
    enabled: true,
    botToken: "test",
    chatId: "local",
    sendCritical: true,
    sendWarning: true,
    sendInfo: true,
  };
  state.waterValves = { "bath-hot": { friendlyName: "v", label: "Горячая" } };
  state.zigbeeNotify = { v: true };
  return bundle;
}

test("Telegram describes a valve change once and ignores radio measurements", (t) => {
  const { send, messages } = telegramSetup(t);
  send("v", { state: "OFF" });
  send("v", { state: "ON", linkquality: 79 });
  send("v", { state: "ON", linkquality: 78 });
  assert.equal(messages.length, 1);
  assert.equal(messages[0].parse_mode, "HTML");
  assert.match(messages[0].text, /Ванная · Кран горячей воды открыт/);
  assert.doesNotMatch(messages[0].text, /ON|TS0001|linkquality|zigbee:|Приоритет/);
  send("v", { state: "OFF" });
  assert.match(messages[1].text, /Кран горячей воды закрыт/);
});

test("disconnection is never a valve movement, restored connectivity alone is not a position", (t) => {
  const { ctx, send, messages } = telegramSetup(t);
  ctx.reconcileDeviceStates();
  send("v/availability", { state: "offline" });
  ctx.reconcileDeviceStates();
  send("v/availability", { state: "online" });
  ctx.reconcileDeviceStates();
  assert.equal(messages.length, 2);
  assert.match(messages[0].text, /Кран горячей воды не отвечает/);
  assert.match(messages[1].text, /снова на связи/);
  assert.match(messages[1].text, /Положение крана пока неизвестно/);
  assert.doesNotMatch(messages[0].text + messages[1].text, /heartbeat|открыт|закрыт|offline|online/);
});

test("Telegram leak, dry and maintenance messages distinguish readings and escape user labels", (t) => {
  const { ctx, state, messages } = telegramSetup(t);
  const sensor = { id: "test", name: "Кухня <1> & 2", deviceId: "sensor1", isActive: true };
  state.sensorRegistry = [sensor];
  ctx.applySensorState(sensor, "leak");
  ctx.applySensorState(sensor, "dry");
  assert.match(messages[0].text, /обнаружил воду/);
  assert.match(messages[0].text, /Кухня &lt;1&gt; &amp; 2/);
  assert.match(messages[1].text, /больше не обнаруживает воду/);
  state.sensorStates.test.maintenanceUntil = new Date(Date.now() + 60000).toISOString();
  ctx.applySensorState(sensor, "leak");
  assert.match(messages[2].text, /обслуживания/);
});

test("Telegram shows the result of the run and explains failed steps without false success", async (t) => {
  const { ctx, state, messages, send } = telegramSetup(t);
  send("v/availability", { state: "offline" });
  state.scenarios.items = [
    {
      id: "s",
      name: "Ушёл из дома",
      actions: { valves: "close", led: "off", floor: { bath: { on: false, temp: 20 } } },
    },
  ];
  await ctx.applyScenario("s", "alice");
  const text = messages[0].text;
  assert.match(text, /выполнен частично/);
  assert.match(text, /Закрытие не подтверждено/);
  assert.match(text, /контроллер освещения не ответил/);
  assert.match(text, /через Алису/);
  assert.doesNotMatch(text, /вода перекрыта|Arduino|warning|alice/);
});

test("Moscow time and user notification settings are respected", (t) => {
  const { ctx, state, messages } = telegramSetup(t);
  const n = { priority: "warning", title: "Проверка", source: "internal", createdAt: "2026-12-23T22:15:00Z" };
  assert.match(ctx.formatNotificationForTelegram(n), /24 декабря.*01:15 МСК/);
  state.settings.telegram.sendWarning = false;
  ctx.notifyTelegramForNotification(n);
  assert.equal(messages.length, 0);
});

test("Telegram names the unavailable sensor, not just its room or Zigbee address", () => {
  const { notification } = require("./telegram-messages");
  const id = "0x0011223344556677";
  const state = {
    sensorRegistry: [{ deviceId: "sensor1", type: "leak", name: "Ванная", location: "Ванная" }],
    zigbee: { devices: { [id]: { modelId: "TS0205" } } },
  };
  const lost = (deviceId) => notification({ source: deviceId, payload: { deviceId, status: "offline" } }, state);
  const smoke = lost("zigbee:" + id);
  assert.match(smoke, /Датчик дыма не отвечает/);
  assert.doesNotMatch(smoke, /0x|heartbeat|offline/);
  assert.match(lost("sensor1"), /Ванная · Датчик протечки не отвечает/);
});

const valveAddress = "0x0011223344556677";
function setupRemoval(t) {
  const bundle = telegramSetup(t);
  const { routes, send } = bundle;
  const coordinator = { friendly_name: "hub", type: "Coordinator", ieee_address: "0x0011223344556600" };
  const valve = { friendly_name: "v", type: "Router", ieee_address: valveAddress };
  send("bridge/devices", [coordinator, valve]);
  const remove = async (friendlyName = "v", ieeeAddress = valveAddress, remoteAddress = "192.168.1.5", realIp) => {
    const res = {
      code: 200,
      status(code) {
        this.code = code;
        return this;
      },
      json(body) {
        this.body = body;
      },
    };
    const req = { params: { friendlyName }, body: { ieeeAddress }, socket: { remoteAddress }, headers: { "x-real-ip": realIp } };
    await routes.get("delete/api/zigbee/devices/:friendlyName")(req, res);
    return res;
  };
  return { ...bundle, remove, coordinator, valve };
}

test("removal excludes the coordinator and stale cards and needs a working bridge", async (t) => {
  const { remove, send, published, coordinator } = setupRemoval(t);
  assert.equal((await remove("hub", coordinator.ieee_address)).code, 403);
  assert.equal((await remove("p")).code, 404);
  assert.equal((await remove("v", null)).code, 409);
  assert.equal((await remove("v", coordinator.ieee_address)).code, 409);
  send("bridge/state", { state: "offline" });
  assert.equal((await remove()).code, 503);
  assert.equal(published.length, 0);
});

test("Zigbee removal waits for the matching response and inventory and keeps user bindings", async (t) => {
  const { remove, send, published, ctx, coordinator, state, messages } = setupRemoval(t);
  state.deviceLinks = [{ source: { friendlyName: "v" }, target: { friendlyName: "p" } }];
  send("v", { state: "ON" });
  const device = ctx.zigbeeStatusResponse().devices.find((d) => d.friendlyName === "v");
  assert.match(device.bindings.join(" "), /Горячая.*связки.*Telegram/);
  const pending = remove();
  assert.equal((await remove()).code, 409);
  await assert.rejects(ctx.setValve("v", "OFF"), /удаление/);
  assert.equal(published.length, 1);
  const [topic, body] = published[0];
  const command = JSON.parse(body);
  assert.equal(topic, "zigbee2mqtt/bridge/request/device/remove");
  assert.ok(command.transaction);
  assert.deepEqual(command, { id: valveAddress, transaction: command.transaction, force: false, block: false });
  send("bridge/response/device/remove", { status: "error", transaction: "other" });
  send("bridge/devices", [coordinator]);
  assert.ok(state.zigbee.devices.v);
  send("bridge/response/device/remove", { status: "ok", transaction: command.transaction, data: command });
  assert.equal((await pending).body.ok, true);
  assert.equal(state.zigbee.devices.v, undefined);
  assert.equal(state.zigbee.values.v, undefined);
  assert.equal(ctx.zigbeeStatusResponse().devicesCount, 0);
  assert.equal(state.waterValves["bath-hot"].friendlyName, "v");
  assert.equal(state.zigbeeNotify.v, true);
  assert.equal(state.deviceLinks.length, 1);
  assert.equal(messages.length, 0);
});

test("a refusal, stale inventory or mismatched address cannot confirm removal", async (t) => {
  const { remove, send, published, state, coordinator, valve } = setupRemoval(t);
  const reply = (status, id = valveAddress) => {
    const { transaction } = JSON.parse(published[published.length - 1][1]);
    send("bridge/response/device/remove", { status, transaction, data: { id } });
  };
  const refused = remove();
  reply("error");
  assert.equal((await refused).code, 502);
  const stale = remove();
  reply("ok");
  send("bridge/devices", [coordinator, { ...valve, friendly_name: "renamed" }]);
  assert.equal((await stale).code, 504);
  send("bridge/devices", [coordinator, valve]);
  const wrong = remove();
  reply("ok", coordinator.ieee_address);
  send("bridge/devices", [coordinator]);
  assert.equal((await wrong).code, 504);
  assert.ok(state.zigbee.devices.v);
  assert.equal(published.length, 3);
});

test("a device can leave the list after the bridge replies", async (t) => {
  const { remove, send, published, coordinator } = setupRemoval(t);
  const pending = remove();
  const data = JSON.parse(published[0][1]);
  send("bridge/response/device/remove", { status: "ok", transaction: data.transaction, data });
  send("bridge/devices", [coordinator]);
  assert.equal((await pending).code, 200);
});

test("only local clients and private clients via the local proxy can remove devices", async (t) => {
  const { remove, published } = setupRemoval(t);
  assert.equal((await remove("v", valveAddress, "127.0.0.1", "203.0.113.12")).code, 403);
  assert.equal((await remove("v", valveAddress, "203.0.113.12", "192.168.1.3")).code, 403);
  assert.equal((await remove("hub", valveAddress, "::1", "2001:db8::1")).code, 403);
  assert.equal((await remove("p", valveAddress, "::ffff:127.0.0.1", "10.1.8.2")).code, 404);
  assert.equal(published.length, 0);
});
