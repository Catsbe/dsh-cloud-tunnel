import { spawn, execFile } from "node:child_process";
import { createHmac, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync, chmodSync, readdirSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { connect as netConnect } from "node:net";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import { classifySshFailure } from "./lib/ssh-failure.js";
import { createLogger } from "./lib/logger.js";

export const name = "dsh-cloud-tunnel";
export const inject = ["webServer"];

const DSH_HOME = process.env.DSH_HOME && process.env.DSH_HOME.trim()
  ? process.env.DSH_HOME.trim()
  : join(homedir(), ".dsh");
const CONFIG_FILE = join(DSH_HOME, "cloud-tunnel-config.json");
const PID_FILE = join(DSH_HOME, "cloud-tunnel-ssh.pid");
const BRIDGE_COOKIE_NAME = "dsh-bridge-session";
const BRIDGE_SESSION_TTL_MS = 7 * 24 * 3600 * 1000;
const DSH_COOKIE_TTL_MS = 24 * 3600 * 1000;
const BRIDGE_RETRY_DELAYS_MS = [2000, 4000, 8000, 16000, 30000];

// Card T4: rotating on-disk log. Created at module level with the same parameters
// the apply() logger uses, so module-top-level helpers can log too; apply() shares
// this instance. getSecrets reads the live config/secret so rotated tokens and
// reloaded DSH keys are always redacted.
let activeConfig = null;
let cachedSecret = null;
const logger = createLogger({
  dir: join(DSH_HOME, "logs"),
  echo: true,
  getSecrets: () => {
    const secrets = [];
    if (activeConfig && typeof activeConfig.bridgeToken === "string" && activeConfig.bridgeToken) {
      secrets.push(activeConfig.bridgeToken);
    }
    if (cachedSecret) secrets.push(encodeBase64Url(cachedSecret));
    return secrets;
  }
});

function encodeBase64Url(buffer) {
  return Buffer.from(buffer).toString("base64").replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

function decodeBase64Url(str) {
  const b64 = String(str || "").replaceAll("-", "+").replaceAll("_", "/");
  const padding = "=".repeat((4 - (b64.length % 4)) % 4);
  return Buffer.from(b64 + padding, "base64");
}

function generateBridgeToken() {
  return encodeBase64Url(randomBytes(32));
}

function constantTimeEqualStr(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ha = createHash("sha256").update(a, "utf8").digest();
  const hb = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(ha, hb);
}

// Legacy config key of the removed LAN-direct feature. Old config files and save
// requests may still carry it; strip it wherever it appears.
const LEGACY_LAN_KEY = "lanDirectEnabled";

function getDefaultConfig() {
  return {
    enabled: false,
    serverHost: "",
    serverPort: 22,
    serverUser: "root",
    authType: "key",
    keyPath: "",
    remotePort: 58001,
    localPort: 58000,
    publicUrl: "",
    autoStart: true,
    bridgeToken: ""
  };
}

function loadConfig() {
  let cfg = getDefaultConfig();
  let needsSave = false;
  try {
    if (existsSync(CONFIG_FILE)) {
      const raw = readFileSync(CONFIG_FILE, "utf8").replace(/^\uFEFF/, "");
      const data = JSON.parse(raw);
      cfg = { ...cfg, ...data };
      if (Object.prototype.hasOwnProperty.call(data, LEGACY_LAN_KEY)) {
        delete cfg[LEGACY_LAN_KEY];
        needsSave = true;
      }
      // Password login was removed: drop any stored password and force key auth.
      if (Object.prototype.hasOwnProperty.call(data, "password")) {
        delete cfg.password;
        needsSave = true;
      }
      if (cfg.authType !== "key") {
        cfg.authType = "key";
        needsSave = true;
      }
    } else {
      needsSave = true;
    }
  } catch (err) {
    logger.warn(`[dsh-cloud-tunnel] Failed to parse config, using defaults: ${err.message}`);
    needsSave = true;
  }
  if (typeof cfg.bridgeToken !== "string" || cfg.bridgeToken.trim().length < 24) {
    cfg.bridgeToken = generateBridgeToken();
    needsSave = true;
  } else {
    cfg.bridgeToken = cfg.bridgeToken.trim();
  }
  if (needsSave) {
    saveConfig(cfg);
  }
  return cfg;
}

function saveConfig(cfg) {
  try {
    mkdirSync(dirname(CONFIG_FILE), { recursive: true });
    writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), "utf8");
    if (process.platform !== "win32") {
      try { chmodSync(CONFIG_FILE, 0o600); } catch (_) {}
    }
  } catch (err) {
    logger.error(`[dsh-cloud-tunnel] Failed to save config: ${err.message}`);
  }
}

// Read DSH signing secret from .credentials.yaml
function loadDshSecret() {
  try {
    const credPath = join(DSH_HOME, ".credentials.yaml");
    if (!existsSync(credPath)) return null;
    const yaml = readFileSync(credPath, "utf8");
    const scopedMatch = yaml.match(/(?:browser-session|client-connection\/browser-session)[\s\S]{0,400}?secret:\s*["']?([A-Za-z0-9_-]{20,})["']?/);
    const match = scopedMatch || yaml.match(/secret:\s*["']?([A-Za-z0-9_-]{20,})["']?/);
    if (!match) return null;
    const value = match[1];
    const padding = "=".repeat((4 - value.length % 4) % 4);
    const buf = Buffer.from(value.replaceAll("-", "+").replaceAll("_", "/") + padding, "base64");
    return buf.byteLength === 32 ? buf : null;
  } catch (e) {
    logger.error(`[dsh-cloud-tunnel] Failed to load DSH secret: ${e.message}`);
    return null;
  }
}

cachedSecret = loadDshSecret();

function resolveDshAuthorityHost(rawHost) {
  const h = typeof rawHost === "string" ? rawHost.trim() : "";
  if (!h || h === "0.0.0.0" || h === "::") return "127.0.0.1";
  if (h.includes(":") && !h.startsWith("[")) return `[${h}]`;
  return h;
}

function resolveDshConnectHost(rawHost) {
  const h = typeof rawHost === "string" ? rawHost.trim() : "";
  if (!h || h === "0.0.0.0") return "127.0.0.1";
  if (h === "::") return "::1";
  if (h.startsWith("[") && h.endsWith("]")) return h.slice(1, -1);
  return h;
}

function mintDshCookie(port, targetHost = "127.0.0.1", isHttps = false) {
  if (!cachedSecret) cachedSecret = loadDshSecret();
  if (!cachedSecret) return null;

  const authHost = resolveDshAuthorityHost(targetHost);
  const authority = isHttps ? `https://${authHost}:${port}` : `${authHost}:${port}`;
  const COOKIE_PREFIX = "dsh-auth-";
  const cName = COOKIE_PREFIX + encodeBase64Url(createHash("sha256").update(authority).digest());

  const now = Date.now();
  const issuedAt = now - 1000;
  const expiresAt = issuedAt + DSH_COOKIE_TTL_MS;
  const payload = { version: 1, authority, issuedAt, expiresAt };
  const body = encodeBase64Url(Buffer.from(JSON.stringify(payload), "utf8"));
  const sig = createHmac("sha256", cachedSecret).update(body).digest();
  const cookieVal = `v1.${body}.${encodeBase64Url(sig)}`;

  return { name: cName, value: cookieVal, header: `${cName}=${cookieVal}` };
}

function parseCookies(cookieHeader) {
  const map = new Map();
  if (typeof cookieHeader !== "string" || !cookieHeader) return map;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) map.set(k, v);
  }
  return map;
}

function stripBridgeAndDshCookies(cookieHeader) {
  if (typeof cookieHeader !== "string" || !cookieHeader) return "";
  const kept = [];
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const idx = trimmed.indexOf("=");
    const k = (idx > 0 ? trimmed.slice(0, idx) : trimmed).trim().toLowerCase();
    if (k === BRIDGE_COOKIE_NAME || k.startsWith("dsh-auth-")) {
      continue;
    }
    kept.push(trimmed);
  }
  return kept.join("; ");
}

function deriveBridgeSessionKey(bridgeToken) {
  return createHmac("sha256", String(bridgeToken || "")).update("dsh-bridge-session-v1").digest();
}

function mintBridgeSessionCookieValue(bridgeToken) {
  const now = Date.now();
  const payload = { v: 1, iat: now, exp: now + BRIDGE_SESSION_TTL_MS };
  const body = encodeBase64Url(Buffer.from(JSON.stringify(payload), "utf8"));
  const sig = encodeBase64Url(createHmac("sha256", deriveBridgeSessionKey(bridgeToken)).update(body).digest());
  return `v1.${body}.${sig}`;
}

function verifyBridgeSessionCookieValue(rawVal, bridgeToken) {
  if (typeof rawVal !== "string" || typeof bridgeToken !== "string" || !bridgeToken) return false;
  const parts = rawVal.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return false;
  const [, body, sig] = parts;
  if (!body || !sig) return false;
  const expectedSig = encodeBase64Url(createHmac("sha256", deriveBridgeSessionKey(bridgeToken)).update(body).digest());
  if (!constantTimeEqualStr(sig, expectedSig)) return false;
  try {
    const payload = JSON.parse(decodeBase64Url(body).toString("utf8"));
    return Boolean(payload && payload.v === 1 && typeof payload.exp === "number" && Date.now() < payload.exp);
  } catch {
    return false;
  }
}

function isSecureForwardedRequest(req) {
  if (req.socket && req.socket.encrypted) return true;
  const xfp = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
  return xfp === "https";
}

function buildBridgeSessionSetCookie(req, bridgeToken) {
  const val = mintBridgeSessionCookieValue(bridgeToken);
  const maxAge = Math.floor(BRIDGE_SESSION_TTL_MS / 1000);
  const secureFlag = isSecureForwardedRequest(req) ? "; Secure" : "";
  return `${BRIDGE_COOKIE_NAME}=${val}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secureFlag}`;
}

function parseHostHeader(rawHost) {
  if (typeof rawHost !== "string") return null;
  const trimmed = rawHost.trim();
  if (!trimmed || /[\s/\\?#@]/.test(trimmed)) return null;
  try {
    const u = new URL(`http://${trimmed}`);
    return {
      raw: trimmed.toLowerCase(),
      host: u.host.toLowerCase(),
      hostname: u.hostname.toLowerCase()
    };
  } catch {
    return null;
  }
}

// SSH destination validation: values starting with "-" (or containing shell/ssh
// option syntax) must never reach the ssh command line.
const SSH_USER_PATTERN = /^[A-Za-z_][A-Za-z0-9._-]{0,31}$/;
const SSH_HOST_ERROR = "serverHost 不合法：请填写合法的主机名、IPv4 或 IPv6 地址（不能以 - 开头或包含空格等特殊字符）";
const SSH_USER_ERROR = "serverUser 不合法：必须以字母或下划线开头，只能包含字母、数字、.、_、-，且不超过 32 个字符";

function isValidSshServerHost(rawHost) {
  const host = typeof rawHost === "string" ? rawHost.trim() : "";
  if (!host) return true; // empty host is handled by the "please fill in" checks
  if (host.length > 253) return false;
  // IPv6: only hex digits and ":", with at least one ":".
  if (host.includes(":")) return /^[0-9A-Fa-f:]+$/.test(host);
  // Hostname / IPv4: alphanumeric labels with "-" and ".", no leading/trailing "-" per label.
  if (!/^[A-Za-z0-9.-]+$/.test(host)) return false;
  return host.split(".").every((label) => label.length > 0 && !label.startsWith("-") && !label.endsWith("-"));
}

function cleanupStaleAskpassFiles() {
  try {
    if (!existsSync(DSH_HOME)) return;
    for (const file of readdirSync(DSH_HOME)) {
      if (/^askpass_.*\.(js|cmd|sh)$/i.test(file)) {
        try { unlinkSync(join(DSH_HOME, file)); } catch (_) {}
      }
    }
  } catch (_) {}
}

function renderBridgeAuthPage() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>DSH 安全验证</title>
<style>
  *{box-sizing:border-box}
  body{margin:0;min-height:100vh;background:#0b1120;color:#e2e8f0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;display:flex;align-items:center;justify-content:center;padding:20px}
  .card{width:100%;max-width:420px;background:#111827;border:1px solid #334155;border-radius:16px;padding:24px;box-shadow:0 20px 45px rgba(0,0,0,.5)}
  h1{margin:0 0 8px;font-size:18px;color:#f8fafc}
  p{margin:0 0 18px;font-size:13px;line-height:1.5;color:#94a3b8}
  label{display:block;font-size:12px;color:#cbd5e1;margin-bottom:6px}
  input{width:100%;padding:10px 12px;border-radius:8px;border:1px solid #334155;background:#0f172a;color:#f8fafc;font-size:14px;outline:none}
  input:focus{border-color:#38bdf8}
  button{margin-top:14px;width:100%;padding:11px;border:none;border-radius:8px;background:#2563eb;color:#fff;font-size:14px;font-weight:600;cursor:pointer}
  button:disabled{opacity:.6;cursor:not-allowed}
  .err{margin-top:12px;font-size:12px;color:#fca5a5;min-height:18px}
</style>
</head>
<body>
  <form class="card" id="f">
    <h1>🔒 DSH 远程网桥验证</h1>
    <p>请输入 PC 端「云服务器远程穿透」面板中的 <strong>Bridge Token</strong>（或直接粘贴 <code>dsh-tunnel://</code> 配对码）以继续访问。</p>
    <label for="tk">访问令牌 (Bridge Token)</label>
    <input id="tk" type="password" autocomplete="off" placeholder="粘贴 Bridge Token 或 dsh-tunnel://..." required>
    <button id="btn" type="submit">验证并进入 DSH</button>
    <div class="err" id="err"></div>
  </form>
  <script>
    function extractToken(raw) {
      var s = (raw || "").trim();
      if (s.indexOf("dsh-tunnel://") === 0) {
        try {
          var u = new URL(s);
          var d = u.searchParams.get("d");
          if (d) {
            var b64 = d.replace(/-/g, "+").replace(/_/g, "/");
            while (b64.length % 4) b64 += "=";
            var obj = JSON.parse(decodeURIComponent(escape(atob(b64))));
            if (obj && obj.token) return String(obj.token).trim();
          }
        } catch (_) {}
      }
      return s;
    }
    document.getElementById("f").addEventListener("submit", function(e) {
      e.preventDefault();
      var btn = document.getElementById("btn");
      var err = document.getElementById("err");
      var token = extractToken(document.getElementById("tk").value);
      err.textContent = "";
      if (!token) { err.textContent = "请输入有效令牌"; return; }
      btn.disabled = true;
      fetch("/_dsh_bridge_auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: token })
      }).then(function(r) {
        if (r.ok) { window.location.reload(); return; }
        return r.json().catch(function(){return {};}).then(function(d) {
          throw new Error(d.error || ("HTTP " + r.status));
        });
      }).catch(function(ex) {
        btn.disabled = false;
        err.textContent = "验证失败：" + (ex.message || "Token 无效");
      });
    });
  </script>
</body>
</html>`;
}

export function apply(ctx) {
  let pluginVersion = "unknown";
  try {
    pluginVersion = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")).version || "unknown";
  } catch (_) {}
  logger.info(`[dsh-cloud-tunnel] plugin v${pluginVersion} starting (Node ${process.version}, platform ${process.platform})`);
  cleanupStaleAskpassFiles();
  let config = loadConfig();
  activeConfig = config;
  let bridgeServer = null;
  let currentBridgePort = null;
  let bridgeTarget = null;
  let bridgeError = null;
  let bridgeRetryTimer = null;
  let bridgeRetryAttempt = 0;
  const bridgeUpgradeConnections = new Set();
  const authFailures = new Map();
  let activeSshProc = null;
  let sshGeneration = 0;
  let sshQueue = Promise.resolve();
  let sshStatus = "disconnected"; // "connected" | "connecting" | "disconnected" | "error"
  let lastError = null;
  let retryTimer = null;
  let connectTimer = null;
  let reconnectAttempts = 0;
  let isDisposing = false;

  function enqueueSshOp(fn) {
    const next = sshQueue.then(fn, fn);
    sshQueue = next.catch(() => {});
    return next;
  }

  function clearTimers() {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (connectTimer) {
      clearTimeout(connectTimer);
      connectTimer = null;
    }
  }

  function removePidFile() {
    try {
      if (existsSync(PID_FILE)) unlinkSync(PID_FILE);
    } catch (_) {}
  }

  function cleanupOrphanTunnelProcesses(remotePort, localPort) {
    return new Promise((resolve) => {
      const forwardSpec = `127.0.0.1:${remotePort}:127.0.0.1:${localPort}`;
      if (process.platform === "win32") {
        const psScript = `$ErrorActionPreference='SilentlyContinue'; Get-CimInstance Win32_Process -Filter "Name='ssh.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('${forwardSpec}') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`;
        execFile(
          "powershell",
          ["-NoProfile", "-NonInteractive", "-Command", psScript],
          { windowsHide: true, timeout: 10000 },
          () => resolve()
        );
      } else {
        execFile(
          "pkill",
          ["-f", `ssh.*-R.*${forwardSpec}`],
          { timeout: 5000 },
          () => resolve()
        );
      }
    });
  }

  function cleanupStalePidFile(remotePort, localPort) {
    return new Promise((resolve) => {
      const finishOrphans = () => {
        if (remotePort && localPort) {
          cleanupOrphanTunnelProcesses(remotePort, localPort).then(resolve);
        } else {
          resolve();
        }
      };
      try {
        if (!existsSync(PID_FILE)) return finishOrphans();
        const pidStr = readFileSync(PID_FILE, "utf8").trim();
        removePidFile();
        const pid = Number(pidStr);
        if (!Number.isInteger(pid) || pid <= 0) return finishOrphans();
        if (process.platform === "win32") {
          execFile("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { windowsHide: true, timeout: 2000 }, (err, stdout) => {
            if (!err && stdout && /ssh\.exe/i.test(stdout)) {
              execFile("taskkill", ["/F", "/T", "/PID", String(pid)], { windowsHide: true, timeout: 2000 }, () => finishOrphans());
            } else {
              finishOrphans();
            }
          });
        } else {
          try { process.kill(pid, "SIGTERM"); } catch (_) {}
          finishOrphans();
        }
      } catch (_) {
        finishOrphans();
      }
    });
  }

  function killProcessGracefully(proc) {
    return new Promise((resolve) => {
      if (!proc || proc.exitCode !== null || proc.killed) {
        return resolve();
      }
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimeout);
        resolve();
      };
      proc.once("close", done);
      proc.once("exit", done);

      const killTimeout = setTimeout(() => {
        if (process.platform === "win32" && proc.pid) {
          execFile("taskkill", ["/F", "/T", "/PID", String(proc.pid)], { windowsHide: true }, () => done());
        } else {
          try { proc.kill("SIGKILL"); } catch (_) {}
          done();
        }
      }, 800);

      try {
        proc.kill("SIGTERM");
      } catch (_) {
        done();
      }
    });
  }

  function stopSsh(updateStatus = true) {
    const myGen = ++sshGeneration;
    clearTimers();
    reconnectAttempts = 0;
    if (updateStatus) {
      sshStatus = "disconnected";
      lastError = null;
    }
    return enqueueSshOp(async () => {
      const proc = activeSshProc;
      activeSshProc = null;
      if (proc) {
        await killProcessGracefully(proc);
      }
      removePidFile();
      if (updateStatus && myGen === sshGeneration) {
        sshStatus = "disconnected";
        lastError = null;
      }
    });
  }

  function startSsh() {
    const myGen = ++sshGeneration;
    clearTimers();
    if (config.enabled && config.serverHost && config.serverHost.trim()) {
      sshStatus = "connecting";
      lastError = null;
    }
    return enqueueSshOp(async () => {
      const prevProc = activeSshProc;
      activeSshProc = null;
      if (prevProc) {
        await killProcessGracefully(prevProc);
      }
      const remotePort = String(Number(config.remotePort) || 58001);
      const localPort = String(Number(config.localPort) || 58000);
      await cleanupStalePidFile(remotePort, localPort);

      if (isDisposing || myGen !== sshGeneration) return;

      if (!config.enabled) {
        sshStatus = "disconnected";
        lastError = null;
        return;
      }

      if (!config.serverHost || !config.serverHost.trim()) {
        sshStatus = "error";
        lastError = "请先填写云服务器 IP / 域名并保存配置";
        return;
      }

      sshStatus = "connecting";
      lastError = null;

      const host = config.serverHost.trim();
      const port = String(Number(config.serverPort) || 22);
      const user = (config.serverUser || "root").trim();

      if (!isValidSshServerHost(host)) {
        sshStatus = "error";
        lastError = SSH_HOST_ERROR;
        logger.error(`[dsh-cloud-tunnel] ${lastError}`);
        return;
      }
      if (!SSH_USER_PATTERN.test(user)) {
        sshStatus = "error";
        lastError = SSH_USER_ERROR;
        logger.error(`[dsh-cloud-tunnel] ${lastError}`);
        return;
      }

      const sshArgs = [
        "-N",
        "-T",
        "-R", `127.0.0.1:${remotePort}:127.0.0.1:${localPort}`,
        "-p", port,
        "-o", "LogLevel=DEBUG1",
        "-o", "StrictHostKeyChecking=accept-new",
        "-o", `UserKnownHostsFile="${join(DSH_HOME, "cloud-tunnel-known_hosts")}"`,
        "-o", "ServerAliveInterval=15",
        "-o", "ServerAliveCountMax=3",
        "-o", "ExitOnForwardFailure=yes",
        "-o", "ConnectTimeout=10"
      ];

      const env = { ...process.env };

      let keyPath = (config.keyPath || "").trim();
      if (keyPath.startsWith("~")) {
        keyPath = join(homedir(), keyPath.slice(1));
      }
      if (keyPath && existsSync(keyPath)) {
        sshArgs.push("-o", "BatchMode=yes", "-i", keyPath);
      } else {
        lastError = `私钥文件未找到: ${keyPath || "(未填写)"}`;
        sshStatus = "error";
        logger.error(`[dsh-cloud-tunnel] ${lastError}`);
        return;
      }

      logger.info(`[dsh-cloud-tunnel] Starting SSH tunnel: ${user}@${host}:${port} (remote forward 127.0.0.1:${remotePort} -> 127.0.0.1:${localPort})`);
      sshArgs.push(`${user}@${host}`);

      const markConnected = () => {
        if (myGen !== sshGeneration || isDisposing) return;
        if (connectTimer) {
          clearTimeout(connectTimer);
          connectTimer = null;
        }
        if (sshStatus !== "connected") {
          sshStatus = "connected";
          lastError = null;
          reconnectAttempts = 0;
          logger.info(`[dsh-cloud-tunnel] SSH tunnel established -> ${user}@${host}:${remotePort}`);
        }
      };

      try {
        const proc = spawn("ssh", sshArgs, {
          env,
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"]
        });
        activeSshProc = proc;
        if (proc.pid) {
          try {
            mkdirSync(DSH_HOME, { recursive: true });
            writeFileSync(PID_FILE, String(proc.pid), "utf8");
          } catch (_) {}
        }

        let stderrBuf = "";
        let sawDebugOutput = false;

        connectTimer = setTimeout(() => {
          if (proc !== activeSshProc || myGen !== sshGeneration || isDisposing) return;
          if (sshStatus !== "connecting") return;
          if (!sawDebugOutput) {
            markConnected();
            return;
          }
          // OpenSSH is active but did not finish remote port forwarding within 15s
          lastError = "SSH 连接或端口转发超时（15 秒未就绪），正在重试";
          sshStatus = "error";
          logger.warn(`[dsh-cloud-tunnel] ${lastError}`);
          killProcessGracefully(proc);
        }, 15000);

        proc.stderr.on("data", (data) => {
          if (proc !== activeSshProc || myGen !== sshGeneration) return;
          const msg = data.toString();
          stderrBuf = (stderrBuf + msg).slice(-16384);
          if (/^debug\d+:/im.test(msg)) {
            sawDebugOutput = true;
          } else if (msg.trim()) {
            logger.warn(`[dsh-cloud-tunnel] SSH stderr: ${msg.trim()}`);
          }
          if (/remote forward success|All remote forwarding requests processed|Allocated port \d+/i.test(stderrBuf)) {
            markConnected();
          }
        });

        proc.on("close", (code) => {
          if (proc !== activeSshProc || myGen !== sshGeneration) {
            return;
          }
          clearTimers();
          activeSshProc = null;
          removePidFile();

          if (isDisposing) return;

          if (!config.enabled) {
            sshStatus = "disconnected";
            lastError = null;
            return;
          }

          const failure = classifySshFailure(stderrBuf, code, remotePort);
          lastError = lastError && sshStatus === "error" && !stderrBuf.trim() ? lastError : failure.message;
          sshStatus = "error";
          logger.info(`[dsh-cloud-tunnel] SSH tunnel exited with code ${code}: ${lastError}`);

          if (!failure.retryable) {
            return;
          }

          const delayMs = Math.min(60000, 5000 * (2 ** Math.min(reconnectAttempts, 4)));
          reconnectAttempts += 1;
          logger.info(`[dsh-cloud-tunnel] SSH reconnect scheduled in ${delayMs / 1000}s (attempt #${reconnectAttempts})`);
          retryTimer = setTimeout(() => {
            if (isDisposing || !config.enabled || myGen !== sshGeneration) return;
            logger.info(`[dsh-cloud-tunnel] Reconnecting SSH tunnel (attempt #${reconnectAttempts})...`);
            startSsh();
          }, delayMs);
        });

        proc.on("error", (err) => {
          if (proc !== activeSshProc || myGen !== sshGeneration) return;
          clearTimers();
          activeSshProc = null;
          removePidFile();
          lastError = err && err.code === "ENOENT"
            ? "未找到 ssh 命令，请确认系统已安装 OpenSSH Client"
            : `无法启动 SSH: ${err.message}`;
          sshStatus = "error";
          logger.error(`[dsh-cloud-tunnel] ${lastError}`);
        });
      } catch (e) {
        lastError = e.message;
        sshStatus = "error";
        logger.error(`[dsh-cloud-tunnel] Failed to spawn SSH: ${e.message}`);
      }
    });
  }

  function getAllowedHosts(localPort) {
    const hosts = new Set([
      `127.0.0.1:${localPort}`,
      `localhost:${localPort}`,
      `[::1]:${localPort}`
    ]);
    let publicPort = null;
    try {
      const rawUrl = String(config.publicUrl || "").trim();
      if (rawUrl) {
        const u = new URL(rawUrl.includes("://") ? rawUrl : `https://${rawUrl}`);
        if (u.host) hosts.add(u.host.toLowerCase());
        if (u.hostname) hosts.add(u.hostname.toLowerCase());
        if (u.port) publicPort = u.port;
      }
    } catch (_) {}
    const srvHost = String(config.serverHost || "").trim().toLowerCase();
    if (srvHost && !/[\s/\\?#@]/.test(srvHost)) {
      hosts.add(srvHost);
      if (publicPort) hosts.add(`${srvHost}:${publicPort}`);
    }
    return hosts;
  }

  function validateBridgeSecurity(req, localPort, isUpgrade) {
    if (typeof req.url !== "string" || !req.url.startsWith("/") || /[\r\n]/.test(req.url)) {
      return { ok: false, status: 400, reason: "Invalid request target" };
    }
    const parsedHost = parseHostHeader(req.headers.host);
    const allowedHosts = getAllowedHosts(localPort);
    if (!parsedHost || (!allowedHosts.has(parsedHost.raw) && !allowedHosts.has(parsedHost.host))) {
      return { ok: false, status: 403, reason: "Host header not allowed" };
    }

    const sfs = typeof req.headers["sec-fetch-site"] === "string"
      ? req.headers["sec-fetch-site"].trim().toLowerCase()
      : "";
    if (sfs === "cross-site") {
      return { ok: false, status: 403, reason: "Cross-site request blocked" };
    }

    if (req.headers.origin !== undefined) {
      const rawOrigin = String(req.headers.origin).trim();
      if (!rawOrigin || rawOrigin.toLowerCase() === "null") {
        return { ok: false, status: 403, reason: "Null origin blocked" };
      }
      let originUrl;
      try {
        originUrl = new URL(rawOrigin);
      } catch {
        return { ok: false, status: 403, reason: "Malformed Origin header" };
      }
      if (originUrl.protocol !== "http:" && originUrl.protocol !== "https:") {
        return { ok: false, status: 403, reason: "Unsupported Origin scheme" };
      }
      const oHost = originUrl.host.toLowerCase();
      const oHostname = originUrl.hostname.toLowerCase();
      if (oHostname !== parsedHost.hostname || (!allowedHosts.has(oHost) && !allowedHosts.has(oHostname))) {
        return { ok: false, status: 403, reason: "Origin mismatch" };
      }
    } else if (isUpgrade || (req.method !== "GET" && req.method !== "HEAD")) {
      if (req.headers.referer !== undefined) {
        try {
          const refUrl = new URL(String(req.headers.referer));
          const rHost = refUrl.host.toLowerCase();
          const rHostname = refUrl.hostname.toLowerCase();
          if (rHostname !== parsedHost.hostname || (!allowedHosts.has(rHost) && !allowedHosts.has(rHostname))) {
            return { ok: false, status: 403, reason: "Referer mismatch" };
          }
        } catch {
          return { ok: false, status: 403, reason: "Malformed Referer header" };
        }
      }
    }

    return { ok: true };
  }

  function getClientKey(req) {
    return (req.socket && req.socket.remoteAddress) ? String(req.socket.remoteAddress) : "unknown";
  }

  // Audit client IP: when the tunnel peer is loopback (cloud Nginx forwarding via
  // the SSH tunnel), the real client address arrives in X-Real-IP; otherwise use
  // the socket address. Rate-limit keys still use getClientKey (unchanged).
  function getClientIp(req) {
    const remote = getClientKey(req);
    if (remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1") {
      const real = req.headers["x-real-ip"];
      if (typeof real === "string" && real.trim()) return real.trim();
    }
    return remote;
  }

  // Log a rate-limit hit once per client per window.
  function logRateLimited(clientKey, clientIp, where) {
    const rec = authFailures.get(clientKey);
    if (rec && !rec.limitLogged) {
      rec.limitLogged = true;
      logger.warn(`[dsh-cloud-tunnel] Bridge rate limit triggered: client=${clientIp} (${where})`);
    }
  }

  function isRateLimited(clientKey) {
    const now = Date.now();
    const rec = authFailures.get(clientKey);
    if (!rec) return false;
    if (now - rec.windowStart > 60000) {
      authFailures.delete(clientKey);
      return false;
    }
    return rec.count >= 20;
  }

  function recordAuthFailure(clientKey) {
    const now = Date.now();
    const rec = authFailures.get(clientKey);
    if (!rec || now - rec.windowStart > 60000) {
      authFailures.set(clientKey, { count: 1, windowStart: now });
    } else {
      rec.count += 1;
    }
  }

  function clearAuthFailures(clientKey) {
    authFailures.delete(clientKey);
  }

  function extractBridgeTokenFromReq(req) {
    const hdrToken = req.headers["x-dsh-bridge-token"];
    if (typeof hdrToken === "string" && hdrToken.trim()) {
      return { token: hdrToken.trim(), source: "x-header" };
    }
    const authHdr = req.headers.authorization;
    if (typeof authHdr === "string") {
      const m = authHdr.match(/^Bearer\s+(.+)$/i);
      if (m && m[1] && m[1].trim()) {
        return { token: m[1].trim(), source: "bearer" };
      }
    }
    return { token: "", source: null };
  }

  function authenticateRequest(req) {
    const cookies = parseCookies(req.headers.cookie || "");
    const sessionCookie = cookies.get(BRIDGE_COOKIE_NAME);
    const hasValidSession = Boolean(sessionCookie && verifyBridgeSessionCookieValue(sessionCookie, config.bridgeToken));

    const { token, source } = extractBridgeTokenFromReq(req);
    const hasHeaderToken = Boolean(token);
    const headerTokenValid = hasHeaderToken && constantTimeEqualStr(token, config.bridgeToken);

    if (headerTokenValid) {
      return { authenticated: true, via: "token", tokenSource: source, hasValidSession };
    }
    if (hasValidSession) {
      return { authenticated: true, via: "session", tokenSource: null, hasValidSession: true };
    }
    return { authenticated: false, badHeaderToken: hasHeaderToken };
  }

  function clearBridgeRetryTimer() {
    if (bridgeRetryTimer) {
      clearTimeout(bridgeRetryTimer);
      bridgeRetryTimer = null;
    }
  }

  function destroyBridgeUpgradeConnections() {
    for (const conn of bridgeUpgradeConnections) {
      try { conn.clientSocket.destroy(); } catch (_) {}
      try { conn.proxySocket.destroy(); } catch (_) {}
    }
    bridgeUpgradeConnections.clear();
  }

  function scheduleBridgeRetry(reason, targetDshPort, targetDshHost, targetIsHttps) {
    if (isDisposing) return;
    if (bridgeRetryAttempt >= BRIDGE_RETRY_DELAYS_MS.length) {
      logger.error(`[dsh-cloud-tunnel] Bridge retries exhausted: ${reason}`);
      return;
    }
    const delayMs = BRIDGE_RETRY_DELAYS_MS[bridgeRetryAttempt];
    bridgeRetryAttempt += 1;
    bridgeError = `${reason}，将在 ${delayMs / 1000} 秒后重试`;
    logger.warn(`[dsh-cloud-tunnel] Bridge retry scheduled in ${delayMs / 1000}s (attempt ${bridgeRetryAttempt}/${BRIDGE_RETRY_DELAYS_MS.length}): ${reason}`);
    clearBridgeRetryTimer();
    bridgeRetryTimer = setTimeout(() => {
      bridgeRetryTimer = null;
      if (isDisposing) return;
      attemptBridge(targetDshPort, targetDshHost, targetIsHttps).then((ok) => {
        if (!ok || isDisposing) return;
        if (config.enabled && config.autoStart && config.serverHost && config.serverHost.trim() && !activeSshProc) {
          startSsh();
        }
      });
    }, delayMs);
  }

  function closeBridgeServer() {
    return new Promise((resolve) => {
      clearBridgeRetryTimer();
      destroyBridgeUpgradeConnections();
      if (!bridgeServer) return resolve();
      const srv = bridgeServer;
      const closingPort = currentBridgePort;
      bridgeServer = null;
      currentBridgePort = null;
      bridgeTarget = null;
      if (!srv.listening) return resolve();
      logger.info(`[dsh-cloud-tunnel] Bridge server on 127.0.0.1:${closingPort} shutting down`);
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(t);
        resolve();
      };
      const t = setTimeout(finish, 1000);
      try {
        if (typeof srv.closeAllConnections === "function") {
          srv.closeAllConnections();
        }
        srv.close(() => finish());
      } catch (_) {
        finish();
      }
    });
  }

  function isBridgeActive() {
    return Boolean(bridgeServer && bridgeServer.listening);
  }

  async function ensureBridge(targetDshPort, targetDshHost = "127.0.0.1", targetIsHttps = false) {
    const localPort = Number(config.localPort) || 58000;
    clearBridgeRetryTimer();
    bridgeRetryAttempt = 0;
    const sameTarget = bridgeTarget
      && bridgeTarget.port === targetDshPort
      && bridgeTarget.host === targetDshHost
      && bridgeTarget.isHttps === targetIsHttps;
    if (bridgeServer && bridgeServer.listening && currentBridgePort === localPort && sameTarget) {
      bridgeError = null;
      return true;
    }
    return await attemptBridge(targetDshPort, targetDshHost, targetIsHttps);
  }

  async function attemptBridge(targetDshPort, targetDshHost = "127.0.0.1", targetIsHttps = false) {
    const localPort = Number(config.localPort) || 58000;
    const listenHost = "127.0.0.1";
    await closeBridgeServer();
    bridgeError = null;
    bridgeTarget = { port: targetDshPort, host: targetDshHost, isHttps: targetIsHttps };

    const connectHost = resolveDshConnectHost(targetDshHost);
    const authorityHost = resolveDshAuthorityHost(targetDshHost);
    const scheme = targetIsHttps ? "https" : "http";

    bridgeServer = createServer((req, res) => {
      res.setHeader("X-Content-Type-Options", "nosniff");

      const sec = validateBridgeSecurity(req, localPort, false);
      if (!sec.ok) {
        res.writeHead(sec.status, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store"
        });
        res.end(JSON.stringify({ error: sec.reason }));
        return;
      }

      const reqPath = (req.url || "/").split("?")[0];
      const clientKey = getClientKey(req);

      if (reqPath === "/_dsh_bridge_auth") {
        if (req.method !== "POST") {
          res.writeHead(405, { "Content-Type": "application/json", "Cache-Control": "no-store" });
          res.end(JSON.stringify({ ok: false, error: "Method not allowed" }));
          return;
        }
        if (isRateLimited(clientKey)) {
          logRateLimited(clientKey, getClientIp(req), "auth");
          res.writeHead(429, { "Content-Type": "application/json", "Cache-Control": "no-store" });
          res.end(JSON.stringify({ ok: false, error: "尝试次数过多，请稍后再试" }));
          return;
        }
        let body = "";
        let tooLarge = false;
        req.on("data", (chunk) => {
          body += chunk;
          if (body.length > 4096) {
            tooLarge = true;
            req.destroy();
          }
        });
        req.on("end", () => {
          if (tooLarge) {
            if (!res.headersSent) {
              res.writeHead(413, { "Content-Type": "application/json", "Cache-Control": "no-store" });
              res.end(JSON.stringify({ ok: false, error: "Payload too large" }));
            }
            return;
          }
          let candidate = extractBridgeTokenFromReq(req).token;
          if (!candidate && body) {
            try {
              const parsed = JSON.parse(body);
              if (parsed && typeof parsed.token === "string") {
                candidate = parsed.token.trim();
              }
            } catch (_) {}
          }
          if (!candidate || !constantTimeEqualStr(candidate, config.bridgeToken)) {
            recordAuthFailure(clientKey);
            logger.warn(`[dsh-cloud-tunnel] Bridge auth failed: client=${getClientIp(req)} method=${req.method} path=${reqPath}`);
            res.writeHead(401, { "Content-Type": "application/json", "Cache-Control": "no-store" });
            res.end(JSON.stringify({ ok: false, error: "Bridge Token 无效" }));
            return;
          }
          clearAuthFailures(clientKey);
          logger.info(`[dsh-cloud-tunnel] Bridge token login ok: client=${getClientIp(req)} path=${reqPath}`);
          res.writeHead(200, {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
            "Set-Cookie": buildBridgeSessionSetCookie(req, config.bridgeToken)
          });
          res.end(JSON.stringify({ ok: true }));
        });
        return;
      }

      if (reqPath === "/_dsh_bridge_logout" && req.method === "POST") {
        const secureFlag = isSecureForwardedRequest(req) ? "; Secure" : "";
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
          "Set-Cookie": `${BRIDGE_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureFlag}`
        });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (isRateLimited(clientKey)) {
        logRateLimited(clientKey, getClientIp(req), "request");
        res.writeHead(429, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ error: "Too many failed auth attempts" }));
        return;
      }

      const auth = authenticateRequest(req);
      if (!auth.authenticated) {
        logger.warn(`[dsh-cloud-tunnel] Bridge auth failed: client=${getClientIp(req)} method=${req.method} path=${reqPath}`);
        if (auth.badHeaderToken) {
          recordAuthFailure(clientKey);
        }
        if (reqPath === "/_dsh_ping") {
          res.writeHead(401, {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store"
          });
          res.end(JSON.stringify({
            status: "unauthorized",
            plugin: "dsh-cloud-tunnel",
            authRequired: true
          }));
          return;
        }
        const accept = String(req.headers.accept || "");
        if (req.method === "GET" && accept.includes("text/html") && !reqPath.startsWith("/api/")) {
          res.writeHead(401, {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Frame-Options": "DENY"
          });
          res.end(renderBridgeAuthPage());
          return;
        }
        res.writeHead(401, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store"
        });
        res.end(JSON.stringify({ error: "Unauthorized: valid Bridge Token or session required" }));
        return;
      }

      clearAuthFailures(clientKey);
      if (auth.via === "token") {
        logger.info(`[dsh-cloud-tunnel] Bridge token login ok: client=${getClientIp(req)} path=${reqPath}`);
      }

      if (reqPath === "/_dsh_ping") {
        const headers = {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store"
        };
        if (auth.via === "token" && !auth.hasValidSession) {
          headers["Set-Cookie"] = buildBridgeSessionSetCookie(req, config.bridgeToken);
        }
        res.writeHead(200, headers);
        res.end(JSON.stringify({
          status: "ok",
          plugin: "dsh-cloud-tunnel",
          auth: true,
          bridgeActive: isBridgeActive(),
          hostName: hostname(),
          localPort,
          publicUrl: config.publicUrl || "",
          time: Date.now()
        }));
        return;
      }

      const localOrigin = `${scheme}://${authorityHost}:${targetDshPort}`;
      const clientReqHeaders = { ...req.headers };
      delete clientReqHeaders["x-dsh-bridge-token"];
      if (auth.tokenSource === "bearer") {
        delete clientReqHeaders.authorization;
      }
      clientReqHeaders.host = `${authorityHost}:${targetDshPort}`;
      if (clientReqHeaders.origin !== undefined) {
        clientReqHeaders.origin = localOrigin;
      }
      if (clientReqHeaders.referer !== undefined) {
        try {
          const refUrl = new URL(clientReqHeaders.referer);
          clientReqHeaders.referer = `${localOrigin}${refUrl.pathname}${refUrl.search}`;
        } catch {
          clientReqHeaders.referer = `${localOrigin}/`;
        }
      }
      if (typeof clientReqHeaders["sec-fetch-site"] === "string") {
        clientReqHeaders["sec-fetch-site"] = "same-origin";
      }

      // Inject DSH auth cookie only after bridge authentication succeeds
      const cookieInfo = mintDshCookie(targetDshPort, authorityHost, targetIsHttps);
      const sanitizedCookie = stripBridgeAndDshCookies(clientReqHeaders.cookie || "");
      if (cookieInfo) {
        clientReqHeaders.cookie = sanitizedCookie ? `${sanitizedCookie}; ${cookieInfo.header}` : cookieInfo.header;
      } else if (sanitizedCookie) {
        clientReqHeaders.cookie = sanitizedCookie;
      } else {
        delete clientReqHeaders.cookie;
      }

      const proxyReq = httpRequest({
        hostname: connectHost,
        port: targetDshPort,
        path: req.url,
        method: req.method,
        headers: clientReqHeaders,
      }, (proxyRes) => {
        const resHeaders = { ...proxyRes.headers };
        if (auth.via === "token" && !auth.hasValidSession) {
          const cookieStr = buildBridgeSessionSetCookie(req, config.bridgeToken);
          const existing = resHeaders["set-cookie"];
          if (Array.isArray(existing)) {
            resHeaders["set-cookie"] = [...existing, cookieStr];
          } else if (typeof existing === "string") {
            resHeaders["set-cookie"] = [existing, cookieStr];
          } else {
            resHeaders["set-cookie"] = cookieStr;
          }
        }
        res.writeHead(proxyRes.statusCode, resHeaders);
        proxyRes.pipe(res);
      });

      proxyReq.on("error", (err) => {
        if (!res.headersSent) {
          res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
          res.end(`无法连接到本地 DSH 核心服务 (${err.message})`);
        }
      });

      req.on("error", () => {
        proxyReq.destroy();
      });
      res.on("close", () => {
        if (!res.writableEnded) proxyReq.destroy();
      });

      req.pipe(proxyReq);
    });

    // WebSocket / Upgrade proxy (authenticated & origin-checked)
    bridgeServer.on("upgrade", (req, clientSocket, head) => {
      const sec = validateBridgeSecurity(req, localPort, true);
      if (!sec.ok) {
        try {
          clientSocket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        } catch (_) {}
        clientSocket.destroy();
        return;
      }

      const clientKey = getClientKey(req);
      if (isRateLimited(clientKey)) {
        logRateLimited(clientKey, getClientIp(req), "upgrade");
        try {
          clientSocket.write("HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n");
        } catch (_) {}
        clientSocket.destroy();
        return;
      }

      const auth = authenticateRequest(req);
      if (!auth.authenticated) {
        logger.warn(`[dsh-cloud-tunnel] Bridge WebSocket auth failed: client=${getClientIp(req)} method=${req.method} path=${(req.url || "/").split("?")[0]}`);
        if (auth.badHeaderToken) {
          recordAuthFailure(clientKey);
        }
        try {
          clientSocket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
        } catch (_) {}
        clientSocket.destroy();
        return;
      }

      clearAuthFailures(clientKey);
      if (auth.via === "token") {
        logger.info(`[dsh-cloud-tunnel] Bridge token login ok (WebSocket): client=${getClientIp(req)} path=${(req.url || "/").split("?")[0]}`);
      }
      const cookieInfo = mintDshCookie(targetDshPort, authorityHost, targetIsHttps);
      const localOrigin = `${scheme}://${authorityHost}:${targetDshPort}`;

      const proxySocket = netConnect(targetDshPort, connectHost, () => {
        proxySocket.write(`${req.method} ${req.url} HTTP/${req.httpVersion}\r\n`);
        let cookieWritten = false;
        for (let i = 0; i < req.rawHeaders.length; i += 2) {
          const key = req.rawHeaders[i];
          const val = req.rawHeaders[i + 1];
          const lk = key.toLowerCase();
          if (lk === "x-dsh-bridge-token") {
            continue;
          } else if (lk === "authorization" && auth.tokenSource === "bearer") {
            continue;
          } else if (lk === "host") {
            proxySocket.write(`Host: ${authorityHost}:${targetDshPort}\r\n`);
          } else if (lk === "origin") {
            proxySocket.write(`Origin: ${localOrigin}\r\n`);
          } else if (lk === "referer") {
            let rewrittenRef = `${localOrigin}/`;
            try {
              const refUrl = new URL(val);
              rewrittenRef = `${localOrigin}${refUrl.pathname}${refUrl.search}`;
            } catch {}
            proxySocket.write(`Referer: ${rewrittenRef}\r\n`);
          } else if (lk === "sec-fetch-site") {
            proxySocket.write(`Sec-Fetch-Site: same-origin\r\n`);
          } else if (lk === "cookie") {
            cookieWritten = true;
            const cleaned = stripBridgeAndDshCookies(val);
            if (cookieInfo) {
              const combined = cleaned ? `${cleaned}; ${cookieInfo.header}` : cookieInfo.header;
              proxySocket.write(`Cookie: ${combined}\r\n`);
            } else if (cleaned) {
              proxySocket.write(`Cookie: ${cleaned}\r\n`);
            }
          } else {
            proxySocket.write(`${key}: ${val}\r\n`);
          }
        }
        if (!cookieWritten && cookieInfo) {
          proxySocket.write(`Cookie: ${cookieInfo.header}\r\n`);
        }
        proxySocket.write("\r\n");
        if (head && head.length > 0) {
          proxySocket.write(head);
        }
        clientSocket.pipe(proxySocket);
        proxySocket.pipe(clientSocket);
      });

      const upgradeConn = { clientSocket, proxySocket };
      bridgeUpgradeConnections.add(upgradeConn);
      clientSocket.once("close", () => bridgeUpgradeConnections.delete(upgradeConn));
      proxySocket.once("close", () => bridgeUpgradeConnections.delete(upgradeConn));

      proxySocket.on("error", () => clientSocket.destroy());
      proxySocket.on("close", () => clientSocket.destroy());
      clientSocket.on("error", () => proxySocket.destroy());
      clientSocket.on("close", () => proxySocket.destroy());
    });

    return await new Promise((resolve) => {
      let settled = false;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        resolve(ok);
      };
      const srv = bridgeServer;
      const onListenError = (err) => {
        logger.error(`[dsh-cloud-tunnel] Bridge server error on ${listenHost}:${localPort}: ${err.message}`);
        const reason = `本地网桥端口 ${listenHost}:${localPort} 启动失败: ${err.message}`;
        bridgeError = reason;
        currentBridgePort = null;
        if (bridgeServer === srv) bridgeServer = null;
        try { srv.close(); } catch (_) {}
        scheduleBridgeRetry(reason, targetDshPort, targetDshHost, targetIsHttps);
        finish(false);
      };
      srv.once("error", onListenError);
      srv.listen(localPort, listenHost, () => {
        srv.off("error", onListenError);
        srv.on("error", (err) => {
          logger.error(`[dsh-cloud-tunnel] Bridge runtime error: ${err.message}`);
        });
        bridgeError = null;
        currentBridgePort = localPort;
        logger.info(`[dsh-cloud-tunnel] Local bridge active on ${listenHost}:${localPort} -> ${connectHost}:${targetDshPort}`);
        finish(true);
      });
    });
  }

  // Register API routes into DSH internal Web Server
  ctx.inject(["webServer"], (webCtx) => {
    const dshPort = webCtx.webServer.port;
    const dshHost = webCtx.webServer.host || "127.0.0.1";
    const dshIsHttps = webCtx.webServer.protocol === "https:";
    logger.info(`[dsh-cloud-tunnel] DSH internal webServer detected: ${dshIsHttps ? "https" : "http"}://${dshHost}:${dshPort}`);

    const routeDisposers = [];
    let selfCheckTimer = null;
    webCtx.effect(() => () => {
      if (selfCheckTimer) {
        clearTimeout(selfCheckTimer);
        selfCheckTimer = null;
      }
      while (routeDisposers.length) {
        const dispose = routeDisposers.pop();
        try { dispose(); } catch {}
      }
    }, "dsh-cloud-tunnel: routes");

    // Fail closed: the Host / Origin / Sec-Fetch-Site checks always run, and the
    // request is only admitted when DSH's connection.admit() explicitly accepts it.
    async function guardApiRequest(req, res) {
      const sfs = String(req.headers["sec-fetch-site"] || "").trim().toLowerCase();
      if (sfs === "cross-site") {
        res.writeHead(403, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ error: "Cross-site request blocked" }));
        return false;
      }
      const parsedHost = parseHostHeader(req.headers.host);
      const loopbackHosts = new Set(["127.0.0.1", "localhost", "::1", "[::1]", resolveDshConnectHost(dshHost).toLowerCase()]);
      if (!parsedHost || !loopbackHosts.has(parsedHost.hostname)) {
        res.writeHead(403, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ error: "Forbidden host" }));
        return false;
      }
      if (req.headers.origin !== undefined) {
        try {
          const originUrl = new URL(String(req.headers.origin));
          if (originUrl.host.toLowerCase() !== parsedHost.host) {
            res.writeHead(403, { "Content-Type": "application/json", "Cache-Control": "no-store" });
            res.end(JSON.stringify({ error: "Origin mismatch" }));
            return false;
          }
        } catch {
          res.writeHead(403, { "Content-Type": "application/json", "Cache-Control": "no-store" });
          res.end(JSON.stringify({ error: "Malformed Origin" }));
          return false;
        }
      }

      const unavailable = () => {
        sendJson(res, 503, { error: "DSH 鉴权服务不可用，已拒绝请求" });
        return false;
      };
      const connection = webCtx.get("connection");
      if (!connection || typeof connection.admit !== "function") {
        return unavailable();
      }
      let admission;
      try {
        admission = connection.admit(req);
        if (admission && typeof admission.then === "function") {
          admission = await admission;
        }
      } catch {
        return unavailable();
      }
      if (admission && typeof admission === "object") {
        if (admission.peer) return true;
        if (typeof admission.rejection === "number") {
          res.writeHead(admission.rejection, { "Content-Type": "application/json", "Cache-Control": "no-store" });
          res.end(JSON.stringify({ error: admission.rejection === 401 ? "Unauthorized" : "Forbidden" }));
          return false;
        }
      }
      // undefined, empty object, or any structure we do not understand: refuse.
      return unavailable();
    }

    function sendJson(res, statusCode, payload) {
      res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify(payload));
    }

    function readJsonBody(req, res, maxBytes = 65536) {
      return new Promise((resolve) => {
        let body = "";
        let tooLarge = false;
        req.on("data", (chunk) => {
          body += chunk;
          if (body.length > maxBytes) {
            tooLarge = true;
            req.destroy();
          }
        });
        req.on("end", () => {
          if (tooLarge) {
            if (!res.headersSent) sendJson(res, 413, { error: "Payload too large" });
            resolve(null);
            return;
          }
          try {
            resolve(JSON.parse(body || "{}"));
          } catch (e) {
            sendJson(res, 400, { error: `JSON 解析失败: ${e.message}` });
            resolve(null);
          }
        });
        req.on("error", () => resolve(null));
      });
    }

    // ---- DSH login-format self-check -------------------------------------
    // Probe our own status route on the DSH internal webServer twice: once
    // without a cookie (must be refused) and once with a minted DSH cookie
    // (must be accepted). This detects DSH upgrades that change the cookie
    // format or rotate the signing secret.
    let dshAuthCheck = null;
    let selfCheckTail = Promise.resolve();

    function probeDshAuthStatus(cookieHeader) {
      const connectHost = resolveDshConnectHost(dshHost);
      const authorityHost = resolveDshAuthorityHost(dshHost);
      return new Promise((resolve, reject) => {
        const headers = { Host: `${authorityHost}:${dshPort}` };
        if (cookieHeader) headers.Cookie = cookieHeader;
        const probeReq = httpRequest({
          hostname: connectHost,
          port: dshPort,
          path: "/api/cloud-tunnel/status",
          method: "GET",
          headers
        }, (probeRes) => {
          probeRes.resume();
          resolve(probeRes.statusCode);
        });
        probeReq.setTimeout(5000, () => {
          probeReq.destroy(new Error("请求超时（5 秒）"));
        });
        probeReq.on("error", reject);
        probeReq.end();
      });
    }

    async function doDshAuthSelfCheck() {
      const finish = (state, message) => {
        dshAuthCheck = { state, message, checkedAt: Date.now() };
        if (state === "incompatible") {
          logger.warn(`[dsh-cloud-tunnel] DSH 登录自检: ${message}`);
        } else {
          logger.info(`[dsh-cloud-tunnel] DSH 登录自检: ${state} - ${message}`);
        }
        return dshAuthCheck;
      };
      const authorityHost = resolveDshAuthorityHost(dshHost);
      try {
        const cookie = mintDshCookie(dshPort, authorityHost, dshIsHttps);
        if (!cookie) {
          return finish("incompatible", "未找到 DSH 浏览器会话签名密钥");
        }
        const statusA = await probeDshAuthStatus(null);
        let statusB = await probeDshAuthStatus(cookie.header);
        if ((statusA === 401 || statusA === 403) && statusB === 200) {
          return finish("ok", "DSH 登录凭证格式正常");
        }
        if (statusB === 401 || statusB === 403) {
          // The secret may have been rotated on disk: reload it and retry once.
          cachedSecret = loadDshSecret();
          const retryCookie = mintDshCookie(dshPort, authorityHost, dshIsHttps);
          if (!retryCookie) {
            return finish("incompatible", "未找到 DSH 浏览器会话签名密钥");
          }
          statusB = await probeDshAuthStatus(retryCookie.header);
          if (statusB === 401 || statusB === 403) {
            return finish("incompatible", "DSH 登录凭证格式不兼容（可能是 DSH 升级导致），手机端将无法登录 DSH");
          }
          if ((statusA === 401 || statusA === 403) && statusB === 200) {
            return finish("ok", "DSH 登录凭证格式正常");
          }
        }
        if (statusA === 200) {
          return finish("unknown", "DSH 未对该接口强制鉴权，无法确认凭证格式");
        }
        return finish("unknown", `自检请求返回非预期状态码（无凭证: ${statusA}，带凭证: ${statusB}）`);
      } catch (err) {
        return finish("unknown", `自检请求失败: ${(err && err.message) || String(err)}`);
      }
    }

    // Only one self-check runs at a time; callers queue behind the current one.
    function runDshAuthSelfCheck() {
      const task = selfCheckTail.then(doDshAuthSelfCheck, doDshAuthSelfCheck);
      selfCheckTail = task.catch(() => {});
      return task;
    }

    const registerRoute = (route) => {
      routeDisposers.push(webCtx.webServer.register({
        ...route,
        handler: async (req, res) => {
          if (!(await guardApiRequest(req, res))) return;
          if (req.method === "POST") {
            const contentType = String(req.headers["content-type"] || "").trim().toLowerCase();
            if (!contentType.startsWith("application/json")) {
              sendJson(res, 415, { error: "Content-Type 必须为 application/json" });
              return;
            }
          }
          return route.handler(req, res);
        }
      }));
    };

    // API: GET Status
    registerRoute({
      kind: "exact",
      path: "/api/cloud-tunnel/status",
      handler: (req, res) => {
        sendJson(res, 200, {
          status: sshStatus,
          lastError,
          bridgeActive: isBridgeActive(),
          bridgeError,
          dshAuth: dshAuthCheck,
          hostName: hostname(),
          dshPort,
          listenHost: "127.0.0.1",
          bridgeToken: config.bridgeToken,
          config: {
            enabled: config.enabled,
            serverHost: config.serverHost,
            serverPort: config.serverPort,
            serverUser: config.serverUser,
            authType: config.authType,
            keyPath: config.keyPath,
            remotePort: config.remotePort,
            localPort: config.localPort,
            publicUrl: config.publicUrl,
            autoStart: config.autoStart
          }
        });
      }
    });

    // API: POST Save Config
    registerRoute({
      kind: "exact",
      path: "/api/cloud-tunnel/config",
      handler: async (req, res) => {
        if (req.method !== "POST") {
          res.writeHead(405).end();
          return;
        }
        const updated = await readJsonBody(req, res, 65536);
        if (!updated) return;

        const parsePort = (v, fallback) => {
          const n = Number(v);
          return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : fallback;
        };
        const nextConfig = {
          ...config,
          ...updated,
          serverHost: typeof updated.serverHost === "string" ? updated.serverHost.trim() : config.serverHost,
          serverUser: typeof updated.serverUser === "string" ? (updated.serverUser.trim() || "root") : config.serverUser,
          keyPath: typeof updated.keyPath === "string" ? updated.keyPath.trim() : config.keyPath,
          publicUrl: typeof updated.publicUrl === "string" ? updated.publicUrl.trim() : config.publicUrl,
          serverPort: parsePort(updated.serverPort, config.serverPort || 22),
          remotePort: parsePort(updated.remotePort, config.remotePort || 58001),
          localPort: parsePort(updated.localPort, config.localPort || 58000),
          bridgeToken: config.bridgeToken
        };
        // Password login was removed: ignore authType / password / clearPassword
        // from the request; the saved config always uses key auth.
        nextConfig.authType = "key";
        delete nextConfig.password;
        delete nextConfig.hasPassword;
        delete nextConfig.clearPassword;
        delete nextConfig[LEGACY_LAN_KEY];

        if (!isValidSshServerHost(nextConfig.serverHost)) {
          sendJson(res, 400, { error: SSH_HOST_ERROR });
          return;
        }
        if (!SSH_USER_PATTERN.test(String(nextConfig.serverUser || ""))) {
          sendJson(res, 400, { error: SSH_USER_ERROR });
          return;
        }

        if (nextConfig.enabled && !nextConfig.serverHost) {
          sendJson(res, 400, { error: "请填写云服务器 IP / 域名后再开启云端中转" });
          return;
        }

        const changedFields = Object.keys(nextConfig).filter((k) => nextConfig[k] !== config[k]);
        config = nextConfig;
        activeConfig = config;
        saveConfig(config);
        logger.info(`[dsh-cloud-tunnel] Config saved: changed fields: ${changedFields.join(", ") || "(none)"}`);
        const bridgeOk = await ensureBridge(dshPort, dshHost, dshIsHttps);
        reconnectAttempts = 0;
        if (config.enabled) {
          startSsh();
        } else {
          await stopSsh(true);
        }
        sendJson(res, 200, {
          success: bridgeOk,
          status: sshStatus,
          bridgeActive: isBridgeActive(),
          bridgeError,
          error: bridgeOk ? undefined : bridgeError
        });
      }
    });

    // API: POST Rotate Bridge Token
    registerRoute({
      kind: "exact",
      path: "/api/cloud-tunnel/rotate-token",
      handler: (req, res) => {
        if (req.method !== "POST") {
          res.writeHead(405).end();
          return;
        }
        config.bridgeToken = generateBridgeToken();
        destroyBridgeUpgradeConnections();
        saveConfig(config);
        logger.info(`[dsh-cloud-tunnel] Bridge token rotated (new token not logged)`);
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ success: true, bridgeToken: config.bridgeToken }));
      }
    });

    // API: POST Reconnect
    registerRoute({
      kind: "exact",
      path: "/api/cloud-tunnel/reconnect",
      handler: async (req, res) => {
        if (req.method !== "POST") {
          res.writeHead(405).end();
          return;
        }
        if (!config.serverHost || !config.serverHost.trim()) {
          sendJson(res, 400, { error: "请先填写云服务器 IP / 域名并保存配置", needConfig: true });
          return;
        }
        const wasEnabled = config.enabled;
        config.enabled = true;
        saveConfig(config);
        if (!wasEnabled) logger.info(`[dsh-cloud-tunnel] Config saved: changed fields: enabled`);
        reconnectAttempts = 0;
        await ensureBridge(dshPort, dshHost, dshIsHttps);
        startSsh();
        sendJson(res, 200, { success: true, status: sshStatus });
      }
    });

    // API: POST Toggle
    registerRoute({
      kind: "exact",
      path: "/api/cloud-tunnel/toggle",
      handler: async (req, res) => {
        if (req.method !== "POST") {
          res.writeHead(405).end();
          return;
        }
        const updated = await readJsonBody(req, res, 4096);
        if (!updated) return;
        if (typeof updated.enabled !== "boolean") {
          sendJson(res, 400, { error: "enabled must be a boolean" });
          return;
        }
        if (updated.enabled && (!config.serverHost || !config.serverHost.trim())) {
          const prevEnabled = config.enabled;
          config.enabled = false;
          saveConfig(config);
          if (prevEnabled) logger.info(`[dsh-cloud-tunnel] Config saved: changed fields: enabled`);
          sendJson(res, 400, {
            error: "请先填写云服务器 IP / 域名并保存配置",
            needConfig: true,
            enabled: false,
            status: "disconnected"
          });
          return;
        }
        const prevEnabled = config.enabled;
        config.enabled = updated.enabled;
        saveConfig(config);
        if (prevEnabled !== config.enabled) logger.info(`[dsh-cloud-tunnel] Config saved: changed fields: enabled`);
        reconnectAttempts = 0;
        if (config.enabled) {
          await ensureBridge(dshPort, dshHost, dshIsHttps);
          startSsh();
        } else {
          await stopSsh(true);
        }
        sendJson(res, 200, { enabled: config.enabled, status: sshStatus });
      }
    });

    // API: POST DSH Auth Self-Check
    registerRoute({
      kind: "exact",
      path: "/api/cloud-tunnel/self-check",
      handler: async (req, res) => {
        if (req.method !== "POST") {
          res.writeHead(405).end();
          return;
        }
        const result = await runDshAuthSelfCheck();
        sendJson(res, 200, result);
      }
    });

    // API: GET Generator Script
    registerRoute({
      kind: "exact",
      path: "/api/cloud-tunnel/server-script",
      handler: (req, res) => {
        let domain = "yourdomain.example.com";
        let publicPort = 8443;
        try {
          const rawUrl = (config.publicUrl || "").trim();
          if (rawUrl) {
            const parsedUrl = new URL(rawUrl.includes("://") ? rawUrl : `https://${rawUrl}`);
            if (parsedUrl.hostname && /^[a-zA-Z0-9.-]+$/.test(parsedUrl.hostname)) {
              domain = parsedUrl.hostname;
            }
            if (parsedUrl.port) {
              const p = Number(parsedUrl.port);
              if (Number.isInteger(p) && p >= 1 && p <= 65535) publicPort = p;
            } else if (parsedUrl.protocol === "https:") {
              publicPort = 443;
            }
          }
        } catch (_) {}
        const rawRemotePort = Number(config.remotePort);
        const remotePort = Number.isInteger(rawRemotePort) && rawRemotePort >= 1 && rawRemotePort <= 65535 ? rawRemotePort : 58001;

        const script = `#!/bin/bash
# ==============================================================
# DSH 云服务器一键配置脚本 (Nginx + mTLS 双向认证)
# 适用于: Ubuntu / Debian / Alibaba Cloud Linux
# 可选环境变量:
#   SSL_CERT=/path/to/fullchain.pem SSL_KEY=/path/to/privkey.pem
#   P12_PASS=自定义客户端证书导入密码
# ==============================================================
set -e

echo "=== 1. 安装 Nginx 与 OpenSSL (如果尚未安装) ==="
if ! command -v nginx >/dev/null 2>&1; then
    apt update && apt install -y nginx
fi
if ! command -v openssl >/dev/null 2>&1; then
    apt update && apt install -y openssl
fi

echo "=== 2. 创建 mTLS 专用证书目录 ==="
mkdir -p /etc/nginx/dsh_mtls
cd /etc/nginx/dsh_mtls

echo "=== 3. 生成内部私有 CA 根证书 ==="
if [ ! -f "ca.key" ]; then
    openssl genrsa -out ca.key 2048
    openssl req -new -x509 -days 3650 -key ca.key -out ca.crt -subj "/CN=DSH-Internal-CA/O=DSH/C=CN"
fi

echo "=== 4. 签发客户端专属证书 ==="
P12_PASS="\${P12_PASS:-\$(openssl rand -base64 12 | tr -dc 'A-Za-z0-9' | head -c 12)}"
openssl genrsa -out client.key 2048
openssl req -new -key client.key -out client.csr -subj "/CN=Mobile-Client/O=DSH/C=CN"
openssl x509 -req -days 3650 -in client.csr -CA ca.crt -CAkey ca.key -CAcreateserial -out client.crt

# 打包为手机可直接导入的 .p12 格式
openssl pkcs12 -export -clcerts -in client.crt -inkey client.key -out dsh-client.p12 -passout "pass:\${P12_PASS}"

if [ -n "\${SSL_CERT:-}" ] && [ -n "\${SSL_KEY:-}" ]; then
    SERVER_CERT="\$SSL_CERT"
    SERVER_KEY="\$SSL_KEY"
else
    if [ ! -f "/etc/nginx/dsh_mtls/server.crt" ] || [ ! -f "/etc/nginx/dsh_mtls/server.key" ]; then
        echo "=== 未指定域名 SSL 证书，生成临时自签名服务端证书 (手机 App 支持一键信任指纹) ==="
        openssl req -x509 -nodes -days 3650 -newkey rsa:2048 \\
            -keyout /etc/nginx/dsh_mtls/server.key \\
            -out /etc/nginx/dsh_mtls/server.crt \\
            -subj "/CN=${domain}/O=DSH/C=CN"
    fi
    SERVER_CERT="/etc/nginx/dsh_mtls/server.crt"
    SERVER_KEY="/etc/nginx/dsh_mtls/server.key"
fi

echo "=== 5. 配置 Nginx ${publicPort} 端口 ==="
mkdir -p /etc/nginx/conf.d
cat << NGINX_EOF > /etc/nginx/conf.d/dsh_${publicPort}.conf
server {
    listen ${publicPort} ssl;
    http2 on;
    server_name ${domain};

    # 如需更换为域名正式 SSL 证书，请修改以下两行路径
    ssl_certificate     \${SERVER_CERT};
    ssl_certificate_key \${SERVER_KEY};

    ssl_client_certificate /etc/nginx/dsh_mtls/ca.crt;
    ssl_verify_client on;

    gzip on;
    gzip_vary on;
    gzip_min_length 1024;
    gzip_proxied any;
    gzip_types text/plain text/css application/javascript application/json image/svg+xml;

    location / {
        proxy_pass http://127.0.0.1:${remotePort};
        proxy_http_version 1.1;
        proxy_set_header Upgrade \\$http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host \\$http_host;
        proxy_set_header X-Real-IP \\$remote_addr;
        proxy_set_header X-Forwarded-For \\$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \\$scheme;
        proxy_read_timeout 86400s;
        proxy_send_timeout 86400s;
    }
}
NGINX_EOF

if ! grep -q "include /etc/nginx/conf.d/\\*.conf;" /etc/nginx/nginx.conf; then
    awk 'BEGIN{done=0} {print} !done && /^[[:space:]]*http[[:space:]]*\\{/{print "    include /etc/nginx/conf.d/*.conf;"; done=1}' /etc/nginx/nginx.conf > /tmp/nginx.conf.dsh && mv /tmp/nginx.conf.dsh /etc/nginx/nginx.conf
fi

if command -v ufw >/dev/null 2>&1; then
    ufw allow ${publicPort}/tcp comment "DSH mTLS" 2>/dev/null || true
fi

# 让 SSH 服务端更快回收断网残留隧道，避免重连时端口占用
mkdir -p /etc/ssh/sshd_config.d
cat << 'SSH_EOF' > /etc/ssh/sshd_config.d/dsh_tunnel.conf
ClientAliveInterval 15
ClientAliveCountMax 3
SSH_EOF
systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null || true

nginx -t && systemctl reload nginx

echo "=========================================================="
echo "   Nginx 与 mTLS 配置完成！"
echo "   监听端口: ${publicPort} (请确保云安全组和本机防火墙 nftables/ufw 已放行)"
echo "   客户端证书位置: /etc/nginx/dsh_mtls/dsh-client.p12"
echo "   本次随机生成证书密码: \${P12_PASS}"
echo "=========================================================="
`;
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(script);
      }
    });

    ensureBridge(dshPort, dshHost, dshIsHttps).then((bridgeOk) => {
      if (!isDisposing && bridgeOk) {
        // Bridge is up: verify the DSH login cookie format once, without blocking
        // startup. Defer briefly so DSH finishes its own initialization (and any
        // transient startup auth state) before we probe it.
        selfCheckTimer = setTimeout(() => {
          selfCheckTimer = null;
          if (!isDisposing) runDshAuthSelfCheck();
        }, 1000);
      }
      if (!isDisposing && config.enabled && (!config.serverHost || !config.serverHost.trim())) {
        config.enabled = false;
        saveConfig(config);
        logger.info(`[dsh-cloud-tunnel] Config saved: changed fields: enabled`);
        return;
      }
      if (!isDisposing && bridgeOk && config.autoStart && config.enabled) {
        startSsh();
      }
    });
  });

  // Cleanup on DSH shutdown or plugin unload
  ctx.effect(() => async () => {
    isDisposing = true;
    logger.info(`[dsh-cloud-tunnel] Plugin unloading: stopping SSH tunnel and bridge`);
    clearBridgeRetryTimer();
    await Promise.all([stopSsh(false), closeBridgeServer()]);
    cleanupStaleAskpassFiles();
    logger.info(`[dsh-cloud-tunnel] Disposed cleanly.`);
  }, "dsh-cloud-tunnel: lifecycle");
}
