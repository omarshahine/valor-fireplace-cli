const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");
const { FlameHeight, FlameHeightUtils } = require("../dist/models/flameHeight");
const { FireplaceCliController } = require("../dist/controllers/fireplaceCliController");
const { OperationMode } = require("../dist/models/operationMode");

async function cli(args, { config = {}, env = {}, fail = false } = {}) {
  const calls = [], errors = [];
  let exitCode;
  class Controller {
    constructor(ip) { calls.push(["address", ip]); }
    async turnOn() { if (fail) throw Error("control failed"); }
    async turnOff() { if (fail) throw Error("control failed"); }
    async getStatus() { if (fail) throw Error("control failed"); }
    async setMode() { if (fail) throw Error("control failed"); }
    async setTemperature() { if (fail) throw Error("control failed"); }
  }
  const explorer = {
    async probe(ip, timeout) { calls.push(["probe", ip, timeout]); return { reachable: true }; },
    async sendRaw(ip, hex, options) { calls.push(["raw", ip, hex, options]); return { sentHex: hex, receivedBytes: 0, framedPackets: [] }; },
    tail(ip, cb, interval) { calls.push(["watch", ip, interval]); return { done: fail ? Promise.reject(Error("watch failed")) : Promise.resolve(), stop() {} }; },
  };
  const realRequire = require;
  const sandbox = {
    require(id) {
      if (id.endsWith("fireplaceCliController")) return { FireplaceCliController: Controller };
      if (id.endsWith("protocolExplorer")) return { ProtocolExplorer: explorer };
      if (id.endsWith("configReader")) return { ConfigReader: { readConfig: () => ({ temperatureUnit: "F", ...config }) } };
      return realRequire("../dist/" + id);
    },
    exports: {}, Buffer,
    console: { log() {}, error(...items) { errors.push(items.join(" ")); } },
    process: { argv: ["node", "cli", ...args], env, on() {}, exit(code) { exitCode ??= code; throw Error("EXIT"); } },
  };
  try { vm.runInNewContext(fs.readFileSync(require.resolve("../dist/cli"), "utf8").replace("main();", "globalThis.result = main();"), sandbox); await sandbox.result; } catch (err) { if (err.message !== "EXIT") throw err; }
  return { calls, errors, exitCode };
}

test("flame percentages use only commandable steps in both directions", () => {
  assert.equal(FlameHeightUtils.ofPercentage(1), FlameHeight.Step11);
  assert.equal(FlameHeightUtils.ofPercentage(0.99), FlameHeight.Step11);
  assert.equal(FlameHeightUtils.toPercentage(FlameHeight.Step11), 1);
  assert.equal(FlameHeightUtils.ofPercentage(0), FlameHeight.Step0);
  for (const value of [-1, 2, NaN, Infinity]) assert.throws(() => FlameHeightUtils.ofPercentage(value));
  assert.throws(() => FlameHeightUtils.toPercentage(FlameHeight.StepUndefined));
});

test("explicit address overrides environment and config for all command shapes", async () => {
  for (const args of [["status"], ["mode", "manual"], ["temp", "72"], ["probe", "--timeout=23"], ["watch", "--interval=23"], ["raw", "3033", "--add-etx"]]) {
    const result = await cli([...args, "192.0.2.3"], { env: { FIREPLACE_IP: "192.0.2.1" }, config: { ip: "192.0.2.2" } });
    assert.equal(result.calls[0][1], "192.0.2.3", args.join(" "));
    const invalid = await cli([...args, "bad-address"], { config: { ip: "192.0.2.2" } });
    assert.equal(invalid.exitCode, 1);
    assert.equal(invalid.calls.length, 0);
  }
  assert.equal((await cli(["temp", "72"], { config: { ip: "192.0.2.2" } })).calls[0][1], "192.0.2.2");
});

test("diagnostic durations reject malformed or overflowing values before network access", async () => {
  for (const [command, option] of [["probe", "timeout"], ["raw", "timeout"], ["watch", "interval"]]) {
    for (const value of ["", "0", "-1", "1.5", "12junk", "2147483648", "Infinity", "true"]) {
      const args = [command, ...(command === "raw" ? ["303303"] : []), `--${option}=${value}`];
      const result = await cli(args, { config: { ip: "192.0.2.1" } });
      assert.equal(result.exitCode, 1, args.join(" "));
      assert.equal(result.calls.length, 0);
    }
    const missing = await cli([command, ...(command === "raw" ? ["303303"] : []), `--${option}`], { config: { ip: "192.0.2.1" } });
    assert.equal(missing.exitCode, 1);
  }
});

test("mode changes await flame writes and preserve Eco ordering", async () => {
  for (const mode of [OperationMode.Manual, OperationMode.Eco]) {
    const controller = new FireplaceCliController("192.0.2.1");
    controller.lastStatus = { mode: OperationMode.Temperature, targetTemperature: 36, guardFlameOn: true };
    const events = [];
    controller.delay = async ms => { events.push(ms); };
    controller.sendCommand = async msg => { events.push(msg); return true; };
    await controller.setModeInternal(mode);
    assert.equal(events.at(-2), "3136464603");
    assert.equal(events.at(-1), 1000);
    if (mode === OperationMode.Eco) assert.ok(events.indexOf("4233303103") < events.lastIndexOf("3136464603"));
    controller.sendCommand = async () => { throw Error("write failed"); };
    await assert.rejects(controller.setModeInternal(mode), /write failed/);
  }
});

test("public control operations reject missing status and unsuccessful transitions", async () => {
  for (const method of ["turnOn", "turnOff", "getStatus", "setMode", "setTemperature"]) {
    const controller = new FireplaceCliController("192.0.2.1");
    controller.delay = async () => {};
    controller.refreshStatus = async () => undefined;
    controller.setModeInternal = async () => false;
    await assert.rejects(controller[method](method === "setMode" ? OperationMode.Manual : 20), undefined, method);
  }
});

test("watch rejects socket failures and unexpected closes, explicit stop succeeds", async () => {
  const net = require("node:net");
  const Original = net.Socket;
  let socket;
  class FakeSocket extends EventEmitter {
    constructor() { super(); socket = this; }
    connect() {}
    destroy() { this.emit("close"); }
    write() { return true; }
  }
  net.Socket = FakeSocket;
  try {
    const { ProtocolExplorer } = require("../dist/controllers/protocolExplorer");
    let handle = ProtocolExplorer.tail("192.0.2.1", () => {});
    const rejected = assert.rejects(handle.done, /connection failed/);
    socket.emit("error", Error("connection failed")); socket.emit("close");
    await rejected;
    handle = ProtocolExplorer.tail("192.0.2.1", () => {});
    const closed = assert.rejects(handle.done, /closed/);
    socket.emit("close"); await closed;
    handle = ProtocolExplorer.tail("192.0.2.1", () => {});
    handle.stop(); await handle.done;
  } finally { net.Socket = Original; }
});

test("CLI reports control and watch exceptions as failures", async () => {
  for (const command of ["on", "off", "status", "watch"]) {
    const result = await cli([command, "192.0.2.1"], { fail: true });
    assert.equal(result.exitCode, 1);
    assert.match(result.errors.join(" "), /failed/);
  }
});

test("raw documentation matches opt-in ETX and quick-start config is valid", () => {
  const source = fs.readFileSync("src/cli.ts", "utf8");
  assert.doesNotMatch(source, /\[--no-etx\]/);
  assert.match(source, /raw 3033 --add-etx/);
  const readme = fs.readFileSync("README.md", "utf8");
  const example = readme.match(/FIREPLACE_IP=.*\nTEMPERATURE_UNIT=.*|FIREPLACE_IP=.*\n#.*\nTEMPERATURE_UNIT=.*/)[0];
  for (const line of example.split("\n").filter(line => !line.startsWith("#"))) assert.doesNotMatch(line, /#/);
});

test("pack builds from source and start works without development dependencies", () => {
  const pkg = require("../package.json");
  assert.equal(pkg.scripts.prepack, "npm run build");
  assert.equal(pkg.scripts.prepublishOnly, undefined);
  assert.equal(pkg.scripts.start, "node dist/cli.js");
  assert.ok(pkg.scripts.dev);
  assert.doesNotMatch(pkg.scripts.build, /chmod/);
});


test("mode completion waits for the delayed final write, including write failure", async () => {
  for (const mode of [OperationMode.Manual, OperationMode.Eco]) {
    for (const fail of [false, true]) {
      const controller = new FireplaceCliController("192.0.2.1");
      controller.lastStatus = { mode: OperationMode.Temperature, targetTemperature: 20, guardFlameOn: true };
      let releaseDelay;
      const delayed = new Promise(resolve => { releaseDelay = resolve; });
      let reachedDelay;
      const reached = new Promise(resolve => { reachedDelay = resolve; });
      controller.delay = async ms => { if (ms === 10000 || ms === 8000) { reachedDelay(); await delayed; } };
      const commands = [];
      controller.sendCommand = async msg => {
        commands.push(msg);
        if (fail && msg.startsWith("3136") && msg !== "3136464603") throw Error("final write failed");
        return true;
      };
      let completed = false;
      const operation = controller.setModeInternal(mode).finally(() => { completed = true; });
      const outcome = fail ? assert.rejects(operation, /final write failed/) : operation;
      await reached;
      await Promise.resolve();
      assert.equal(completed, false);
      releaseDelay();
      await outcome;
      assert.equal(commands.at(-1), "3136433503");
    }
  }
});

test("public operations reject failed transitions even with available status", async () => {
  for (const method of ["turnOn", "turnOff", "setMode", "setTemperature"]) {
    const controller = new FireplaceCliController("192.0.2.1");
    controller.lastStatus = { mode: OperationMode.Manual, guardFlameOn: true };
    controller.refreshStatus = async () => controller.lastStatus;
    controller.delay = async () => {};
    controller.formatStatus = () => "synthetic status";
    controller.setModeInternal = async () => false;
    await assert.rejects(controller[method](method === "setMode" ? OperationMode.Eco : 20), /did not complete/);
  }
});

test("valid diagnostic durations and omitted defaults retain their values", async () => {
  for (const [command, option, fallback] of [["probe", "timeout", 5000], ["raw", "timeout", 2000], ["watch", "interval", 5000]]) {
    for (const value of [undefined, "1", "2147483647"]) {
      const args = [command, ...(command === "raw" ? ["303303"] : []), ...(value ? [`--${option}=${value}`] : [])];
      const result = await cli(args, { config: { ip: "192.0.2.1" } });
      const call = result.calls[0];
      assert.equal(command === "raw" ? call[3].timeoutMs : call[2], value ? Number(value) : fallback);
      assert.equal(result.exitCode, 0);
    }
  }
});

test("executable-bit helper skips Windows and preserves POSIX executable mode", () => {
  const source = fs.readFileSync("scripts/set-executable.cjs", "utf8");
  for (const platform of ["win32", "linux", "darwin"]) {
    const calls = [];
    vm.runInNewContext(source, { process: { platform }, require: () => ({ chmodSync: (...args) => calls.push(args) }) });
    assert.deepEqual(calls, platform === "win32" ? [] : [["dist/cli.js", 0o755]]);
  }
});

test("clean source packs an executable CLI that starts in a production install", () => {
  const os = require("node:os");
  const path = require("node:path");
  const { execFileSync } = require("node:child_process");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "valor-pack-test-"));
  const source = path.join(root, "source"), install = path.join(root, "install");
  try {
    fs.mkdirSync(source); fs.mkdirSync(install);
    for (const entry of ["package.json", "package-lock.json", "tsconfig.json", "src", "scripts"]) {
      fs.cpSync(entry, path.join(source, entry), { recursive: true });
    }
    fs.symlinkSync(path.resolve("node_modules"), path.join(source, "node_modules"), "junction");
    assert.equal(fs.existsSync(path.join(source, "dist")), false);
    const npm = process.platform === "win32" ? "npm.cmd" : "npm";
    const output = execFileSync(npm, ["pack", "--json"], { cwd: source, encoding: "utf8" });
    const pack = JSON.parse(output.slice(output.indexOf("[")))[0];
    assert.ok(pack.files.some(file => file.path === "dist/cli.js"));
    execFileSync(npm, ["install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", path.join(source, pack.filename)], { cwd: install, encoding: "utf8" });
    const installed = path.join(install, "node_modules", "valor-fireplace-cli");
    assert.equal(fs.existsSync(path.join(installed, "node_modules", "typescript")), false);
    const help = execFileSync(npm, ["start", "--", "--help"], { cwd: installed, encoding: "utf8" });
    assert.match(help, /Usage: valor-cli/);
    if (process.platform !== "win32") assert.ok(fs.statSync(path.join(installed, "dist", "cli.js")).mode & 0o111);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test("raw preserves split hex input and opt-in terminators", async () => {
  const result = await cli(["raw", "30", "33", "--add-etx", "192.0.2.3"], { config: { ip: "192.0.2.2" } });
  assert.equal(result.calls[0][1], "192.0.2.3");
  assert.equal(result.calls[0][2], "3033");
  assert.equal(result.calls[0][3].appendEtx, true);
  const defaults = await cli(["raw", "303303"], { config: { ip: "192.0.2.2" } });
  assert.equal(defaults.calls[0][3].appendEtx, false);
});

test("controller waits for socket write callbacks and propagates write errors", async () => {
  const controller = new FireplaceCliController("192.0.2.1");
  let callback;
  controller.ensureClient = async () => ({ write(packet, done) { callback = done; return false; } });
  let settled = false;
  const pending = controller.sendCommand("303303").then(value => { settled = true; return value; });
  await Promise.resolve();
  assert.equal(settled, false);
  callback();
  assert.equal(await pending, true);
  const failed = controller.sendCommand("303303");
  await Promise.resolve();
  callback(Error("socket write failed"));
  await assert.rejects(failed, /socket write failed/);
});


test("empty environment address falls back to configured address", async () => {
  const result = await cli(["status"], { env: { FIREPLACE_IP: "" }, config: { ip: "192.0.2.2" } });
  assert.equal(result.exitCode, 0);
  assert.equal(result.calls[0][1], "192.0.2.2");
});

test("failed ignition write clears the in-progress flag so ignition can retry", async () => {
  const controller = new FireplaceCliController("192.0.2.1");
  controller.sendCommand = async () => { throw Error("ignition write failed"); };
  await assert.rejects(controller.igniteFireplace(), /ignition write failed/);
  assert.equal(controller.igniting, false);
  let writes = 0;
  controller.sendCommand = async () => { writes++; return true; };
  controller.waitForTransition = async () => true;
  controller.refreshStatus = async () => undefined;
  assert.equal(await controller.igniteFireplace(), true);
  assert.equal(writes, 1);
});


test("CLI names rejected address tokens before opening a connection", async () => {
  for (const args of [["status"], ["mode", "eco"], ["temp", "72"], ["probe"], ["watch"], ["raw", "30", "33"]]) {
    const invalid = await cli([...args, "bad-address"], { config: { ip: "192.0.2.1" } });
    assert.equal(invalid.exitCode, 1);
    assert.match(invalid.errors.join(" "), /Invalid IP address 'bad-address'/);
    assert.equal(invalid.calls.length, 0);
    if (args[0] !== "raw") {
      const extra = await cli([...args, "192.0.2.1", "extra-token"]);
      assert.equal(extra.exitCode, 1);
      assert.match(extra.errors.join(" "), /Unexpected argument 'extra-token'/);
      assert.equal(extra.calls.length, 0);
    }
  }
});

test("failed shutdown write clears the in-progress flag so shutdown can retry", async () => {
  const controller = new FireplaceCliController("192.0.2.1");
  controller.sendCommand = async () => { throw Error("shutdown write failed"); };
  await assert.rejects(controller.guardFlameOff(), /shutdown write failed/);
  assert.equal(controller.shuttingDown, false);
  let writes = 0;
  controller.sendCommand = async () => { writes++; return true; };
  controller.waitForTransition = async () => true;
  assert.equal(await controller.guardFlameOff(), true);
  assert.equal(writes, 1);
});

test("mode transition failure prints final appliance status before rejecting", async () => {
  const controller = new FireplaceCliController("192.0.2.1");
  const events = [];
  controller.requireStatus = async () => { events.push("status"); return {}; };
  controller.setModeInternal = async () => false;
  controller.delay = async () => {};
  controller.formatStatus = () => { events.push("formatted"); return "synthetic status"; };
  controller.closeConnection = () => { events.push("closed"); };
  const originalLog = console.log;
  console.log = message => events.push(message);
  try {
    await assert.rejects(controller.setMode(OperationMode.Eco), /Mode change did not complete/);
  } finally {
    console.log = originalLog;
  }
  assert.equal(events.filter(event => event === "status").length, 2);
  assert.ok(events.indexOf("synthetic status") < events.indexOf("closed"));
  assert.ok(events.includes("synthetic status"));
  assert.ok(!events.some(event => String(event).includes("✓ Mode set")));
});


test("final status failure preserves an incomplete mode transition error", async () => {
  for (const ok of [false, true]) {
    const controller = new FireplaceCliController("192.0.2.1");
    let reads = 0;
    let closed = false;
    controller.requireStatus = async () => {
      if (++reads === 1) return {};
      throw Error("final status unavailable");
    };
    controller.setModeInternal = async () => ok;
    controller.delay = async () => {};
    controller.closeConnection = () => { closed = true; };
    await assert.rejects(controller.setMode(OperationMode.Eco),
      ok ? /final status unavailable/ : /Mode change did not complete/);
    assert.equal(reads, 2);
    assert.equal(closed, true);
  }
});


test("CLI rejects a missing address before opening a connection", async () => {
  const result = await cli(["status"]);
  assert.equal(result.exitCode, 1);
  assert.ok(result.errors.includes("Error: Missing IP address."));
  assert.equal(result.calls.length, 0);
});
