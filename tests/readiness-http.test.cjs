const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { createServer } = require("node:http");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const express = require("express");
const ts = require("typescript");

test("notification readiness recovers on the same server after queue errors", async (t) => {
  const source = readFileSync(path.join(__dirname, "../src/app.ts"), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  });
  const app = express();
  app.listen = () => {};
  let state;
  vm.runInNewContext(outputText, {
    exports: {}, process: { env: {}, on() {} }, console: { error() {} },
    require(name) {
      if (name === "express") return Object.assign(() => app, { json: express.json });
      if (name === "./routes/notification.route") return express.Router();
      if (name === "./jobs/notification.job") {
        return { async isNotificationQueueReady() {
          if (state === "error") throw new Error("queue disconnected");
          return state === "ready";
        } };
      }
      throw new Error("Unexpected import: " + name);
    },
  });
  const server = createServer(app);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = "http://127.0.0.1:" + server.address().port + "/ready";
  for (const [next, status] of [["ready", 200], ["unavailable", 503], ["error", 503], ["ready", 200]]) {
    state = next;
    const response = await fetch(url);
    assert.equal(response.status, status);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), { status: status === 200 ? "ready" : "unavailable" });
  }
});

test("the notification API rejects malformed or unsupported JSON before routing", async (t) => {
  const source = readFileSync(path.join(__dirname, "../src/app.ts"), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  });
  const app = express();
  app.listen = () => {};
  let routed = 0;
  const routes = express.Router();
  routes.post("/", (_req, res) => { routed++; res.sendStatus(202); });
  vm.runInNewContext(outputText, {
    exports: {}, process: { env: {}, on() {} }, console: { error() {} },
    require(name) {
      if (name === "express") return Object.assign(() => app, { json: express.json });
      if (name === "./routes/notification.route") return routes;
      if (name === "./jobs/notification.job") return {};
      throw new Error("Unexpected import: " + name);
    },
  });
  const server = createServer(app);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise(resolve => server.close(resolve)));

  const url = "http://127.0.0.1:" + server.address().port + "/notify";
  const post = (body, headers = {}) => fetch(url, {
    method: "POST", body, headers: { "content-type": "application/json", ...headers },
  });
  for (const [body, headers, code, error] of [
    ['{"type":', {}, 400, "Invalid JSON request body"],
    [JSON.stringify({ message: "x".repeat(110 * 1024) }), {}, 413, "Request body is too large"],
    ["{}", { "content-encoding": "unsupported" }, 415, "Unsupported JSON charset or content encoding"],
    ["{}", { "content-type": "application/json; charset=iso-8859-1" }, 415, "Unsupported JSON charset or content encoding"],
  ]) {
    const response = await post(body, headers);
    assert.equal(response.status, code);
    assert.deepEqual(await response.json(), { error });
  }
  assert.equal(routed, 0);
  assert.equal((await post("{}")).status, 202);
  assert.equal(routed, 1);
});

test("notification API drains HTTP before closing its queue, even with repeated signals", async () => {
  const source = readFileSync(path.join(__dirname, "../src/app.ts"), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  });
  const app = express();
  const handlers = new Map();
  const steps = [];
  let drained;
  app.listen = () => ({
    close(callback) {
      steps.push("HTTP closing");
      drained = callback;
    },
  });
  vm.runInNewContext(outputText, {
    exports: {}, process: { env: {}, on(signal, handler) { handlers.set(signal, handler); } },
    console,
    require(name) {
      if (name === "express") return Object.assign(() => app, { json: express.json });
      if (name === "./routes/notification.route") return express.Router();
      if (name === "./jobs/notification.job") {
        return { notificationQueue: { async close() { steps.push("queue closing"); } } };
      }
      throw new Error("Unexpected import: " + name);
    },
  });
  handlers.get("SIGTERM")();
  handlers.get("SIGINT")();
  assert.deepEqual(steps, ["HTTP closing"]);
  await drained();
  assert.deepEqual(steps, ["HTTP closing", "queue closing"]);
});

test("notification API still closes its queue after an HTTP close failure", async () => {
  const source = readFileSync(path.join(__dirname, "../src/app.ts"), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  });
  const app = express();
  const handlers = new Map();
  const errors = [];
  const process = { env: {}, on(signal, handler) { handlers.set(signal, handler); } };
  let drained;
  let attempts = 0;
  app.listen = () => ({ close(callback) { drained = callback; } });
  vm.runInNewContext(outputText, {
    exports: {}, process, console: { error(message) { errors.push(message); } },
    require(name) {
      if (name === "express") return Object.assign(() => app, { json: express.json });
      if (name === "./routes/notification.route") return express.Router();
      if (name === "./jobs/notification.job") {
        return { notificationQueue: { async close() { attempts++; throw new Error("queue close failed"); } } };
      }
      throw new Error("Unexpected import: " + name);
    },
  });
  handlers.get("SIGTERM")();
  await drained(new Error("HTTP close failed"));
  handlers.get("SIGINT")();
  assert.equal(attempts, 1);
  assert.equal(process.exitCode, 1);
  assert.deepEqual(errors, [
    "Could not close notification API server:",
    "Could not close notification queue:",
  ]);
});
