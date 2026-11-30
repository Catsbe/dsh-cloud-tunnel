// Card T1 acceptance: LAN direct mode is removed. The bridge only ever listens on 127.0.0.1.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startPlugin, bridgeRequest, canConnect, firstNonLoopbackIpv4, readRepoFile } from "./harness.mjs";

let h;
before(async () => {
  // An old config file that still has LAN direct switched on must not re-enable it.
  h = await startPlugin({ config: { lanDirectEnabled: true } });
  assert.ok(await h.waitForBridge(), "bridge should start listening on 127.0.0.1");
});
after(async () => { await h.dispose(); });

test("bridge is not reachable on a non-loopback interface even if old config enables LAN", async (t) => {
  const ip = firstNonLoopbackIpv4();
  if (!ip) {
    t.skip("no non-loopback IPv4 on this machine");
    return;
  }
  assert.equal(await canConnect(ip, h.localPort), false, `bridge must not accept connections on ${ip}`);
});

test("LAN toggle admin route no longer exists", async () => {
  assert.equal(h.routes.some((r) => r.path === "/api/cloud-tunnel/lan-toggle"), false,
    "route /api/cloud-tunnel/lan-toggle must not be registered");
  const r = await h.adminPost("/api/cloud-tunnel/lan-toggle", { lanDirectEnabled: true });
  assert.equal(r.body && r.body.upstream, true, "request must fall through to the DSH WebUI, not a plugin handler");
});

test("status API exposes no LAN fields", async () => {
  const r = await h.adminGet("/api/cloud-tunnel/status");
  assert.equal(r.status, 200);
  assert.equal("lanIps" in r.body, false, "status.lanIps must be removed");
  assert.notEqual(r.body.listenHost, "0.0.0.0");
  assert.equal("lanDirectEnabled" in (r.body.config || {}), false, "status.config.lanDirectEnabled must be removed");
});

test("authenticated ping exposes no LAN fields", async () => {
  const r = await bridgeRequest(h.localPort, { path: "/_dsh_ping", headers: { "X-DSH-Bridge-Token": h.token } });
  assert.equal(r.status, 200);
  assert.equal("lanIps" in r.json, false, "ping.lanIps must be removed");
});

test("saving config with lanDirectEnabled=true keeps the bridge loopback-only and drops the field", async (t) => {
  const r = await h.adminPost("/api/cloud-tunnel/config", { lanDirectEnabled: true, publicUrl: "https://dsh.example.com:8443" });
  assert.equal(r.status, 200);
  assert.ok(await h.waitForBridge(), "bridge should still be listening on 127.0.0.1 after save");
  const saved = h.readConfigFile();
  assert.equal("lanDirectEnabled" in saved, false, "persisted config must not contain lanDirectEnabled");
  const ip = firstNonLoopbackIpv4();
  if (ip) assert.equal(await canConnect(ip, h.localPort), false, `bridge must not accept connections on ${ip} after save`);
  else t.diagnostic("no non-loopback IPv4; skipped interface check");
});

test("source no longer contains LAN direct code paths", () => {
  const index = readRepoFile("index.js");
  const client = readRepoFile("client.js");
  const absent = (src, re, msg) => assert.ok(!re.test(src), msg);
  // index.js may name the legacy key exactly once, in the constant used to strip it from old configs.
  const indexWithoutLegacyConst = index.replace(/const LEGACY_LAN_KEY = "lanDirectEnabled";/, "");
  for (const [name, src] of [["index.js", indexWithoutLegacyConst], ["client.js", client]]) {
    absent(src, /lanDirectEnabled/, `${name} still references lanDirectEnabled`);
    absent(src, /lan-toggle/, `${name} still references lan-toggle`);
    absent(src, /lanIps/, `${name} still references lanIps`);
  }
  absent(index, /"0\.0\.0\.0"\s*:/, "index.js must not choose 0.0.0.0 as a listen host");
  absent(index, /function getLanIps|function getAllLocalIpv4s|function isCgnatIp/, "dead LAN helpers must be removed");
  absent(client, /lanUrls/, "pairing code must not carry lanUrls any more");
});

test("pairing payload keeps name, wanUrl and token", () => {
  const client = readRepoFile("client.js");
  assert.match(client, /dsh-tunnel:\/\/cfg\?d=/, "pairing code scheme must stay the same");
  assert.match(client, /wanUrl\s*:/);
  assert.match(client, /token\s*:\s*bridgeToken/);
});

test("README (everything above the changelog) no longer documents LAN direct mode", () => {
  const readme = readRepoFile("README.md");
  const idx = readme.indexOf("## 📝 更新日志");
  const body = idx >= 0 ? readme.slice(0, idx) : readme;
  for (const re of [/lanDirectEnabled/, /局域网直连/, /双轨/]) {
    assert.ok(!re.test(body), `README body still mentions ${re}`);
  }
});
