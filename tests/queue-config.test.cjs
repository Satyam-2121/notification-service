const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = readFileSync(path.join(__dirname, "../src/queue.ts"), "utf8");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS },
});

function loadPort(value) {
  const exports = {};
  vm.runInNewContext(outputText, {
    exports,
    process: { env: value === undefined ? {} : { REDIS_PORT: value } },
    require(name) {
      assert.equal(name, "dotenv/config");
      return {};
    },
  });
  return exports.connection.port;
}

test("notification Redis port defaults locally and rejects invalid overrides", () => {
  assert.equal(loadPort(), 6379);
  assert.equal(loadPort("  "), 6379);
  assert.equal(loadPort(" 6380 "), 6380);
  for (const value of ["0", "-1", "65536", "1.5", "invalid", "0x18eb", "6.379e3", "+6379"]) {
    assert.throws(() => loadPort(value), /REDIS_PORT must be an integer between 1 and 65535/);
  }
});
