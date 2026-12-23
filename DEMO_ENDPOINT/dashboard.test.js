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
        return async () => {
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
  return { state, send, published, ctx, routes };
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
