// Card T7 acceptance: fixes from the first independent review of the PC plugin.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer as createNetServer } from "node:net";
import { writeFileSync, readFileSync, existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { startPlugin, getFreePort, canConnect, readRepoFile, sleep } from "./harness.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// ---------- static / pure checks ----------

test("SSH failure messages point at the plugin's own known_hosts and no longer mention passwords", async () => {
  const { classifySshFailure } = await import(pathToFileURL(join(REPO_ROOT, "lib", "ssh-failure.js")).href);
  const hk = classifySshFailure("Host key verification failed.\n", 255, "58001");
  assert.equal(hk.retryable, false);
  assert.match(hk.message, /cloud-tunnel-known_hosts/, "host-key message must name ~/.dsh/cloud-tunnel-known_hosts");
  const auth = classifySshFailure("tunnel@1.2.3.4: Permission denied (publickey).\n", 255, "58001");
  assert.ok(!/密码/.test(auth.message), "auth failure message must not mention passwords any more");
});

test("package metadata no longer advertises LAN mode or password login", () => {
  const pkg = JSON.parse(readRepoFile("package.json"));
  for (const [name, text] of [["description", pkg.description], ["dsh.description", pkg.dsh && pkg.dsh.description]]) {
    assert.ok(typeof text === "string" && text.length > 0, `${name} must be set`);
    assert.ok(!/局域网|双轨|密码/.test(text), `${name} still mentions LAN / dual-track / password: ${text}`);
  }
});

// ---------- plugin under the fake DSH ----------

let h;
let busyPort;
let blocker;
let logPath;
const readLog = () => (existsSync(logPath) ? readFileSync(logPath, "utf8") : "");
const sshStarts = () => (readLog().match(/Starting SSH tunnel/g) || []).length;

before(async () => {
  // Bridge port is busy at startup; the tunnel is enabled and points at a closed local port,
  // so any ssh that does get started fails fast with "connection refused" and never leaves the machine.
  busyPort = await getFreePort();
  blocker = createNetServer();
  await new Promise((r) => blocker.listen(busyPort, "127.0.0.1", r));
  const keyDir = mkdtempSync(join(tmpdir(), "dsh-ct-key-"));
  const keyPath = join(keyDir, "id_test");
  writeFileSync(keyPath, "not-a-real-key\n", "utf8");
  const closedSshPort = await getFreePort();
  h = await startPlugin({
    config: {
      localPort: busyPort,
      enabled: true,
      autoStart: true,
      serverHost: "127.0.0.1",
      serverPort: closedSshPort,
      serverUser: "tunnel",
      keyPath
    }
  });
  logPath = join(h.dshHome, "logs", "dsh-cloud-tunnel.log");
});
after(async () => {
  try { blocker.close(); } catch {}
  await h.dispose();
});

// The "Starting SSH tunnel" log line is only written after orphan-process cleanup (can take seconds),
// so the tunnel state from /status is the reliable signal: startSsh() flips it to "connecting" at once.
async function assertTunnelIdle(when) {
  const st = await h.adminGet("/api/cloud-tunnel/status");
  assert.equal(st.body.bridgeActive, false, `${when}: bridge must still be down`);
  assert.ok(!["connecting", "connected"].includes(st.body.status),
    `${when}: ssh must not be started while the bridge is down (status=${st.body.status}); cloud traffic and the token would go to whoever owns the port`);
  assert.match(String(st.body.lastError || ""), /网桥/, `${when}: lastError must tell the user the local bridge is not running (got ${st.body.lastError})`);
}

test("ssh is not started while the local bridge is down, even via reconnect/toggle/config", async () => {
  await sleep(300);
  await assertTunnelIdle("after startup");
  const r1 = await h.adminPost("/api/cloud-tunnel/reconnect", {});
  await assertTunnelIdle("after reconnect");
  const r2 = await h.adminPost("/api/cloud-tunnel/toggle", { enabled: true });
  await assertTunnelIdle("after toggle on");
  const r3 = await h.adminPost("/api/cloud-tunnel/config", { serverHost: "127.0.0.1" });
  await assertTunnelIdle("after config save");
  for (const r of [r1, r2, r3]) assert.ok(r.status < 500 || r.status === 503, `unexpected status ${r.status}`);
  await sleep(300);
  assert.equal(sshStarts(), 0, "no entry point may start ssh while the bridge is not listening");
});

test("once the bridge comes up via retry, ssh starts and the DSH auth self-check runs", async () => {
  await new Promise((r) => blocker.close(r));
  assert.ok(await h.waitForBridge(15000), "bridge must come up after the port is freed");
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && sshStarts() === 0) await sleep(100);
  assert.ok(sshStarts() >= 1, "ssh must be started by the successful bridge retry");
  let st;
  const d2 = Date.now() + 5000;
  do {
    st = await h.adminGet("/api/cloud-tunnel/status");
    if (st.body.dshAuth && st.body.dshAuth.state) break;
    await sleep(100);
  } while (Date.now() < d2);
  assert.ok(st.body.dshAuth, "self-check must also run when the bridge was started by a retry");
  assert.equal(st.body.dshAuth.state, "ok");
  // stop the tunnel again so it does not keep retrying in the background
  const off = await h.adminPost("/api/cloud-tunnel/toggle", { enabled: false });
  assert.equal(off.status, 200);
});

test("admit() results that are not { peer } or a valid HTTP rejection are refused with 503", async () => {
  const cases = [
    [() => { throw new Error("boom"); }, 503],
    [() => true, 503],
    [() => "ok", 503],
    [() => ({ rejection: 0 }), 503],
    [() => ({ rejection: 99999 }), 503],
    [() => ({ rejection: 200 }), 503],
    [() => ({ rejection: 403 }), 403]
  ];
  try {
    for (const [impl, expected] of cases) {
      h.setAdmit(impl);
      const r = await h.adminGet("/api/cloud-tunnel/status");
      assert.equal(r.status, expected, `admit ${impl.toString()} → expected ${expected}, got ${r.status}`);
    }
  } finally { h.resetAdmit(); }
});

test("JSON bodies that are not objects get a 400 instead of hanging", async () => {
  for (const raw of ["null", "false", "[]", "42"]) {
    let r;
    try {
      r = await h.adminPost("/api/cloud-tunnel/config", undefined, {}, { rawBody: raw, timeoutMs: 3000 });
    } catch (e) {
      assert.fail(`body ${raw} must be answered promptly with 400, but the request failed: ${e.message}`);
    }
    assert.equal(r.status, 400, `body ${raw} must be rejected with 400`);
  }
});

test("concurrent config saves leave exactly one bridge listener, on the saved port", async () => {
  const a = await getFreePort();
  const b = await getFreePort();
  const ports = [a, b, a, b, a, b];
  await Promise.all(ports.map((p) => h.adminPost("/api/cloud-tunnel/config", { localPort: p })));
  await sleep(1000);
  const saved = h.readConfigFile().localPort;
  const other = saved === a ? b : a;
  assert.equal(await canConnect("127.0.0.1", saved), true, "bridge must listen on the saved port");
  assert.equal(await canConnect("127.0.0.1", other), false, "no stray listener may remain on the other port");
  h.localPort = saved;
});
