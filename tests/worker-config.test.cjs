const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const { test } = require("node:test");

const message = /Set EMAIL_USER and EMAIL_PASS before starting the notification worker/;

test("the notification worker exits before taking jobs with incomplete SMTP credentials", () => {
  for (const [user, password] of [["", "test-only"], ["sender@example.com", "   "]]) {
    const result = spawnSync(process.execPath, ["-r", "ts-node/register", "src/worker.ts"], {
      cwd: path.join(__dirname, ".."),
      encoding: "utf8",
      timeout: 15000,
      env: { ...process.env, EMAIL_USER: user, EMAIL_PASS: password },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, message);
    assert.doesNotMatch(result.stdout, /Worker started/);
  }
});
