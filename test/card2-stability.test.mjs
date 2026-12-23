// Card T2 acceptance: tunnel/bridge stability fixes.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { createServer as createNetServer } from "node:net";
import { pathToFileURL } from "node:url";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  startPlugin, getFreePort, bridgeRequest, openUpgrade, waitForClose, canConnect, readRepoFile, repoFileExists, sleep
} from "./harness.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// ---------- 1. SSH failure classification (pure module) ----------

test("lib/ssh-failure.js exists and is shipped with the plugin", () => {
  assert.ok(repoFileExists("lib/ssh-failure.js"), "lib/ssh-failure.js must exist");
  const pkg = JSON.parse(readRepoFile("package.json"));
  assert.ok(Array.isArray(pkg.files) && pkg.files.some((f) => f === "lib" || f === "lib/" || f.startsWith("lib/")),
    "package.json files must include lib/ so GitHub installs ship it");
});

async function loadClassifier() {
  const mod = await import(pathToFileURL(join(REPO_ROOT, "lib", "ssh-failure.js")).href);
  assert.equal(typeof mod.classifySshFailure, "function", "lib/ssh-failure.js must export classifySshFailure");
  return mod.classifySshFailure;
}

test("DNS failures are retryable (network may not be ready after boot/wake)", async () => {
  const classify = await loadClassifier();
  for (const stderr of [
    "ssh: Could not resolve hostname dsh.example.com: No such host is known. \r\n",
    "ssh: Could not resolve hostname dsh.example.com: Temporary failure in name resolution\n",
    "ssh: Could not resolve hostname dsh.example.com: Name or service not known\n"
  ]) {
    const r = classify(stderr, 255, "58001");
    assert.equal(r.retryable, true, `should retry: ${stderr.trim()}`);
    assert.equal(typeof r.message, "string");
    assert.ok(r.message.length > 0);
  }
});

test("deterministic failures stay non-retryable", async () => {
  const classify = await loadClassifier();
  assert.equal(classify("tunnel@1.2.3.4: Permission denied (publickey).\n", 255, "58001").retryable, false);
  assert.equal(classify("Host key verification failed.\n", 255, "58001").retryable, false);
  assert.equal(classify("@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@\n", 255, "58001").retryable, false);
});

test("transient failures are retryable and debug lines are ignored", async () => {
  const classify = await loadClassifier();
  const r1 = classify("debug1: Connecting to x\nError: remote port forwarding failed for listen port 58001\n", 255, "58001");
  assert.equal(r1.retryable, true);
  assert.match(r1.message, /58001/);
  assert.equal(classify("ssh: connect to host 1.2.3.4 port 22: Connection timed out\n", 255, "58001").retryable, true);
  assert.equal(classify("ssh: connect to host 1.2.3.4 port 22: Connection refused\n", 255, "58001").retryable, true);
  assert.equal(classify("", 255, "58001").retryable, true);
});

test("index.js uses the shared classifier instead of an inline copy", () => {
  const index = readRepoFile("index.js");
  assert.ok(/from\s+["']\.\/lib\/ssh-failure\.js["']/.test(index), "index.js must import ./lib/ssh-failure.js");
  assert.ok(!/function classifySshFailure\s*\(/.test(index), "inline classifySshFailure must be removed from index.js");
});

test("orphan ssh cleanup gives PowerShell at least 10 seconds", () => {
  const index = readRepoFile("index.js");
  const m = index.match(/Win32_Process[\s\S]{0,600}?timeout:\s*(\d+)/);
  assert.ok(m, "could not find the PowerShell orphan-cleanup execFile call");
  assert.ok(Number(m[1]) >= 10000, `PowerShell cleanup timeout is ${m[1]}ms, expected >= 10000`);
});

// ---------- 2. Bridge lifecycle (plugin under the fake DSH) ----------

let h;
let busyPort;
let blocker;

before(async () => {
  // Occupy the bridge port before the plugin starts, like a previous DSH process that has not exited yet.
  busyPort = await getFreePort();
  blocker = createNetServer();
  await new Promise((r) => blocker.listen(busyPort, "127.0.0.1", r));
  h = await startPlugin({ config: { localPort: busyPort } });
});
after(async () => {
  try { blocker.close(); } catch {}
  await h.dispose();
});

test("bridge retries when its port is busy at startup and comes up once the port is free", async () => {
  await sleep(300);
  const s1 = await h.adminGet("/api/cloud-tunnel/status");
  assert.equal(s1.body.bridgeActive, false, "bridge cannot be active while the port is taken");
  assert.ok(s1.body.bridgeError, "status should report bridgeError while waiting");
  await new Promise((r) => blocker.close(r)); // free the port ~0.3s after start
  assert.ok(await h.waitForBridge(12000), "bridge must come up by itself after the port is freed (retry with backoff)");
  const s2 = await h.adminGet("/api/cloud-tunnel/status");
  assert.equal(s2.body.bridgeActive, true);
  assert.ok(!s2.body.bridgeError, "bridgeError must be cleared after a successful retry");
});

test("rotating the token closes already-open WebSocket connections", async () => {
  const { socket, statusLine } = await openUpgrade(h.localPort, { "X-DSH-Bridge-Token": h.token });
  assert.match(statusLine, /101/);
  const r = await h.adminPost("/api/cloud-tunnel/rotate-token");
  assert.equal(r.status, 200);
  assert.ok(r.body.bridgeToken && r.body.bridgeToken !== h.token);
  assert.equal(await waitForClose(socket, 3000), true, "existing WebSocket must be destroyed after token rotation");
  const oldTok = await bridgeRequest(h.localPort, { path: "/", headers: { "X-DSH-Bridge-Token": h.token } });
  assert.equal(oldTok.status, 401, "old token must be rejected");
  const newTok = await bridgeRequest(h.localPort, { path: "/", headers: { "X-DSH-Bridge-Token": r.body.bridgeToken } });
  assert.equal(newTok.status, 200, "new token must work");
  h.token = r.body.bridgeToken;
});

/** Start a POST through the bridge with the current token and hold back its last byte until finish(). */
async function holdRequest(path, body) {
  const req = httpRequest({
    host: "127.0.0.1", port: h.localPort, method: "POST", path,
    headers: {
      Host: `127.0.0.1:${h.localPort}`, "X-DSH-Bridge-Token": h.token,
      "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body)
    }
  });
  const answer = new Promise((resolve) => {
    req.on("response", (res) => { let text = ""; res.on("data", (c) => { text += c; }); res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text })); });
    req.on("error", (error) => resolve({ status: 0, headers: {}, text: error.code || error.message }));
  });
  const seen = h.upstream.requests.length;
  req.write(body.slice(0, -1));
  for (let i = 0; i < 100 && h.upstream.requests.length === seen; i += 1) await sleep(20);
  assert.equal(h.upstream.requests.length, seen + 1, "precondition: the request must have reached DSH");
  return { answer, finish: () => { try { req.end(body.slice(-1)); } catch {} } };
}

async function rotateToken() {
  const r = await h.adminPost("/api/cloud-tunnel/rotate-token", {});
  assert.equal(r.status, 200);
  h.token = r.body.bridgeToken;
}

test("rotating the token cuts off a request that is still under way, without giving it a session", async () => {
  const held = await holdRequest("/slow", "ab");
  await rotateToken();
  held.finish();
  const r = await held.answer;
  assert.equal(r.status, 401);
  assert.equal(r.headers["set-cookie"], undefined);
});

test("settings an old device was still sending when the token was rotated are not saved", async () => {
  const before = h.readConfigFile().publicUrl;
  const held = await holdRequest("/api/cloud-tunnel/config", JSON.stringify({ publicUrl: "https://old-device.example" }));
  await rotateToken();
  held.finish();
  assert.equal((await held.answer).status, 401);
  await sleep(200);
  assert.equal(h.readConfigFile().publicUrl, before);
});

test("a status read under way during a rotation never reveals the new token", async () => {
  // DSH takes its time to admit the old device's request; the rotation happens meanwhile.
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  h.setAdmit(async (req) => {
    if (!req.headers["x-harness-admin"]) await gate;
    return { peer: { principal: "owner" } };
  });
  try {
    const seen = h.upstream.requests.length;
    const old = bridgeRequest(h.localPort, { path: "/api/cloud-tunnel/status", headers: { "X-DSH-Bridge-Token": h.token } });
    for (let i = 0; i < 100 && h.upstream.requests.length === seen; i += 1) await sleep(20);
    await rotateToken();
    release();
    const r = await old;
    assert.equal(r.status, 401);
    assert.ok(!r.text.includes(h.token));
  } finally { release(); h.resetAdmit(); }
});

test("a phone that rotates the token itself still gets the new one", async () => {
  const post = (token) => bridgeRequest(h.localPort, {
    method: "POST", path: "/api/cloud-tunnel/rotate-token", body: {},
    headers: { "X-DSH-Bridge-Token": token, "Content-Type": "application/json" }
  });
  const old = h.token;
  const r = await post(old);
  assert.equal(r.status, 200);
  assert.ok(r.json.bridgeToken && r.json.bridgeToken !== old);
  h.token = r.json.bridgeToken;
  assert.equal((await bridgeRequest(h.localPort, { path: "/", headers: { "X-DSH-Bridge-Token": h.token } })).status, 200);
  // The number that exempts the rotating request comes from the bridge, never from the client.
  const echoed = await bridgeRequest(h.localPort, { path: "/echo", headers: { "X-DSH-Bridge-Token": h.token, "X-DSH-Bridge-Request": "mine" } });
  assert.match(echoed.json.headers["x-dsh-bridge-request"], /^[0-9a-f]{24}$/);
});

test("changing the bridge port closes open WebSockets and listens on the new port", async () => {
  const { socket, statusLine } = await openUpgrade(h.localPort, { "X-DSH-Bridge-Token": h.token });
  assert.match(statusLine, /101/);
  const newPort = await getFreePort();
  const r = await h.adminPost("/api/cloud-tunnel/config", { localPort: newPort });
  assert.equal(r.status, 200);
  assert.equal(await waitForClose(socket, 3000), true, "WebSocket on the old bridge must be destroyed");
  assert.equal(await canConnect("127.0.0.1", newPort), true, "bridge must listen on the new port");
  h.localPort = newPort;
});

test("bridge follows DSH when its webServer restarts on a new port", async () => {
  assert.ok(await canConnect("127.0.0.1", h.localPort), "precondition: the bridge must already be up before DSH restarts");
  const before = await bridgeRequest(h.localPort, { path: "/before-restart", headers: { "X-DSH-Bridge-Token": h.token } });
  assert.equal(before.json && before.json.upstreamId, "u1", "precondition: bridge proxies to the first DSH port");
  await h.reinject("u2");
  await sleep(200);
  const r = await bridgeRequest(h.localPort, { path: "/after-restart", headers: { "X-DSH-Bridge-Token": h.token } });
  assert.equal(r.status, 200, `expected 200 from the new DSH port, got ${r.status}`);
  assert.equal(r.json && r.json.upstreamId, "u2", "requests must be proxied to the new DSH port");
});
