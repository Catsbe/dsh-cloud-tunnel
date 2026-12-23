// DSH 0.3 adaptation: the plugin logs in to DSH through its own authentication provider (a random
// in-memory credential) instead of signing cookies with the secret in DSH's credentials file.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { startPlugin, bridgeRequest, openUpgrade, waitForClose, readRepoFile, sleep } from "./harness.mjs";

const CREDENTIAL = /dsh-cloud-tunnel-session=([A-Za-z0-9_-]+)/g;

let h;
let disposed = false;
before(async () => {
  h = await startPlugin();
  assert.ok(await h.waitForBridge(), "bridge should start listening on 127.0.0.1");
});
after(async () => { if (!disposed) await h.dispose(); });

const viaBridge = (path, headers = {}) =>
  bridgeRequest(h.localPort, { path, headers: { "X-DSH-Bridge-Token": h.token, ...headers } });

async function readCredential() {
  const r = await viaBridge("/echo");
  return [...r.json.headers.cookie.matchAll(CREDENTIAL)][0][1];
}

test("the plugin declares every DSH service it uses", () => {
  assert.deepEqual([...h.mod.inject].sort(), ["connection", "connection.authentication", "webServer"]);
});

test("a phone request is admitted by DSH through the plugin's own provider", async () => {
  // No x-harness-admin here: only the credential attached by the bridge can get this through.
  const r = await viaBridge("/api/cloud-tunnel/status");
  assert.equal(r.status, 200);
  assert.equal(r.json.bridgeActive, true);
});

test("the provider accepts exactly one matching credential and nothing else", async () => {
  assert.equal(h.providers.length, 1);
  const { authenticate } = h.providers[0];
  const good = `dsh-cloud-tunnel-session=${await readCredential()}`;
  const flipped = good.slice(0, -1) + (good.endsWith("A") ? "B" : "A");

  for (const headers of [{ cookie: good }, { cookie: `keep=1; ${good}` }, new Headers({ cookie: good })]) {
    const peer = authenticate({ headers });
    assert.ok(peer, "the plugin's own credential must be accepted");
    assert.deepEqual(peer.principal, { kind: "owner" });
  }
  for (const cookie of [
    undefined, "", "keep=1", "dsh-cloud-tunnel-session=", flipped, good.slice(0, -1), `${good}x`,
    `${good}; ${good}`, `${good}; dsh-cloud-tunnel-session=evil`, good.replace("dsh-cloud-tunnel-session", "dsh-bridge-session")
  ]) {
    assert.equal(authenticate({ headers: { cookie } }), undefined, `must be refused: ${String(cookie).replace(good, "<credential>")}`);
  }
  assert.equal(authenticate({ headers: new Headers() }), undefined);
});

test("a client-supplied credential cookie never reaches DSH", async () => {
  const own = await readCredential();
  const r = await viaBridge("/echo", { Cookie: "a=1; dsh-cloud-tunnel-session=evil; DSH-Cloud-Tunnel-Session=evil2; b=2" });
  assert.deepEqual([...r.json.headers.cookie.matchAll(CREDENTIAL)].map((m) => m[1]), [own]);
  assert.equal(r.json.headers.cookie, `a=1; b=2; dsh-cloud-tunnel-session=${own}`);
});

test("a WebSocket upgrade with several Cookie lines still carries one credential", async () => {
  const own = await readCredential();
  // Two header names differing only in case produce two Cookie lines on the wire.
  const { socket, statusLine } = await openUpgrade(h.localPort, {
    "X-DSH-Bridge-Token": h.token, Cookie: "a=1", cookie: "b=2; dsh-cloud-tunnel-session=evil"
  });
  assert.match(statusLine, /101/);
  assert.equal(h.upstream.upgrades.at(-1).headers.cookie, `a=1; b=2; dsh-cloud-tunnel-session=${own}`);
  socket.destroy();
});

test("neither the ping nor the panel status contains the credential", async () => {
  const own = await readCredential();
  for (const path of ["/_dsh_ping", "/api/cloud-tunnel/status"]) {
    const r = await viaBridge(path);
    assert.equal(r.status, 200);
    assert.ok(!r.text.includes(own) && !JSON.stringify(r.headers).includes(own), `${path} leaks the credential`);
  }
});

test("why DSH authentication failed is logged, once per reason", async () => {
  const logText = () => readFileSync(join(h.dshHome, "logs", "dsh-cloud-tunnel.log"), "utf8");
  h.setAdmit(() => { throw new Error("cannot get property \"probe.service\" without inject"); });
  try {
    for (let i = 0; i < 3; i += 1) {
      const r = await h.adminGet("/api/cloud-tunnel/status");
      assert.equal(r.status, 503);
      assert.ok(!JSON.stringify(r.body).includes("probe.service"), "the reason belongs in the log, not in the response");
    }
  } finally { h.resetAdmit(); }
  await sleep(50);
  assert.equal(logText().split("probe.service").length - 1, 1);
});

test("the plugin no longer reads DSH's credentials file", () => {
  assert.ok(!/credentials\.ya?ml/.test(readRepoFile("index.js")));
});

test("while DSH's webServer is down, nothing is sent to the port it left behind", async () => {
  const port = h.upstream.port;
  await h.stopWebServer();
  // Another program takes the released port, records what it receives and hangs up.
  const received = [];
  const squatter = createServer((socket) => {
    socket.on("error", () => {});
    socket.on("data", (data) => { received.push(data.toString("latin1")); socket.end(); });
  });
  await new Promise((resolve, reject) => { squatter.once("error", reject); squatter.listen(port, "127.0.0.1", resolve); });
  try {
    assert.equal((await viaBridge("/api/cloud-tunnel/status", { Cookie: "keep=1" })).status, 502);
    assert.deepEqual(received, [], "HTTP request reached the old port");
    const upgrade = await Promise.race([openUpgrade(h.localPort, { "X-DSH-Bridge-Token": h.token }), sleep(2000)]);
    assert.deepEqual(received, [], "WebSocket upgrade reached the old port");
    assert.match(upgrade?.statusLine ?? "no answer", /502/);
    upgrade.socket.destroy();
  } finally {
    await new Promise((resolve) => squatter.close(resolve));
    await h.startWebServer("u2");
  }
  assert.ok(await h.waitForBridge());
  assert.equal((await viaBridge("/api/cloud-tunnel/status")).status, 200, "the phone works again once DSH is back");
});

test("a bridge left over from before a reload never sends the new login to its old address", async () => {
  const disposeSecond = h.applySecondInstance(1);
  try {
    const seen = h.upstream.requests.length;
    assert.equal((await viaBridge("/echo")).status, 502);
    assert.equal(h.upstream.requests.length, seen, "the request must not reach the old address");
  } finally { await disposeSecond(); }
  await h.reinjectSamePort();
  assert.equal((await viaBridge("/echo")).status, 200);
});

test("when DSH reloads its login services on the same port, the old login ends and the phone gets the new one", async () => {
  const oldCredential = { headers: { cookie: `dsh-cloud-tunnel-session=${await readCredential()}` } };
  const { socket, statusLine } = await openUpgrade(h.localPort, { "X-DSH-Bridge-Token": h.token });
  assert.match(statusLine, /101/);
  await h.reinjectSamePort();
  assert.equal(await waitForClose(socket), true, "a live connection must end with the login it was opened with");
  assert.equal(h.providers.length, 1);
  assert.equal(h.providers[0].authenticate(oldCredential), undefined);
  assert.equal((await viaBridge("/api/cloud-tunnel/status")).status, 200);
});

test("a webServer restart issues a new credential and withdraws the old one, unloading withdraws both", async () => {
  const first = h.providers[0];
  const oldCredential = { headers: { cookie: `dsh-cloud-tunnel-session=${await readCredential()}` } };
  const firstPeer = first.authenticate(oldCredential);
  assert.ok(firstPeer);
  await h.reinject("u3");
  assert.ok(await h.waitForBridge());
  assert.equal(h.providers.length, 1, "exactly one provider after a restart");
  assert.notEqual(h.providers[0], first);
  assert.ok(firstPeer.signal.aborted, "the previous identity must end with its webServer");
  assert.equal(h.providers[0].authenticate(oldCredential), undefined, "the credential from before the restart must be refused");
  const credential = { headers: { cookie: `dsh-cloud-tunnel-session=${await readCredential()}` } };
  assert.ok(h.providers[0].authenticate(credential), "the new credential must be accepted");
  assert.equal((await viaBridge("/api/cloud-tunnel/status")).status, 200);

  disposed = true;
  await h.dispose();
  assert.equal(h.providers.length, 0);
});
