const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");
const { UnrecoverableError } = require("bullmq");
const ts = require("typescript");

function loadWorker(hooks = {}) {
  const signals = new Map();
  const errors = [];
  const logs = [];
  const process = { on(signal, fn) { signals.set(signal, fn); } };
  let processJob, worker;
  let deliveryError;
  const deliveries = [];
  class Worker extends EventEmitter {
    constructor(queueName, processor) {
      super();
      assert.equal(queueName, "notifications");
      processJob = processor;
      worker = this;
    }
    async close() { return hooks.closeWorker?.(); }
  }
  const source = readFileSync(join(__dirname, "../src/worker.ts"), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  });
  vm.runInNewContext(outputText, {
    exports: {},
    Error,
    process,
    console: { log(...args) { logs.push(args); }, error(...args) { errors.push(args); } },
    require(name) {
      if (name === "dotenv/config") return {};
      if (name === "bullmq") return { Worker, UnrecoverableError };
      if (name === "./queue") return { connection: {} };
      if (name === "./schemas/notification.schema") return require("../src/schemas/notification.schema");
      if (name === "./services/email.service") {
        return { closeEmailTransport: () => hooks.closeTransport?.(), async sendEmail(...args) {
          if (deliveryError) throw deliveryError;
          deliveries.push(args);
        } };
      }
      throw new Error(`Unexpected import ${name}`);
    },
  });

  return { worker, processJob, deliveries, signals, process, errors, logs, fail(error) { deliveryError = error; } };
}

test("the notification worker retries transient errors but stops on permanent SMTP failures", async () => {
  const { processJob, deliveries, fail } = loadWorker();
  const job = { id: "test", data: { type: "email", to: "recipient@example.test", subject: "Hello", message: "Message" } };
  await processJob(job);
  assert.deepEqual(deliveries, [["recipient@example.test", "Hello", "Message"]]);

  const temporary = Object.assign(new Error("Try again later"), { responseCode: 421 });
  fail(temporary);
  await assert.rejects(() => processJob(job), error => error === temporary);

  fail(Object.assign(new Error("Mailbox unavailable"), { responseCode: 550 }));
  await assert.rejects(() => processJob(job), error =>
    error instanceof UnrecoverableError && error.message === "Mailbox unavailable");
});


test("notification shutdown drains jobs before closing the SMTP connection", async () => {
  const steps = [];
  let finish;
  const { signals } = loadWorker({
    closeWorker() {
      steps.push("draining");
      return new Promise(resolve => { finish = resolve; });
    },
    closeTransport() { steps.push("transport closed"); },
  });
  const stopping = signals.get("SIGTERM")();
  await signals.get("SIGINT")();
  assert.deepEqual(steps, ["draining"]);
  finish();
  await stopping;
  assert.deepEqual(steps, ["draining", "transport closed"]);
});

test("notification shutdown still closes SMTP when draining fails", async () => {
  let closed = false;
  const { signals, process, errors } = loadWorker({
    closeWorker() { throw new Error("Redis disconnected"); },
    closeTransport() { closed = true; },
  });
  await signals.get("SIGTERM")();
  assert.equal(closed, true);
  assert.equal(process.exitCode, 1);
  assert.equal(errors[0][0], "Could not close notification worker:");
});

test("notification worker handles connection errors and reports failed transport cleanup", async () => {
  let closes = 0;
  const { worker, signals, process, errors } = loadWorker({
    closeTransport() {
      closes++;
      throw new Error("SMTP transport close failed");
    },
  });
  assert.doesNotThrow(() => worker.emit("error", new Error("Redis disconnected")));
  await signals.get("SIGTERM")();
  await signals.get("SIGINT")();
  assert.equal(closes, 1);
  assert.equal(process.exitCode, 1);
  assert.equal(errors[0][0], "Notification worker error:");
  assert.equal(errors[1][0], "Could not close notification email transport:");
});

test("persisted invalid notifications fail permanently before reaching SMTP", async () => {
  const { processJob, deliveries } = loadWorker();
  const valid = { type: "email", to: "recipient@example.test", subject: "Hello", message: "Message" };
  for (const data of [null, {}, { ...valid, type: "sms" },
    { ...valid, to: "first@example.test,second@example.test" },
    { ...valid, subject: "Hello\r\nBcc: other@example.test" }]) {
    await assert.rejects(() => processJob({ id: "invalid", data }),
      error => error instanceof UnrecoverableError && error.message === "Invalid notification job payload");
  }
  assert.deepEqual(deliveries, []);
  await processJob({ id: "valid", data: valid });
  assert.deepEqual(deliveries, [[valid.to, valid.subject, valid.message]]);
});

test("a successful worker log reports SMTP acceptance, not inbox delivery", async () => {
  const { processJob, logs } = loadWorker();
  await processJob({ id: "fixture", data: {
    type: "email", to: "test@example.test", subject: "Test", message: "Fixture",
  } });
  assert.ok(logs.some(entry => entry.join(" ").includes("fixture accepted by SMTP (inbox delivery unconfirmed)")));
  assert.ok(!logs.some(entry => /fixture delivered/.test(entry.join(" "))));
});
