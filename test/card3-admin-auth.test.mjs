// Card T3 acceptance: admin API fails closed, POSTs require JSON, DSH auth self-check,
// password login removed, SSH destination validated.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startPlugin, bridgeRequest, readRepoFile, sleep } from "./harness.mjs";

let h;
before(async () => {
  // An old config that still uses password login.
  h = await startPlugin({ config: { authType: "password", password: "old-secret-pass-123" } });
  assert.ok(await h.waitForBridge(), "bridge should start listening on 127.0.0.1");
});
after(async () => { await h.dispose(); });

// ---------- 1. Admin API fails closed ----------

test("admit() result without peer and without rejection is refused with 503", async () => {
  h.setAdmit(() => ({}));
  try {
    const r = await h.adminGet("/api/cloud-tunnel/status");
    assert.equal(r.status, 503);
  } finally { h.resetAdmit(); }
});

test("async admit() that resolves to a rejection is honoured", async () => {
  h.setAdmit(async () => ({ rejection: 401 }));
  try {
    const r = await h.adminGet("/api/cloud-tunnel/status");
    assert.equal(r.status, 401);
  } finally { h.resetAdmit(); }
});

test("async admit() that resolves to a peer is accepted", async () => {
  h.setAdmit(async () => ({ peer: { principal: "owner" } }));
  try {
    const r = await h.adminGet("/api/cloud-tunnel/status");
    assert.equal(r.status, 200);
  } finally { h.resetAdmit(); }
});

test("missing DSH connection service means 503, not a weaker fallback", async () => {
  h.setConnection(null);
  try {
    const r = await h.adminGet("/api/cloud-tunnel/status");
    assert.equal(r.status, 503);
  } finally { h.setConnection(undefined); }
});

test("Host check runs even when admit() accepts", async () => {
  h.setAdmit(() => ({ peer: { principal: "owner" } }));
  try {
    const r = await h.adminGet("/api/cloud-tunnel/status", { Host: "evil.example.com" });
    assert.equal(r.status, 403);
  } finally { h.resetAdmit(); }
});

test("cross-site admin request is refused even when admit() accepts", async () => {
  h.setAdmit(() => ({ peer: { principal: "owner" } }));
  try {
    const r = await h.adminGet("/api/cloud-tunnel/status", { "Sec-Fetch-Site": "cross-site" });
    assert.equal(r.status, 403);
  } finally { h.resetAdmit(); }
});

test("POST with a non-JSON Content-Type is refused with 415", async () => {
  const r = await h.adminPost("/api/cloud-tunnel/toggle", undefined, {}, {
    contentType: "text/plain", rawBody: JSON.stringify({ enabled: false })
  });
  assert.equal(r.status, 415);
});

test("POST without Content-Type is refused with 415, JSON POST works", async () => {
  const bad = await h.adminPost("/api/cloud-tunnel/rotate-token", undefined, {}, { contentType: null });
  assert.equal(bad.status, 415);
  const good = await h.adminPost("/api/cloud-tunnel/rotate-token", {});
  assert.equal(good.status, 200);
  assert.ok(good.body.bridgeToken);
  h.token = good.body.bridgeToken;
});

test("panel sends JSON on every POST", () => {
  const client = readRepoFile("client.js");
  const posts = [...client.matchAll(/fetch\("(\/api\/cloud-tunnel\/[a-z-]+)",\s*\{([\s\S]{0,200}?)\}\)/g)]
    .filter((m) => /method:\s*"POST"/.test(m[2]));
  assert.ok(posts.length >= 4, `expected at least 4 POST calls in client.js, found ${posts.length}`);
  for (const m of posts) {
    assert.ok(/"Content-Type":\s*"application\/json"/.test(m[2]), `${m[1]} POST must send Content-Type: application/json`);
  }
});

// ---------- 2. DSH auth self-check ----------

async function waitForDshAuthState(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await h.adminGet("/api/cloud-tunnel/status");
    if (last.body && last.body.dshAuth && predicate(last.body.dshAuth.state)) return last.body.dshAuth;
    await sleep(100);
  }
  return last && last.body && last.body.dshAuth;
}

test("self-check reports ok when DSH accepts the plugin credential", async () => {
  const s = await waitForDshAuthState((st) => st === "ok");
  assert.ok(s, "status must contain dshAuth");
  assert.equal(s.state, "ok");
  assert.equal(typeof s.checkedAt, "number");
});

test("self-check reports incompatible when DSH stops accepting the credential, and recovers", async () => {
  // 503 is what DSH 0.3 answered while the plugin was broken; it used to be reported as "unknown".
  for (const status of [401, 403, 503]) {
    h.breakAuthentication(status);
    const r1 = await h.adminPost("/api/cloud-tunnel/self-check", {});
    assert.equal(r1.status, 200);
    assert.equal(r1.body.state, "incompatible", `credential answered with ${status}`);
    assert.match(r1.body.message, new RegExp(String(status)));
    const st = await h.adminGet("/api/cloud-tunnel/status");
    assert.equal(st.body.dshAuth.state, "incompatible");
  }

  h.breakAuthentication(null);
  const r2 = await h.adminPost("/api/cloud-tunnel/self-check", {});
  assert.equal(r2.status, 200);
  assert.equal(r2.body.state, "ok");
  const proxied = await bridgeRequest(h.localPort, { path: "/api/cloud-tunnel/status", headers: { "X-DSH-Bridge-Token": h.token } });
  assert.equal(proxied.status, 200, "requests through the bridge must be admitted by DSH");
});

test("self-check is ok only if DSH accepts the credential and clearly refuses requests without it", async () => {
  const owner = { peer: { principal: "owner" } };
  try {
    for (const [without, withCredential, state] of [
      [401, 200, "ok"], [403, 200, "ok"],
      [503, 200, "unknown"], [500, 200, "unknown"], [200, 200, "unknown"],
      [401, 404, "incompatible"], [200, 503, "incompatible"]
    ]) {
      h.setAdmit((req) => {
        if (req.headers["x-harness-admin"]) return owner;
        const status = /dsh-cloud-tunnel-session=/.test(req.headers.cookie || "") ? withCredential : without;
        return status === 200 ? owner : { rejection: status };
      });
      const r = await h.adminPost("/api/cloud-tunnel/self-check", {});
      assert.equal(r.body.state, state, `without credential: ${without}, with credential: ${withCredential}`);
    }
  } finally { h.resetAdmit(); }
});

// ---------- 3. Password login removed ----------

test("old password config is migrated to key auth and the password is dropped", async () => {
  const saved = h.readConfigFile();
  assert.equal("password" in saved, false, "persisted config must not keep the SSH password");
  assert.equal(saved.authType, "key");
  const st = await h.adminGet("/api/cloud-tunnel/status");
  assert.equal("hasPassword" in (st.body.config || {}), false);
});

test("saving config cannot re-enable password auth", async () => {
  const r = await h.adminPost("/api/cloud-tunnel/config", { authType: "password", password: "new-pass-456", serverHost: "" });
  assert.equal(r.status, 200);
  const saved = h.readConfigFile();
  assert.equal(saved.authType, "key");
  assert.equal("password" in saved, false);
});

test("askpass / password code paths are gone", () => {
  const index = readRepoFile("index.js");
  const client = readRepoFile("client.js");
  for (const re of [/SSH_ASKPASS/, /DSH_SSH_ASKPASS_SECRET/, /askpass_\$\{/, /PreferredAuthentications=password/]) {
    assert.ok(!re.test(index), `index.js still contains ${re}`);
  }
  for (const re of [/账号密码/, /value:\s*"password"/, /hasPassword/]) {
    assert.ok(!re.test(client), `client.js still contains ${re}`);
  }
});

// ---------- 4. SSH destination validation ----------

test("config rejects server hosts and users that could be parsed as ssh options", async () => {
  for (const body of [
    { serverHost: "-oProxyCommand=calc.exe" },
    { serverHost: "evil host" },
    { serverHost: "a@b" },
    { serverUser: "-oProxyCommand=calc.exe", serverHost: "dsh.example.com" },
    { serverUser: "bad user", serverHost: "dsh.example.com" }
  ]) {
    const r = await h.adminPost("/api/cloud-tunnel/config", body);
    assert.equal(r.status, 400, `should reject ${JSON.stringify(body)}`);
  }
});

test("config accepts normal hostnames, IPv4 and IPv6", async () => {
  for (const serverHost of ["dsh.example.com", "203.0.113.7", "2001:db8::1"]) {
    const r = await h.adminPost("/api/cloud-tunnel/config", { serverHost, serverUser: "tunnel", enabled: false });
    assert.equal(r.status, 200, `should accept ${serverHost}`);
  }
});

test("ssh uses a dedicated known_hosts file", () => {
  const index = readRepoFile("index.js");
  assert.ok(/UserKnownHostsFile=/.test(index), "ssh args must set UserKnownHostsFile");
  assert.ok(/cloud-tunnel-known_hosts/.test(index), "known_hosts file must be cloud-tunnel-known_hosts under DSH_HOME");
});
