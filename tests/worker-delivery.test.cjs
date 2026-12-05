const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");
const { UnrecoverableError } = require("bullmq");
const ts = require("typescript");

test("the notification worker retries transient errors but stops on permanent SMTP failures", async () => {
  let processJob;
  let deliveryError;
  const deliveries = [];
  class Worker extends EventEmitter {
    constructor(queueName, processor) {
      super();
      assert.equal(queueName, "notifications");
      processJob = processor;
    }
  }
  const source = readFileSync(join(__dirname, "../src/worker.ts"), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  });
  vm.runInNewContext(outputText, {
    exports: {},
    Error,
    process: { on() {} },
    console: { log() {} },
    require(name) {
      if (name === "dotenv/config") return {};
      if (name === "bullmq") return { Worker, UnrecoverableError };
      if (name === "./queue") return { connection: {} };
      if (name === "./services/email.service") {
        return { async sendEmail(...args) {
          if (deliveryError) throw deliveryError;
          deliveries.push(args);
        } };
      }
      throw new Error(`Unexpected import ${name}`);
    },
  });

  const job = { id: "test", data: { to: "recipient@example.test", subject: "Hello", message: "Message" } };
  await processJob(job);
  assert.deepEqual(deliveries, [["recipient@example.test", "Hello", "Message"]]);

  const temporary = Object.assign(new Error("Try again later"), { responseCode: 421 });
  deliveryError = temporary;
  await assert.rejects(() => processJob(job), error => error === temporary);

  deliveryError = Object.assign(new Error("Mailbox unavailable"), { responseCode: 550 });
  await assert.rejects(() => processJob(job), error =>
    error instanceof UnrecoverableError && error.message === "Mailbox unavailable");
});
