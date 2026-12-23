// Test harness: loads the plugin against a fake DSH host, without installing it into DSH.
//
// - A temp DSH_HOME holds the plugin config.
// - A fake "DSH webServer" plays both roles of the real one: it serves the routes the plugin registers
//   (e.g. /api/cloud-tunnel/status) and answers everything else like the DSH WebUI (JSON echo), and it
//   accepts raw Upgrade requests (echo socket).
// - `connection` mimics DSH 0.3: a context can only reach a service it declared in inject(), and
//   `connection.admit()` also needs `connection.authentication`. Undeclared access throws the same
//   "cannot get property ... without inject" error as the real host.
// - `connection.admit(req)` requires a loopback Host, then asks the authentication providers registered by
//   the plugin; the test-only header `x-harness-admin: owner` stands in for the desktop window's own login.
//   Anything else gets `{ rejection: 401 }` (403 for a foreign Host).
// - This is still a fake: `npm run check:dsh` runs the plugin inside the DSH installed on this computer.
// - The SSH tunnel is never started: config.enabled is false and serverHost is empty unless a test overrides it.
//
// DSH_HOME is read when index.js is first imported, so each test file must call startPlugin() once
// (node --test runs every test file in its own process).

import { createServer, request as httpRequest } from "node:http";
import { connect as netConnect, createServer as createNetServer } from "node:net";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir, networkInterfaces } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export const TEST_TOKEN = "test-bridge-token-0123456789abcdefghijklmnop";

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

function startFakeDshWebServer(id, routes) {
  return new Promise((resolve) => {
    const upgrades = [];
    const requests = [];
    const srv = createServer((req, res) => {
      requests.push(req.url);
      const path = (req.url || "/").split("?")[0];
      const route = routes.find((r) => r.path === path);
      if (route) {
        Promise.resolve(route.handler(req, res)).catch((err) => {
          if (!res.headersSent) res.writeHead(500);
          res.end(String((err && err.stack) || err));
        });
        return;
      }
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
    srv.listen(0, "127.0.0.1", () => resolve({ srv, port: srv.address().port, upgrades, requests, id }));
  });
}

async function closeServer(srv) {
  await new Promise((r) => {
    srv.close(() => r());
    if (typeof srv.closeAllConnections === "function") srv.closeAllConnections();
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

  const routes = [];
  let upstream = await startFakeDshWebServer("u1", routes);
  const disposers = [];
  let webDisposers = [];
  let injectCb = null;

  // Authentication providers the plugin registered, in DSH's order.
  const providers = [];
  let authenticationBroken = null; // non-null → providers are ignored and admit() rejects with this status

  const defaultAdmit = (req) => {
    const host = String(req.headers.host || "").toLowerCase();
    if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(host)) return { rejection: 403 };
    if (req.headers["x-harness-admin"] === "owner") return { peer: { principal: "owner" } };
    if (authenticationBroken !== null) return { rejection: authenticationBroken };
    for (const provider of [...providers]) {
      const peer = provider.authenticate(req);
      if (peer && !peer.signal.aborted) return { peer };
    }
    return { rejection: 401 };
  };
  let admitImpl = defaultAdmit;
  let connectionOverride; // undefined → real; null → service missing; object → custom

  const undeclared = (name) => new Error(`cannot get property "${name}" without inject`);
  const makeConnection = (deps, own) => ({
    admit(req) {
      if (!deps.includes("connection.authentication")) throw undeclared("connection.authentication");
      return admitImpl(req);
    },
    createPeer(options) {
      const lifetime = new AbortController();
      own(() => lifetime.abort());
      return { ...options, signal: lifetime.signal };
    },
    get authentication() {
      if (!deps.includes("connection.authentication")) throw undeclared("connection.authentication");
      return {
        register(provider) {
          providers.push(provider);
          own(() => { providers.splice(providers.indexOf(provider), 1); });
        }
      };
    }
  });

  const makeWebCtx = (port, deps) => ({
    get connection() {
      if (!deps.includes("connection")) throw undeclared("connection");
      return makeConnection(deps, (dispose) => webDisposers.push(dispose));
    },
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
    get(name) {
      if (name !== "connection") return undefined;
      if (connectionOverride === null) return undefined;
      return connectionOverride || makeConnection(deps, (dispose) => webDisposers.push(dispose));
    }
  });
  const ctx = {
    inject(deps, cb) {
      injectCb = () => cb(makeWebCtx(upstream.port, deps));
      injectCb();
    },
    effect(fn) { const d = fn(); if (typeof d === "function") disposers.push(d); }
  };

  const mod = await import(pathToFileURL(join(REPO_ROOT, "index.js")).href);
  mod.apply(ctx);

  const disposeWebScope = async () => {
    for (const d of webDisposers.reverse()) { try { await d(); } catch {} }
    webDisposers = [];
  };

  const adminHeaders = (extra = {}) => ({ Host: `127.0.0.1:${upstream.port}`, "x-harness-admin": "owner", ...extra });

  const h = {
    mod,
    dshHome,
    // The port the plugin is configured to listen on (a test may override it via opts.config.localPort).
    localPort: initialConfig.localPort,
    token: TEST_TOKEN,
    get upstream() { return upstream; },
    routes,
    get adminUrl() { return `http://127.0.0.1:${upstream.port}`; },
    get bridgeUrl() { return `http://127.0.0.1:${h.localPort}`; },
    /** Replace DSH's admit() implementation (receives the request). */
    setAdmit(fn) { admitImpl = fn; },
    resetAdmit() { admitImpl = defaultAdmit; },
    /** null → DSH has no connection service; object → custom service; undefined → default. */
    setConnection(obj) { connectionOverride = obj; },
    /** Authentication providers currently registered with the fake DSH. */
    providers,
    /** Simulate a DSH upgrade that stops honouring the plugin's provider; null restores it. */
    breakAuthentication(status) { authenticationBroken = status; },
    configPath: join(dshHome, "cloud-tunnel-config.json"),
    readConfigFile() { return JSON.parse(readFileSync(join(dshHome, "cloud-tunnel-config.json"), "utf8")); },
    /** GET an admin route on the fake DSH webServer, authenticated as the owner unless headers override it. */
    async adminGet(path, headers = {}) {
      return rawHttp(upstream.port, { method: "GET", path, headers: adminHeaders(headers) });
    },
    /**
     * POST JSON to an admin route. `payload === undefined` sends no body.
     * opts.contentType overrides the Content-Type (null → omit header); opts.rawBody sends a raw string;
     * opts.timeoutMs rejects (and drops the connection) if no response arrives in time.
     */
    async adminPost(path, payload, headers = {}, opts = {}) {
      const hdrs = adminHeaders(headers);
      const ct = opts.contentType === undefined ? "application/json" : opts.contentType;
      if (ct !== null) hdrs["Content-Type"] = ct;
      const body = opts.rawBody !== undefined ? opts.rawBody : (payload === undefined ? undefined : JSON.stringify(payload));
      return rawHttp(upstream.port, { method: "POST", path, headers: hdrs, body, timeoutMs: opts.timeoutMs });
    },
    async waitForBridge(timeoutMs = 5000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await canConnect("127.0.0.1", h.localPort)) return true;
        await sleep(50);
      }
      return false;
    },
    /** DSH's webServer goes away: its scope is disposed (routes, provider, identity) and its port is released. */
    async stopWebServer() {
      await disposeWebScope();
      for (const u of upstream.upgrades) { try { u.socket.destroy(); } catch {} }
      await closeServer(upstream.srv);
    },
    /** DSH's webServer comes back on a new random port and the plugin's inject callback runs again. */
    async startWebServer(newId = "u2") {
      upstream = await startFakeDshWebServer(newId, routes);
      injectCb();
    },
    /** Simulate DSH restarting its internal webServer on a new random port without reloading the plugin. */
    async reinject(newId = "u2") {
      await h.stopWebServer();
      await h.startWebServer(newId);
    },
    /** DSH reloads its login services while the webServer keeps its port: no socket is closed on DSH's side. */
    async reinjectSamePort() {
      await disposeWebScope();
      injectCb();
    },
    /**
     * Reload overlap: a second plugin instance logs in to DSH at another address while the first instance's
     * bridge is still up. Returns the second instance's disposer.
     */
    applySecondInstance(port) {
      const disposers = [];
      const own = (fn) => { const d = fn(); if (typeof d === "function") disposers.push(d); };
      const webCtx = {
        connection: { createPeer: () => ({}), authentication: { register() {} } },
        webServer: { port, host: "127.0.0.1", protocol: "http:", register: () => () => {} },
        effect: own,
        get: () => undefined
      };
      mod.apply({ inject: (_deps, cb) => cb(webCtx), effect: own });
      return async () => { for (const d of disposers.reverse()) await d(); };
    },
    async dispose() {
      await disposeWebScope();
      for (const d of disposers.reverse()) { try { await d(); } catch {} }
      for (const u of upstream.upgrades) { try { u.socket.destroy(); } catch {} }
      await closeServer(upstream.srv);
      try { rmSync(dshHome, { recursive: true, force: true }); } catch {}
    }
  };
  return h;
}

function rawHttp(port, { method, path, headers, body, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      let data = "";
      res.on("data", (c) => { data += c; });
      res.on("end", () => {
        let parsed = data;
        try { parsed = JSON.parse(data); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, body: parsed });
      });
    });
    req.on("error", reject);
    // A hanging route must fail the test instead of keeping the whole test process alive.
    if (timeoutMs) req.setTimeout(timeoutMs, () => req.destroy(new Error(`no response within ${timeoutMs} ms`)));
    if (body !== undefined) req.write(body);
    req.end();
  });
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
