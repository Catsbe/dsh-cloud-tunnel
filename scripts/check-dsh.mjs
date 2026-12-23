// 在本机安装的 DSH 桌面版里实跑一遍插件，确认 DSH 升级后插件还能用。用法：npm run check:dsh
//
// 单元测试（npm test）用的是假 DSH，发现不了 DSH 自己改了接口；这个脚本拉起真正的 DSH 宿主进程来查。
// 全程使用临时的 DSH_HOME、临时配置和空闲端口：不碰正在用的 DSH，不连云服务器，跑完自动清理。
// DSH 没装在默认位置时，用环境变量 DSH_APP_DIR 指定安装目录。
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN = "dsh-cloud-tunnel";
const PROBE = "ct-check-probe";
const APP = process.env.DSH_APP_DIR || join(process.env.LOCALAPPDATA || "", "Programs", "DeepSeek Harness");
const EXE = join(APP, "DeepSeek Harness.exe");
const RESOURCES = join(APP, "resources");
if (process.platform !== "win32" || !existsSync(EXE)) {
  console.error(`没找到 DSH 桌面版：${EXE}\n目前只支持 Windows 桌面版；装在别处时用环境变量 DSH_APP_DIR 指定安装目录。`);
  process.exit(2);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const freePort = () => new Promise((resolve, reject) => {
  const srv = createServer().once("error", reject);
  srv.listen(0, "127.0.0.1", () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
});

const home = mkdtempSync(join(tmpdir(), "dsh-ct-check-"));
const profile = join(home, "profiles", "desktop");
const bridgePort = await freePort();
const token = randomBytes(32).toString("base64url");

// 只复制 package.json 里 files 列出的内容，和从 GitHub 安装后的样子一致。
function prepareHome() {
  const manifest = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8"));
  const target = join(profile, "node_modules", PLUGIN);
  mkdirSync(target, { recursive: true });
  for (const item of ["package.json", ...manifest.files]) cpSync(join(REPO, item), join(target, item), { recursive: true });
  // 检查专用的小插件：原样返回收到的 Cookie。用它看到网桥附上的内部凭据，再直接拿这个凭据去试 DSH 认不认。
  const probe = join(profile, "node_modules", PROBE);
  mkdirSync(probe, { recursive: true });
  writeFileSync(join(probe, "package.json"), JSON.stringify({
    name: PROBE, version: "1.0.0", type: "module", main: "index.js", dsh: { bundle: { patch: "./cordis.patch.yml" } }
  }));
  writeFileSync(join(probe, "cordis.patch.yml"), `- insert:\n    - id: ${PROBE}\n      name: "${PROBE}"\n`);
  writeFileSync(join(probe, "index.js"), `export const name = "${PROBE}";
export const inject = ["webServer"];
export function apply(ctx) {
  ctx.effect(() => ctx.webServer.register({
    kind: "exact", path: "/${PROBE}", handler: (req, res) => { res.end(req.headers.cookie ?? ""); }
  }));
}
`);
  const bundles = ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "@deepseek-ai/dsh-desktop-host", PLUGIN, PROBE];
  writeFileSync(join(profile, "package.json"), JSON.stringify({
    name: "dsh-profile-desktop", private: true,
    dependencies: { [PLUGIN]: "github:Catsbe/dsh-cloud-tunnel", [PROBE]: "1.0.0" }, dsh: { profile: { bundles } }
  }));
  writeFileSync(join(profile, "cordis.yml"), "[]\n");
  writeFileSync(join(profile, "cordis.patch.yml"), "[]\n");
  writeFileSync(join(home, "cloud-tunnel-config.json"), JSON.stringify({ enabled: false, localPort: bridgePort, bridgeToken: token }));
}

// 参数和 IPC 握手与 DSH 桌面版主进程拉起宿主时相同。
function startHost() {
  const secret = randomBytes(32).toString("base64url");
  const runtime = join(RESOURCES, "app.asar", "dsh");
  const primary = join(RESOURCES, "runtime", "primary-runtime");
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^DSH_/i.test(key)));
  const child = spawn(EXE, [
    "--expose-internals", join(runtime, "node_modules", "@deepseek-ai", "dsh-desktop-host", "lib", "index.js"),
    runtime, profile, primary, join(primary, "dependencies", "pnpm", "bin", "pnpm.mjs"), join(RESOURCES, "runtime", "bin")
  ], {
    cwd: profile, windowsHide: true, stdio: ["ignore", "pipe", "pipe", "ipc"],
    env: { ...env, ELECTRON_RUN_AS_NODE: "1", DSH_HOME: home, DSH_TELEMETRY_DISABLED: "1" }
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { output = (output + chunk).slice(-8000); });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`DSH 宿主 60 秒内没有就绪\n${output}`)), 60000);
    child.on("message", (message) => {
      if (message?.type === "starting") child.send({ type: "desktop-auth", secret });
      if (message?.type === "ready") { clearTimeout(timer); resolve(Number(new URL(message.url).port)); }
      if (message?.type === "fatal") { clearTimeout(timer); reject(new Error(`DSH 宿主启动失败：${message.message}`)); }
    });
    exited.then((code) => { clearTimeout(timer); reject(new Error(`DSH 宿主提前退出（${code}）\n${output}`)); });
  });
  const stop = async () => {
    if (child.connected) child.send({ type: "shutdown" });
    const timer = setTimeout(() => child.kill(), 15000);
    await exited;
    clearTimeout(timer);
  };
  return { ready, stop, desktop: { cookie: `dsh-desktop-session=${secret}` } };
}

function http(port, path, headers = {}, { method = "GET", body } = {}) {
  return new Promise((resolve) => {
    const req = request({ host: "127.0.0.1", port, path, method, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let text = "";
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => { let json = null; try { json = JSON.parse(text); } catch {} resolve({ status: res.statusCode, headers: res.headers, text, json }); });
    });
    req.setTimeout(15000, () => req.destroy(new Error("超时")));
    req.on("error", (error) => resolve({ status: 0, headers: {}, text: error.code || error.message, json: null }));
    req.end(body);
  });
}
// 实时连接握手得到的状态码：101 是放行，401 是明确拒绝，0 是没连上或超时（不能当成被拒）。
function upgradeStatus(headers) {
  return new Promise((resolve) => {
    const req = request({ host: "127.0.0.1", port: bridgePort, path: "/api/remote.mux", headers: {
      Host: `127.0.0.1:${bridgePort}`, Connection: "Upgrade", Upgrade: "websocket",
      "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": randomBytes(16).toString("base64"), ...headers
    } });
    req.setTimeout(5000, () => req.destroy(new Error("超时")));
    req.on("upgrade", (res, socket) => { socket.destroy(); resolve(res.statusCode); });
    req.on("response", (res) => { res.resume(); resolve(res.statusCode); });
    req.on("error", () => resolve(0));
    req.end();
  });
}
async function rpc(port, method, args, headers) {
  const body = JSON.stringify({ type: "client-request", rpcId: randomUUID(), method, payload: { args } });
  const res = await http(port, `/api/${method}`, { ...headers, "Content-Type": "application/json" }, { method: "POST", body });
  return res.json?.result ?? { ok: false, error: `HTTP ${res.status}` };
}
// 打开 DSH 界面用的实时连接，等到 DSH 回 ready 才算通。
function openEvents(headers) {
  return new Promise((resolve) => {
    const socket = new WebSocket(`ws://127.0.0.1:${bridgePort}/api/remote.mux`, { headers });
    const state = { socket, clientId: null, closed: false };
    setTimeout(resolve, 5000, state).unref();
    socket.onopen = () => socket.send(JSON.stringify({ type: "open", streamId: randomUUID(), endpoint: "$events", payload: { args: {} } }));
    socket.onmessage = ({ data }) => {
      const { value } = JSON.parse(data);
      if (value?.type === "ready") { state.clientId = value.clientId; resolve(state); }
    };
    socket.onclose = () => { state.closed = true; resolve(state); };
    socket.onerror = () => {};
  });
}
async function until(probe, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  let last = await probe();
  while (!last && Date.now() < deadline) { await sleep(200); last = await probe(); }
  return last;
}

// 在临时 DSH_HOME 的所有文件里找这些字符串（插件代码目录除外），返回命中的文件。
function filesContaining(dir, needles) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : filesContaining(path, needles);
    if (!entry.isFile()) return [];
    const content = readFileSync(path);
    return needles.some((needle) => content.includes(needle)) ? [path] : [];
  });
}

let failed = 0;
function check(name, ok, detail = "") {
  if (!ok) failed += 1;
  console.log(`${ok ? "通过" : "失败"}  ${name}${!ok && detail !== "" ? `（${detail}）` : ""}`);
}

let host = null;
try {
  prepareHome();
  const version = JSON.parse(readFileSync(join(RESOURCES, "runtime", "primary-runtime", "runtime.json"), "utf8")).desktopVersion;
  console.log(`DSH ${version}，插件 ${JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")).version}`);
  host = startHost();
  const port = await host.ready;
  const phone = { "X-DSH-Bridge-Token": token };
  const status = (headers) => http(port, "/api/cloud-tunnel/status", headers);
  const selfCheck = () => until(async () => (await status(host.desktop)).json?.dshAuth);

  const bundles = await rpc(port, "pluginManager/listBundles", {}, host.desktop);
  const row = bundles.ok && bundles.value.find((bundle) => bundle.name === PLUGIN);
  check("DSH 接受并启用了插件", row && row.enabled && !row.error && row.rows.length > 0, JSON.stringify((row && row.error) || bundles.error));
  const panel = await status(host.desktop);
  check("电脑端面板能读到状态", panel.status === 200 && panel.json?.config?.localPort === bridgePort, `HTTP ${panel.status} ${panel.text.slice(0, 120)}`);
  const publicUrl = "https://check.example:8443";
  const saved = await http(port, "/api/cloud-tunnel/config", { ...host.desktop, "Content-Type": "application/json" },
    { method: "POST", body: JSON.stringify({ publicUrl }) });
  check("电脑端面板能保存设置", saved.json?.success === true && (await status(host.desktop)).json?.config?.publicUrl === publicUrl, `HTTP ${saved.status} ${saved.text.slice(0, 120)}`);
  check("没登录的请求读不到面板状态", (await status()).status === 401);
  const auth = await selfCheck();
  check("插件自检：DSH 认可登录凭据", auth?.state === "ok", auth?.message);

  const page = await http(bridgePort, "/", { ...phone, Accept: "text/html" });
  check("手机能打开 DSH 界面", page.status === 200 && /<!doctype html>/i.test(page.text), `HTTP ${page.status}`);
  const sessions = await rpc(bridgePort, "session/list", { _request: {} }, phone);
  check("手机能调用 DSH 接口", sessions.ok, JSON.stringify(sessions.error));
  check("手机能读到面板状态", (await http(bridgePort, "/api/cloud-tunnel/status", phone)).status === 200);
  const session = String(page.headers["set-cookie"] ?? "").match(/dsh-bridge-session=[^;,]+/)?.[0];
  check("手机验过令牌后，只凭会话 Cookie 也能用", session && (await http(bridgePort, "/api/cloud-tunnel/status", { Cookie: session })).status === 200);
  check("没有令牌的手机请求被拒", (await http(bridgePort, "/api/session/list")).status === 401);
  const [first, second] = await Promise.all([openEvents(phone), openEvents(phone)]);
  await sleep(500);
  check("两台设备的实时连接可以同时在线", first.clientId && second.clientId && !first.closed && !second.closed);
  const [bare, withToken] = [await upgradeStatus({}), await upgradeStatus(phone)];
  check("没有令牌的实时连接被拒", bare === 401 && withToken === 101, `不带令牌 ${bare}，带令牌 ${withToken}`);

  // 从探针拿到网桥附上的内部凭据，绕过网桥直接问 DSH 认不认。
  const readCredential = async () => (await http(bridgePort, `/${PROBE}`, phone)).text.match(/dsh-cloud-tunnel-session=[\w-]+/)?.[0];
  const direct = async (Cookie, headers = {}) => (await http(port, `/${PROBE}`, { Cookie, ...headers })).status;
  const credential = await readCredential();
  check("DSH 认得网桥附上的内部凭据", credential && (await direct(credential)) === 200);
  const foreign = [{ Host: "evil.example" }, { Origin: "http://evil.example" }, { "Sec-Fetch-Site": "cross-site" }];
  const refused = await Promise.all(foreign.map((headers) => direct(credential ?? "", headers)));
  check("来源不对的请求带着内部凭据也被拒", credential && refused.every((code) => code === 403), refused.join("、"));

  const off = await rpc(port, "pluginManager/setBundleEnabled", { name: PLUGIN, enabled: false }, host.desktop);
  const closed = await until(async () => first.closed && second.closed && (await http(bridgePort, "/_dsh_ping", phone)).text === "ECONNREFUSED");
  check("在 DSH 里停用插件后网桥关闭", off.ok && closed, JSON.stringify(off.error));
  const afterOff = await direct(credential ?? "");
  check("停用后内部凭据立即失效", credential && afterOff === 401, `HTTP ${afterOff}`);
  const on = await rpc(port, "pluginManager/setBundleEnabled", { name: PLUGIN, enabled: true }, host.desktop);
  const again = await selfCheck();
  const events = await openEvents(phone);
  check("重新启用后不用重启 DSH 就恢复", on.ok && again?.state === "ok" && events.clientId !== null, again?.message);
  events.socket.close();
  const renewed = await readCredential();
  const codes = [await direct(renewed ?? ""), await direct(credential ?? "")];
  check("重新启用后换了新凭据，旧凭据仍然无效", renewed && renewed !== credential && codes[0] === 200 && codes[1] === 401, `新 ${codes[0]}，旧 ${codes[1]}`);

  const credentials = join(home, ".credentials.yaml");
  const logins = existsSync(credentials) ? readFileSync(credentials, "utf8").split("deviceId:").length - 1 : 0;
  check("手机访问不会往 DSH 凭据文件里堆登录记录", logins === 0, `${logins} 条`);

  await host.stop();
  host = null;
  const secrets = [credential, renewed].filter(Boolean).map((cookie) => cookie.split("=")[1]);
  const leaks = filesContaining(home, secrets);
  check("临时配置和日志文件里没有内部凭据的明文", secrets.length === 2 && leaks.length === 0, leaks.join("、"));
} catch (error) {
  failed += 1;
  console.log(`失败  ${error.message}`);
} finally {
  if (host) await host.stop();
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
console.log(failed ? `\n${failed} 项没过，插件在这个 DSH 版本上不能正常用。` : "\n全部通过。");
process.exit(failed ? 1 : 0);
