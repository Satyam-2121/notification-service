const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { mkdtemp, rm } = require("node:fs/promises");
const net = require("node:net");
const { tmpdir } = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");

async function localPort() {
  const server = net.createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

function start(t, executable, args, readyMessage, options = {}) {
  const child = spawn(executable, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  let spawnError;
  child.on("error", error => { spawnError = error; });
  child.stdout.on("data", chunk => { output = (output + chunk).slice(-8000); });
  child.stderr.on("data", chunk => { output = (output + chunk).slice(-8000); });

  async function stop() {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    const stopped = once(child, "exit");
    child.kill("SIGTERM");
    const timeout = setTimeout(() => child.kill("SIGKILL"), 2500);
    try { await stopped; } finally { clearTimeout(timeout); }
  }
  t.after(stop);
  return {
    stop,
    async ready() {
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline && child.exitCode === null && child.signalCode === null && !spawnError) {
        if (output.includes(readyMessage)) return;
        await delay(30);
      }
      throw new Error(`Failed to start ${executable}: ${spawnError?.message ?? output}`);
    },
  };
}

async function expectReadiness(url, status) {
  const deadline = Date.now() + 10000;
  let lastStatus;
  do {
    const response = await fetch(url, { signal: AbortSignal.timeout(1500) });
    lastStatus = response.status;
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), { status: lastStatus === 200 ? "ready" : "unavailable" });
    assert.ok(lastStatus === 200 || lastStatus === 503);
    if (lastStatus === status) return;
    await delay(50);
  } while (Date.now() < deadline);
  assert.equal(lastStatus, status);
}

test("the public readiness endpoint recovers after a live Redis restart", { timeout: 35000 }, async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "notification-readiness-"));
  const redisPort = await localPort();
  let apiPort;
  do { apiPort = await localPort(); } while (apiPort === redisPort);

  function startRedis() {
    return start(t, "redis-server", [
      "--bind", "127.0.0.1", "--port", String(redisPort),
      "--save", "", "--appendonly", "no", "--dir", dir,
    ], "Ready to accept connections");
  }

  let redis;
  let api;
  try {
    redis = startRedis();
    await redis.ready();
    api = start(t, process.execPath, ["-r", "ts-node/register", "src/app.ts"], "Server running", {
      cwd: path.join(__dirname, ".."),
      env: { ...process.env, REDIS_HOST: "127.0.0.1", REDIS_PORT: String(redisPort), PORT: String(apiPort) },
    });
    await api.ready();
    const url = `http://127.0.0.1:${apiPort}/ready`;
    await expectReadiness(url, 200);
    await redis.stop();
    await expectReadiness(url, 503);
    redis = startRedis();
    await redis.ready();
    await expectReadiness(url, 200);
  } finally {
    await api?.stop();
    await redis?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
