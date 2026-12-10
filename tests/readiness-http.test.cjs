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
