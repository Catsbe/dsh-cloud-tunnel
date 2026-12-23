// Regression guard: core bridge behaviour that every card must keep working.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startPlugin, bridgeRequest, openUpgrade, sleep } from "./harness.mjs";

let h;
before(async () => {
  h = await startPlugin();
  assert.ok(await h.waitForBridge(), "bridge should start listening on 127.0.0.1");
});
after(async () => { await h.dispose(); });

test("request without token is rejected with 401", async () => {
  const r = await bridgeRequest(h.localPort, { path: "/api/anything" });
  assert.equal(r.status, 401);
  assert.equal(h.upstream.upgrades.length, 0);
});

test("request with wrong token is rejected with 401", async () => {
  const r = await bridgeRequest(h.localPort, { path: "/", headers: { "X-DSH-Bridge-Token": "wrong-token-wrong-token-wrong" } });
  assert.equal(r.status, 401);
});

test("request with valid token is proxied: token header stripped, DSH credential attached, session cookie issued", async () => {
  const r = await bridgeRequest(h.localPort, {
    path: "/some/page?x=1",
    headers: { "X-DSH-Bridge-Token": h.token, Cookie: "dsh-auth-forged=evil; keep=1" }
  });
  assert.equal(r.status, 200);
  assert.equal(r.json.upstream, true);
  assert.equal(r.json.url, "/some/page?x=1");
  assert.equal(r.json.headers["x-dsh-bridge-token"], undefined, "bridge token must not reach DSH");
  const cookie = r.json.headers.cookie || "";
  assert.match(cookie, /(^|; )dsh-cloud-tunnel-session=[A-Za-z0-9_-]{43}$/, "the internal DSH credential must be attached");
  assert.doesNotMatch(cookie, /dsh-auth-forged/, "client-supplied dsh-auth-* cookies must be stripped");
  assert.match(cookie, /keep=1/);
  const setCookie = [].concat(r.headers["set-cookie"] || []).join("\n");
  assert.match(setCookie, /dsh-bridge-session=v1\./);
  assert.match(setCookie, /HttpOnly/);
});

test("session cookie alone authenticates", async () => {
  const first = await bridgeRequest(h.localPort, { path: "/", headers: { "X-DSH-Bridge-Token": h.token } });
  const sessionCookie = [].concat(first.headers["set-cookie"] || []).find((c) => c.startsWith("dsh-bridge-session="));
  assert.ok(sessionCookie);
  const value = sessionCookie.split(";")[0];
  const r = await bridgeRequest(h.localPort, { path: "/again", headers: { Cookie: value } });
  assert.equal(r.status, 200);
  assert.equal(r.json.url, "/again");
});

test("foreign Host header is rejected", async () => {
  const r = await bridgeRequest(h.localPort, { path: "/", headers: { Host: "evil.example.com", "X-DSH-Bridge-Token": h.token } });
  assert.equal(r.status, 403);
});

test("public host from publicUrl is accepted", async () => {
  const r = await bridgeRequest(h.localPort, { path: "/", headers: { Host: "dsh.example.com:8443", "X-DSH-Bridge-Token": h.token } });
  assert.equal(r.status, 200);
});

test("cross-site request is rejected", async () => {
  const r = await bridgeRequest(h.localPort, { path: "/", headers: { "X-DSH-Bridge-Token": h.token, "Sec-Fetch-Site": "cross-site" } });
  assert.equal(r.status, 403);
});

test("authenticated ping returns ok", async () => {
  const r = await bridgeRequest(h.localPort, { path: "/_dsh_ping", headers: { "X-DSH-Bridge-Token": h.token } });
  assert.equal(r.status, 200);
  assert.equal(r.json.status, "ok");
  assert.equal(r.json.plugin, "dsh-cloud-tunnel");
});

test("websocket upgrade with token is proxied and echoes", async () => {
  const before = h.upstream.upgrades.length;
  const { socket, statusLine } = await openUpgrade(h.localPort, { "X-DSH-Bridge-Token": h.token });
  assert.match(statusLine, /101/);
  assert.equal(h.upstream.upgrades.length, before + 1);
  const up = h.upstream.upgrades.at(-1);
  assert.equal(up.headers["x-dsh-bridge-token"], undefined);
  assert.match(up.headers.cookie || "", /^dsh-cloud-tunnel-session=[A-Za-z0-9_-]{43}$/);
  const echoed = await new Promise((resolve) => {
    socket.once("data", (d) => resolve(d.toString()));
    socket.write("ping-123");
  });
  assert.equal(echoed, "ping-123");
  socket.destroy();
  await sleep(50);
});

test("websocket upgrade without token is rejected", async () => {
  const { socket, statusLine } = await openUpgrade(h.localPort, {});
  assert.match(statusLine, /401/);
  socket.destroy();
});

test("admin status route works when DSH admits the request", async () => {
  const r = await h.adminGet("/api/cloud-tunnel/status");
  assert.equal(r.status, 200);
  assert.equal(r.body.bridgeActive, true);
});

test("admin route rejects when DSH connection.admit rejects", async () => {
  h.setAdmit(() => ({ rejection: 401 }));
  try {
    const r = await h.adminGet("/api/cloud-tunnel/status");
    assert.equal(r.status, 401);
  } finally {
    h.resetAdmit();
  }
});
