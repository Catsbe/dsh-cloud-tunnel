// Test harness: loads the plugin against a fake DSH host, without installing it into DSH.
//
// - A temp DSH_HOME holds a fake `.credentials.yaml` (browser-session secret) and the plugin config.
// - A fake upstream "DSH WebUI" echoes requests as JSON and accepts raw Upgrade requests (echo socket).
// - A fake cordis `ctx` / `webServer` collects registered admin routes; an admin HTTP server dispatches to them.
// - The SSH tunnel is never started: config.enabled is false and serverHost is empty unless a test overrides it.
//
// DSH_HOME is read when index.js is first imported, so each test file must call startPlugin() once
// (node --test runs every test file in its own process).

import { createServer, request as httpRequest } from "node:http";
import { connect as netConnect, createServer as createNetServer } from "node:net";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir, networkInterfaces } from "node:os";
import { join, dirname } from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export const TEST_TOKEN = "test-bridge-token-0123456789abcdefghijklmnop";

function b64url(buf) {
  return Buffer.from(buf).toString("base64").replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

export function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = createNetServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

export function firstNonLoopbackIpv4() {
  for (const list of Object.values(networkInterfaces())) {
    for (const net of list || []) {
      if (net.family === "IPv4" && !net.internal && !net.address.startsWith("169.254")) return net.address;
    }
  }
  return null;
}

function startFakeUpstream(id = "u1") {
  return new Promise((resolve) => {
    const upgrades = [];
    const srv = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ upstream: true, upstreamId: id, method: req.method, url: req.url, headers: req.headers, body }));
      });
    });
    srv.on("upgrade", (req, socket) => {
      upgrades.push({ url: req.url, headers: req.headers, socket });
      socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
      socket.on("data", (d) => socket.write(d)); // echo
      socket.on("error", () => {});
    });
    srv.listen(0, "127.0.0.1", () => resolve({ srv, port: srv.address().port, upgrades }));
  });
}

function startAdminServer(routes) {
  return new Promise((resolve) => {
    const srv = createServer((req, res) => {
      const path = (req.url || "/").split("?")[0];
      const route = routes.find((r) => r.path === path);
      if (!route) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "no such route (harness)" }));
        return;
      }
      Promise.resolve(route.handler(req, res)).catch((err) => {
        if (!res.headersSent) res.writeHead(500);
        res.end(String(err && err.stack || err));
      });
    });
    srv.listen(0, "127.0.0.1", () => resolve({ srv, port: srv.address().port }));
  });
}

/**
 * Start the plugin under a fake DSH.
 * @param {object} [opts]
 * @param {object} [opts.config] extra fields merged into the initial cloud-tunnel-config.json
 * @param {boolean} [opts.writeConfig=true] write a config file before loading
 */
export async function startPlugin(opts = {}) {
  const dshHome = mkdtempSync(join(tmpdir(), "dsh-ct-test-"));
  process.env.DSH_HOME = dshHome;

  const secret = randomBytes(32);
  writeFileSync(
    join(dshHome, ".credentials.yaml"),
    `client-connection/browser-session:\n  secret: "${b64url(secret)}"\n`,
    "utf8"
  );

  const localPort = await getFreePort();
  const initialConfig = {
    enabled: false,
    serverHost: "",
    serverPort: 22,
    serverUser: "tunnel",
    authType: "key",
    keyPath: "",
    remotePort: 58001,
    localPort,
    publicUrl: "https://dsh.example.com:8443",
    autoStart: true,
    bridgeToken: TEST_TOKEN,
    ...(opts.config || {})
  };
  if (opts.writeConfig !== false) {
    writeFileSync(join(dshHome, "cloud-tunnel-config.json"), JSON.stringify(initialConfig, null, 2), "utf8");
  }

  let upstream = await startFakeUpstream("u1");
  const oldUpstreams = [];
  const routes = [];
  const disposers = [];
  let webDisposers = [];
  let injectCb = null;
  let admitImpl = () => ({});
  const connection = { admit: (req) => admitImpl(req) };

  const makeWebCtx = (port) => ({
    webServer: {
      port,
      host: "127.0.0.1",
      protocol: "http:",
      register(route) {
        routes.push(route);
        return () => {
          const i = routes.indexOf(route);
          if (i >= 0) routes.splice(i, 1);
        };
      }
    },
    effect(fn) { const d = fn(); if (typeof d === "function") webDisposers.push(d); },
    get(name) { return name === "connection" ? connection : undefined; }
  });
  const ctx = {
    inject(_deps, cb) { injectCb = cb; cb(makeWebCtx(upstream.port)); },
    effect(fn) { const d = fn(); if (typeof d === "function") disposers.push(d); }
  };

  const mod = await import(pathToFileURL(join(REPO_ROOT, "index.js")).href);
  mod.apply(ctx);

  const admin = await startAdminServer(routes);
  const adminUrl = `http://127.0.0.1:${admin.port}`;

  const h = {
    mod,
    dshHome,
    localPort,
    token: TEST_TOKEN,
    get upstream() { return upstream; },
    routes,
    adminUrl,
    bridgeUrl: `http://127.0.0.1:${localPort}`,
    setAdmit(fn) { admitImpl = fn; },
    configPath: join(dshHome, "cloud-tunnel-config.json"),
    readConfigFile() { return JSON.parse(readFileSync(join(dshHome, "cloud-tunnel-config.json"), "utf8")); },
    async adminGet(path) {
      const r = await fetch(adminUrl + path, { headers: { Host: `127.0.0.1:${admin.port}` } });
      return { status: r.status, body: await safeJson(r) };
    },
    async adminPost(path, payload, headers = {}) {
      const r = await fetch(adminUrl + path, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: payload === undefined ? undefined : JSON.stringify(payload)
      });
      return { status: r.status, body: await safeJson(r) };
    },
    async waitForBridge(timeoutMs = 5000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await canConnect("127.0.0.1", h.localPort)) return true;
        await sleep(50);
      }
      return false;
    },
    /**
     * Simulate DSH restarting its internal webServer on a new random port without reloading the plugin:
     * the old webServer scope is disposed (routes removed), the old upstream goes away, and the plugin's
     * inject callback runs again with the new port.
     */
    async reinject(newId = "u2") {
      for (const d of webDisposers.reverse()) { try { await d(); } catch {} }
      webDisposers = [];
      const old = upstream;
      oldUpstreams.push(old);
      for (const u of old.upgrades) { try { u.socket.destroy(); } catch {} }
      await new Promise((r) => { old.srv.close(() => r()); if (old.srv.closeAllConnections) old.srv.closeAllConnections(); });
      upstream = await startFakeUpstream(newId);
      injectCb(makeWebCtx(upstream.port));
    },
    async dispose() {
      for (const d of webDisposers.reverse()) {
        try { await d(); } catch {}
      }
      for (const d of disposers.reverse()) {
        try { await d(); } catch {}
      }
      for (const u of upstream.upgrades) { try { u.socket.destroy(); } catch {} }
      await new Promise((r) => upstream.srv.close(() => r()));
      if (typeof upstream.srv.closeAllConnections === "function") upstream.srv.closeAllConnections();
      await new Promise((r) => admin.srv.close(() => r()));
      if (typeof admin.srv.closeAllConnections === "function") admin.srv.closeAllConnections();
      try { rmSync(dshHome, { recursive: true, force: true }); } catch {}
    }
  };
  return h;
}

async function safeJson(r) {
  const text = await r.text();
  try { return JSON.parse(text); } catch { return text; }
}

export function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

export function canConnect(host, port, timeoutMs = 800) {
  return new Promise((resolve) => {
    const s = netConnect({ host, port });
    const t = setTimeout(() => { s.destroy(); resolve(false); }, timeoutMs);
    s.once("connect", () => { clearTimeout(t); s.destroy(); resolve(true); });
    s.once("error", () => { clearTimeout(t); resolve(false); });
  });
}

/** Plain HTTP request to the bridge (lets tests set an arbitrary Host header). */
export function bridgeRequest(port, { method = "GET", path = "/", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let data = "";
      res.on("data", (c) => { data += c; });
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(data); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text: data, json });
      });
    });
    req.on("error", reject);
    if (body !== undefined) req.write(typeof body === "string" ? body : JSON.stringify(body));
    req.end();
  });
}

/**
 * Open a raw Upgrade connection through the bridge. Resolves with { socket, statusLine } once the
 * response head arrives. The fake upstream echoes any bytes written after a 101.
 */
export function openUpgrade(port, headers = {}) {
  return new Promise((resolve, reject) => {
    const socket = netConnect({ host: "127.0.0.1", port });
    let buf = "";
    socket.once("error", reject);
    socket.on("connect", () => {
      const lines = [
        "GET /ws HTTP/1.1",
        `Host: 127.0.0.1:${port}`,
        "Connection: Upgrade",
        "Upgrade: websocket",
        ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`)
      ];
      socket.write(lines.join("\r\n") + "\r\n\r\n");
    });
    const onData = (d) => {
      buf += d.toString("latin1");
      const idx = buf.indexOf("\r\n\r\n");
      if (idx >= 0) {
        socket.off("data", onData);
        resolve({ socket, statusLine: buf.split("\r\n")[0], rest: buf.slice(idx + 4) });
      }
    };
    socket.on("data", onData);
  });
}

/** Resolves true if the socket gets closed/destroyed within timeoutMs. */
export function waitForClose(socket, timeoutMs = 3000) {
  return new Promise((resolve) => {
    if (socket.destroyed) return resolve(true);
    const t = setTimeout(() => resolve(false), timeoutMs);
    socket.once("close", () => { clearTimeout(t); resolve(true); });
  });
}

export function readRepoFile(rel) {
  return readFileSync(join(REPO_ROOT, rel), "utf8");
}

export function repoFileExists(rel) {
  return existsSync(join(REPO_ROOT, rel));
}
