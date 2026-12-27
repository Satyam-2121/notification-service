const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { createServer } = require("node:http");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");
const express = require("express");
const ts = require("typescript");
const { NotificationSchema } = require("../src/schemas/notification.schema");

test("notification API separates validation, queue acceptance and queue outages", async (t) => {
  const source = readFileSync(path.join(__dirname, "../src/routes/notification.route.ts"), "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText;
  const exports = {};
  let available = true;
  const jobs = [];
  vm.runInNewContext(compiled, {
    exports,
    console: { error() {} },
    require(name) {
      if (name === "express") return express;
      if (name === "../schemas/notification.schema") return { NotificationSchema };
      if (name === "../jobs/notification.job") {
        return { async enqueueNotification(job) {
          if (!available) throw new Error("Queue connection unavailable");
          jobs.push(job);
          return { id: String(41 + jobs.length) };
        } };
      }
      throw new Error(`Unexpected import: ${name}`);
    },
  });

  const app = express();
  app.use(express.json());
  app.use("/notify", exports.default);
  const server = createServer(app);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const input = { type: "email", to: "test@example.com", subject: "Example", message: "Hello" };
  const post = (payload = input) => fetch(`http://127.0.0.1:${server.address().port}/notify`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });

  for (const invalid of [
    { ...input, to: "not-an-email" },
    { ...input, subject: " " },
    { ...input, subject: "Hello\r\nBcc: other@example.com" },
    { ...input, type: "sms" },
  ]) {
    const response = await post(invalid);
    assert.equal(response.status, 400);
    const { error } = await response.json();
    assert.ok(Object.keys(error.fieldErrors).length > 0);
  }
  assert.deepEqual(jobs, [], "invalid notifications never reach the queue");

  const queued = await post();
  assert.equal(queued.status, 202);
  assert.deepEqual(await queued.json(), { status: "queued", jobId: "42" });
  assert.deepEqual(jobs, [input]);

  available = false;
  const unavailable = await post();
  assert.equal(unavailable.status, 503);
  assert.deepEqual(await unavailable.json(), { error: "Notification service temporarily unavailable" });
  assert.deepEqual(jobs, [input]);

  available = true;
  const followUp = { ...input, subject: "After recovery" };
  const recovered = await post(followUp);
  assert.equal(recovered.status, 202);
  assert.deepEqual(await recovered.json(), { status: "queued", jobId: "43" });
  assert.deepEqual(jobs, [input, followUp]);
});
