// Card T4 acceptance: rotating on-disk log with redaction and an auth audit trail.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync, readdirSync, statSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { startPlugin, bridgeRequest, readRepoFile, repoFileExists, sleep, TEST_TOKEN } from "./harness.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

async function loadLoggerModule() {
  assert.ok(repoFileExists("lib/logger.js"), "lib/logger.js must exist");
  const mod = await import(pathToFileURL(join(REPO_ROOT, "lib", "logger.js")).href);
  assert.equal(typeof mod.createLogger, "function", "lib/logger.js must export createLogger");
  assert.equal(typeof mod.redact, "function", "lib/logger.js must export redact");
  return mod;
}

// ---------- 1. Logger module ----------

test("logger writes timestamped, levelled lines", async () => {
  const { createLogger } = await loadLoggerModule();
  const dir = mkdtempSync(join(tmpdir(), "dsh-ct-log-"));
  try {
    const log = createLogger({ dir, fileName: "t.log" });
    log.info("hello info");
    log.warn("hello warn");
    log.error("hello error");
    const text = readFileSync(join(dir, "t.log"), "utf8");
    const lines = text.trim().split(/\r?\n/);
    assert.equal(lines.length, 3);
    assert.match(lines[0], /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/, "line must start with an ISO timestamp");
    assert.match(lines[0], /\bINFO\b.*hello info/);
    assert.match(lines[1], /\bWARN\b.*hello warn/);
    assert.match(lines[2], /\bERROR\b.*hello error/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("logger rotates by size and keeps at most 3 files", async () => {
  const { createLogger } = await loadLoggerModule();
  const dir = mkdtempSync(join(tmpdir(), "dsh-ct-log-"));
  try {
    const log = createLogger({ dir, fileName: "r.log", maxBytes: 400, keep: 3 });
    for (let i = 0; i < 200; i++) log.info(`line ${i} ${"x".repeat(30)}`);
    const files = readdirSync(dir).sort();
    assert.deepEqual(files, ["r.1.log", "r.2.log", "r.log"], `unexpected files: ${files.join(", ")}`);
    for (const f of files) {
      assert.ok(statSync(join(dir, f)).size <= 400 + 200, `${f} is larger than the rotation limit`);
    }
    assert.match(readFileSync(join(dir, "r.log"), "utf8"), /line 199/, "newest line must be in the current file");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("logger redacts dynamic secrets and known secret patterns", async () => {
  const { createLogger, redact } = await loadLoggerModule();
  assert.equal(redact("a SUPERSECRET b", ["SUPERSECRET"]), "a *** b");
  const samples = [
    "Cookie: dsh-auth-abcDEF123=v1.eyJ2ZXJzaW9uIjoxfQ.c2lnbmF0dXJl; other=1",
    "dsh-bridge-session=v1.eyJ2IjoxfQ.c2ln",
    "Cookie: a=1; dsh-cloud-tunnel-session=cred_ABCDEFGHIJKLMNOPQRSTUVWX",
    "X-DSH-Bridge-Token: tok_ABCDEFGHIJKLMNOPQRSTUVWX",
    "Authorization: Bearer abc.def.ghi",
    "url?token=tok_ABCDEFGHIJKLMNOPQRSTUVWX&x=1"
  ];
  for (const s of samples) {
    const out = redact(s, []);
    for (const leak of ["v1.eyJ2ZXJzaW9uIjoxfQ.c2lnbmF0dXJl", "v1.eyJ2IjoxfQ.c2ln", "cred_ABCDEFGHIJKLMNOPQRSTUVWX", "tok_ABCDEFGHIJKLMNOPQRSTUVWX", "abc.def.ghi"]) {
      assert.ok(!out.includes(leak), `redact() leaked ${leak} from: ${s} → ${out}`);
    }
  }
  const dir = mkdtempSync(join(tmpdir(), "dsh-ct-log-"));
  try {
    const log = createLogger({ dir, fileName: "s.log", getSecrets: () => ["DYNAMIC_SECRET_42"] });
    log.warn("value DYNAMIC_SECRET_42 here");
    const text = readFileSync(join(dir, "s.log"), "utf8");
    assert.ok(!text.includes("DYNAMIC_SECRET_42"));
    assert.match(text, /value \*\*\* here/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------- 2. Plugin integration ----------

let h;
let logPath;
const readLog = () => (existsSync(logPath) ? readFileSync(logPath, "utf8") : "");

before(async () => {
  h = await startPlugin();
  assert.ok(await h.waitForBridge(), "bridge should start listening on 127.0.0.1");
  logPath = join(h.dshHome, "logs", "dsh-cloud-tunnel.log");
});
after(async () => { await h.dispose(); });

test("plugin writes a startup line with its version and the bridge listen address", async () => {
  await sleep(200);
  const pkg = JSON.parse(readRepoFile("package.json"));
  const text = readLog();
  assert.ok(text.length > 0, `log file must exist at ${logPath}`);
  assert.ok(text.includes(`v${pkg.version}`), "startup line must contain the plugin version");
  assert.match(text, /127\.0\.0\.1:\d+/, "log must record the bridge listen address");
});

test("failed and successful bridge logins are audited without leaking the token", async () => {
  await bridgeRequest(h.localPort, {
    path: "/audit-fail-path",
    headers: { "X-DSH-Bridge-Token": "WRONG_TOKEN_VALUE_1234567890" }
  });
  await bridgeRequest(h.localPort, {
    path: "/audit-proxy-path",
    headers: { "X-DSH-Bridge-Token": "WRONG_TOKEN_VALUE_1234567890", "X-Real-IP": "198.51.100.9" }
  });
  await bridgeRequest(h.localPort, { path: "/audit-ok-path", headers: { "X-DSH-Bridge-Token": h.token } });
  await sleep(100);
  const text = readLog();
  const failLines = text.split(/\r?\n/).filter((l) => l.includes("/audit-fail-path"));
  assert.ok(failLines.length >= 1, "a failed login must be logged with its path");
  assert.match(failLines[0], /\b(WARN|AUDIT)\b/);
  assert.match(failLines[0], /127\.0\.0\.1|::1|::ffff:127\.0\.0\.1/, "direct client address must be logged");
  const proxyLine = text.split(/\r?\n/).find((l) => l.includes("/audit-proxy-path"));
  assert.ok(proxyLine && proxyLine.includes("198.51.100.9"), "X-Real-IP from the local Nginx tunnel must be logged as the client IP");
  assert.ok(text.split(/\r?\n/).some((l) => l.includes("/audit-ok-path")), "a successful token login must be logged");
  assert.ok(!text.includes("WRONG_TOKEN_VALUE_1234567890"), "rejected token values must not be logged");
  assert.ok(!text.includes(TEST_TOKEN), "the bridge token must never be logged");
});

test("token rotation is logged and the new token is not", async () => {
  const r = await h.adminPost("/api/cloud-tunnel/rotate-token", {});
  assert.equal(r.status, 200);
  await sleep(100);
  const text = readLog();
  assert.match(text, /rotat/i, "token rotation must be logged");
  assert.ok(!text.includes(r.body.bridgeToken), "new token must not be logged");
  h.token = r.body.bridgeToken;
});

test("no cookie values or DSH credential reach the log", async () => {
  const echoed = await bridgeRequest(h.localPort, { path: "/cookie-check", headers: { "X-DSH-Bridge-Token": h.token } });
  await sleep(100);
  const text = readLog();
  assert.ok(!/dsh-bridge-session=v1\.[A-Za-z0-9_-]{10,}/.test(text), "bridge session cookies must not be logged");
  const cred = echoed.json.headers.cookie.match(/dsh-cloud-tunnel-session=([A-Za-z0-9_-]{43})/)[1];
  assert.ok(!text.includes(cred), "internal DSH credential must not be logged");
});

test("index.js routes its output through the logger", () => {
  const index = readRepoFile("index.js");
  assert.ok(/from\s+["']\.\/lib\/logger\.js["']/.test(index), "index.js must import ./lib/logger.js");
  const consoleCalls = (index.match(/console\.(log|warn|error|info)\(/g) || []).length;
  assert.ok(consoleCalls === 0, `index.js still has ${consoleCalls} direct console.* calls; use the logger (it may echo to console itself)`);
});
