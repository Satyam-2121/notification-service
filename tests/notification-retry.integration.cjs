const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { mkdtemp, rm } = require("node:fs/promises");
const net = require("node:net");
const express = require("express");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { before, after, test } = require("node:test");
const { QueueEvents, Worker, UnrecoverableError } = require("bullmq");

let redis;
let directory;
let queue;
let events;
let worker;
const attempts = new Map();
let holdDelivery;

before(async () => {
  const socket = net.createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const port = socket.address().port;
  await new Promise((resolve, reject) => socket.close((error) => error ? reject(error) : resolve()));

  // Load the producer before starting its configured Redis instance.
  process.env.REDIS_HOST = "127.0.0.1";
  process.env.REDIS_PORT = String(port);
  const { connection } = require("../src/queue");
  assert.equal(connection.port, port);
  const { notificationQueue, enqueueNotification, isNotificationQueueReady } = require("../src/jobs/notification.job");
  queue = notificationQueue;
  assert.equal(await isNotificationQueueReady(), false);
  await assert.rejects(
    enqueueNotification({ type: "email", to: "test@example.com", subject: "Test", message: "Test" }),
    /queue is not ready/,
  );

  directory = await mkdtemp(path.join(tmpdir(), "notification-retry-"));
  redis = spawn("redis-server", [
    "--bind", "127.0.0.1", "--port", String(port),
    "--save", "", "--appendonly", "no", "--dir", directory,
  ]);
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Test Redis did not start")), 5000);
    const fail = (error) => { clearTimeout(timeout); reject(error); };
    redis.once("error", fail);
    redis.once("exit", (code) => fail(new Error(`Test Redis exited with code ${code}`)));
    let output = "";
    redis.stdout.on("data", (chunk) => {
      output += chunk.toString();
      if (output.includes("Ready to accept connections")) {
        clearTimeout(timeout);
        resolve();
      }
    });
  });

  events = new QueueEvents("notifications", { connection });
  worker = new Worker("notifications", async (job) => {
    if (holdDelivery && job.data.subject === "Hold delivery") await holdDelivery;
    const count = (attempts.get(job.id) || 0) + 1;
    attempts.set(job.id, count);
    if (job.data.permanentFailure) throw new UnrecoverableError("Permanent SMTP failure");
    if (count <= job.data.failures) throw new Error("Temporary SMTP failure");
    return "delivered";
  }, { connection });
  await Promise.all([queue.waitUntilReady(), events.waitUntilReady(), worker.waitUntilReady()]);
  assert.equal(await isNotificationQueueReady(), true);

  const job = await enqueueNotification({ type: "email", to: "test@example.com", subject: "Test", message: "Test" });
  assert.equal(await job.waitUntilFinished(events, 10000), "delivered");
});

after(async () => {
  if (worker) await worker.close();
  if (events) await events.close();
  if (queue) await queue.close();
  if (redis && redis.exitCode === null && redis.pid) {
    const stopped = once(redis, "exit");
    redis.kill("SIGTERM");
    await stopped;
  }
  if (directory) await rm(directory, { recursive: true, force: true });
});

test("delivers a notification after transient delivery failures", async () => {
  const job = await queue.add("send", { failures: 2 });
  assert.equal(await job.waitUntilFinished(events, 10000), "delivered");
  assert.equal(attempts.get(job.id), 3);
});

test("the API producer stores the bounded completed-job history policy in Redis", async () => {
  const { enqueueNotification } = require("../src/jobs/notification.job");
  const job = await enqueueNotification({
    type: "email", to: "history@example.com", subject: "History", message: "Test",
  });
  assert.equal(await job.waitUntilFinished(events, 10000), "delivered");
  const storedJob = await queue.getJob(job.id);
  assert.ok(storedJob, "a recently completed job remains available for inspection");
  assert.equal(await storedJob.getState(), "completed");
  assert.equal(storedJob.opts.removeOnComplete, 1000);
});

test("the production queue handles connection error events", () => {
  assert.ok(queue.listenerCount("error") > 0);
  assert.doesNotThrow(() => queue.emit("error", new Error("Redis unavailable")));
});

test("stops retrying a persistent failure after three attempts", async () => {
  const job = await queue.add("send", { failures: 10 });
  await assert.rejects(job.waitUntilFinished(events, 10000), /Temporary SMTP failure/);
  assert.equal(attempts.get(job.id), 3);
  assert.equal(await job.getState(), "failed");
});


test("an unrecoverable delivery failure does not spend the retry budget", async () => {
  const job = await queue.add("send", { permanentFailure: true });
  await assert.rejects(job.waitUntilFinished(events, 10000), /Permanent SMTP failure/);
  assert.equal(attempts.get(job.id), 1);
  const persisted = await queue.getJob(job.id);
  assert.equal(persisted.attemptsMade, 1);
  assert.equal(await persisted.getState(), "failed");
});

test("a slow delivery does not block a second HTTP enqueue", { timeout: 15000 }, async () => {
  const app = express();
  app.use(express.json());
  app.use("/notify", require("../src/routes/notification.route").default);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const endpoint = `http://127.0.0.1:${server.address().port}/notify`;
  const post = subject => fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "email", to: "test@example.test", subject, message: "Local test" }),
    signal: AbortSignal.timeout(4000),
  });

  let release;
  holdDelivery = new Promise(resolve => { release = resolve; });
  try {
    const first = await post("Hold delivery");
    assert.equal(first.status, 202);
    const { jobId: firstId } = await first.json();
    const firstJob = await queue.getJob(firstId);
    assert.ok(firstJob);
    const deadline = Date.now() + 4000;
    while (await firstJob.getState() !== "active" && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(await firstJob.getState(), "active");

    const second = await post("Queue behind the first delivery");
    assert.equal(second.status, 202);
    const { status, jobId: secondId } = await second.json();
    assert.equal(status, "queued");
    assert.notEqual(secondId, firstId);
    const secondJob = await queue.getJob(secondId);
    assert.ok(secondJob);
    assert.equal(await secondJob.getState(), "waiting");
    const completed = Promise.all([firstJob, secondJob].map(job => job.waitUntilFinished(events, 5000)));
    release();
    assert.deepEqual(await completed, ["delivered", "delivered"]);
  } finally {
    release();
    holdDelivery = undefined;
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test("an HTTP enqueue fails promptly when connected Redis stalls", {
  timeout: 15000, skip: process.platform === "win32",
}, async () => {
  const app = express();
  app.use(express.json());
  app.use("/notify", require("../src/routes/notification.route").default);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const post = subject => fetch(`http://127.0.0.1:${server.address().port}/notify`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "email", to: "test@example.test", subject, message: "Local fixture" }),
    signal: AbortSignal.timeout(8000),
  });
  try {
    assert.equal(redis.kill("SIGSTOP"), true);
    try {
      const stalled = await post("Stalled fixture");
      assert.equal(stalled.status, 503);
      assert.deepEqual(await stalled.json(), { error: "Notification service temporarily unavailable" });
    } finally {
      redis.kill("SIGCONT");
    }
    const recovered = await post("After stall");
    assert.equal(recovered.status, 202);
    const { jobId } = await recovered.json();
    const job = await queue.getJob(jobId);
    assert.ok(job);
    assert.equal(await job.waitUntilFinished(events, 5000), "delivered");
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test("production producer prunes old completed notifications but retains failures", { timeout: 30000 }, async () => {
  const { enqueueNotification } = require("../src/jobs/notification.job");
  const failure = await queue.add("send", { permanentFailure: true });
  await assert.rejects(failure.waitUntilFinished(events, 5000), /Permanent SMTP failure/);

  const first = await enqueueNotification({
    type: "email", to: "test@example.test", subject: "Oldest fixture", message: "Test",
  });
  await first.waitUntilFinished(events, 5000);
  // Avoid equal completion times at the eviction boundary.
  await new Promise(resolve => setTimeout(resolve, 25));
  for (let batch = 0; batch < 20; batch++) {
    await Promise.all(Array.from({ length: 50 }, () => enqueueNotification({
      type: "email", to: "test@example.test", subject: "Retention fixture", message: "Test",
    })));
  }
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const counts = await queue.getJobCounts("waiting", "active", "completed");
    if (counts.waiting === 0 && counts.active === 0 && counts.completed === 1000) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(await queue.getWaitingCount(), 0);
  assert.equal(await queue.getActiveCount(), 0);
  assert.equal(await queue.getCompletedCount(), 1000);
  assert.equal(await queue.getJob(first.id), undefined);
  assert.equal(await (await queue.getJob(failure.id)).getState(), "failed");
});

// This final test swaps the synthetic retry processor for the actual production
// worker entry point, with only SMTP replaced by an in-memory delivery fixture.
test("production worker validates persisted jobs and distinguishes transient and permanent SMTP failures", { timeout: 15000 }, async () => {
  await worker.close();
  const vm = require("node:vm");
  const fs = require("node:fs");
  const ts = require("typescript");
  const deliveries = [];
  const smtpAttempts = new Map();
  const source = fs.readFileSync(path.join(__dirname, "../src/worker.ts"), "utf8");
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } });
  class TrackedWorker extends Worker {
    constructor(...args) {
      super(...args);
      worker = this;
    }
  }
  vm.runInNewContext(outputText, {
    exports: {}, Error, process: { on() {} }, console: { log() {}, error() {} },
    require(name) {
      if (name === "dotenv/config") return {};
      if (name === "bullmq") return { Worker: TrackedWorker, UnrecoverableError };
      if (name === "./queue") return require("../src/queue");
      if (name === "./schemas/notification.schema") return require("../src/schemas/notification.schema");
      if (name === "./services/email.service") return {
        async sendEmail(...args) {
          const subject = args[1];
          const count = (smtpAttempts.get(subject) || 0) + 1;
          smtpAttempts.set(subject, count);
          if (subject === "Temporary" && count === 1) {
            throw Object.assign(new Error("Try again later"), { responseCode: 421 });
          }
          if (subject === "Permanent") {
            throw Object.assign(new Error("Mailbox unavailable"), { responseCode: 550 });
          }
          deliveries.push(args);
        },
        closeEmailTransport() {},
      };
      throw new Error("Unexpected import " + name);
    },
  });
  await worker.waitUntilReady();
  const bad = await queue.add("send", { type: "email", to: "invalid", subject: "Bad", message: "Test" });
  await assert.rejects(bad.waitUntilFinished(events, 5000), /Invalid notification job payload/);
  const failed = await queue.getJob(bad.id);
  assert.equal(failed.attemptsMade, 1);
  assert.equal(await failed.getState(), "failed");
  assert.deepEqual(deliveries, []);
  const good = await queue.add("send", { type: "email", to: "valid@example.test", subject: "Valid", message: "Fixture" });
  await good.waitUntilFinished(events, 5000);
  assert.equal(await good.getState(), "completed");
  assert.deepEqual(deliveries, [["valid@example.test", "Valid", "Fixture"]]);

  const temporary = await queue.add("send", {
    type: "email", to: "valid@example.test", subject: "Temporary", message: "Fixture",
  });
  await temporary.waitUntilFinished(events, 5000);
  assert.equal(smtpAttempts.get("Temporary"), 2);
  assert.equal((await queue.getJob(temporary.id)).attemptsMade, 2);
  assert.equal(await temporary.getState(), "completed");

  const permanent = await queue.add("send", {
    type: "email", to: "valid@example.test", subject: "Permanent", message: "Fixture",
  });
  await assert.rejects(permanent.waitUntilFinished(events, 5000), /Mailbox unavailable/);
  assert.equal(smtpAttempts.get("Permanent"), 1);
  assert.equal((await queue.getJob(permanent.id)).attemptsMade, 1);
  assert.equal(await permanent.getState(), "failed");
  assert.deepEqual(deliveries, [
    ["valid@example.test", "Valid", "Fixture"],
    ["valid@example.test", "Temporary", "Fixture"],
  ]);
});
