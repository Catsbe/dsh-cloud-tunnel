// Card T8 acceptance (round-2 review follow-ups 1/4/8):
// 1. the DSH login self-check also runs when the bridge comes up through a route (config save to a free port),
//    and startup still runs it exactly once;
// 4. the server script checks OpenSSH (and an already-installed OpenSSL) before installing anything;
// 8. the host-key hint names the known_hosts file the plugin actually uses (follows DSH_HOME).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer as createNetServer } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { startPlugin, getFreePort, sleep, readRepoFile } from "./harness.mjs";

const REPO_ROOT = join(import.meta.dirname, "..");
const PUBKEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHhR7v2lE1xQ0mFq3m9sZbqkq3W3pZ0yC6v0yJ8m3XkB dsh@pc";

let h, blocker;
before(async () => {
  const busy = await getFreePort();
  blocker = createNetServer();
  await new Promise((r) => blocker.listen(busy, "127.0.0.1", r));
  h = await startPlugin({ config: { localPort: busy } }); // tunnel disabled; only the bridge matters here
});
after(async () => {
  try { blocker.close(); } catch {}
  await h.dispose();
});

function selfCheckLogLines() {
  const log = join(h.dshHome, "logs", "dsh-cloud-tunnel.log");
  if (!existsSync(log)) return 0;
  return readFileSync(log, "utf8").split(/\r?\n/).filter((l) => l.includes("DSH 登录自检")).length;
}

test("self-check runs when the bridge comes up via a config save to a free port", async () => {
  await sleep(300);
  let st = await h.adminGet("/api/cloud-tunnel/status");
  assert.equal(st.body.bridgeActive, false, "bridge must start blocked");
  assert.equal(st.body.dshAuth ?? null, null, "no self-check while the bridge never came up");
  const before = selfCheckLogLines();
  const free = await getFreePort();
  const r = await h.adminPost("/api/cloud-tunnel/config", { localPort: free });
  assert.equal(r.status, 200);
  st = await h.adminGet("/api/cloud-tunnel/status");
  assert.equal(st.body.bridgeActive, true, "bridge should be up on the new port");
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline && !(st.body.dshAuth && st.body.dshAuth.state)) {
    await sleep(100);
    st = await h.adminGet("/api/cloud-tunnel/status");
  }
  assert.ok(st.body.dshAuth && st.body.dshAuth.state, "self-check never ran when the bridge came up via a route");
  assert.equal(selfCheckLogLines() - before, 1, "exactly one self-check for the recovery");
  // saving again while the bridge is already up must not re-run it
  const r2 = await h.adminPost("/api/cloud-tunnel/config", { localPort: free });
  assert.equal(r2.status, 200);
  await sleep(500);
  assert.equal(selfCheckLogLines() - before, 1, "no extra self-check when the bridge was already up");
});

test("startup keeps its single deferred self-check (no second one from ensureBridge)", async () => {
  const src = readRepoFile("index.js");
  assert.match(src, /ensureBridge\(dshPort, dshHost, dshIsHttps, \{ selfCheckOnRecover: false \}\)/,
    "startup keeps its own deferred self-check and must not trigger a second one");
});

test("host-key hint follows the known_hosts path the plugin actually uses", async () => {
  const { classifySshFailure } = await import(pathToFileURL(join(REPO_ROOT, "lib", "ssh-failure.js")).href);
  const custom = join("D:", "custom-dsh", "cloud-tunnel-known_hosts");
  const hk = classifySshFailure("Host key verification failed.", 255, 58001, custom);
  assert.equal(hk.retryable, false);
  assert.ok(hk.message.includes(custom), "message must name the real known_hosts path");
  const dflt = classifySshFailure("Host key verification failed.", 255, 58001);
  assert.match(dflt.message, /~\/\.dsh\/cloud-tunnel-known_hosts/, "default keeps the ~/.dsh path");
  const src = readRepoFile("index.js");
  assert.match(src, /classifySshFailure\(stderrBuf, code, remotePort, KNOWN_HOSTS_FILE\)/);
  assert.match(src, /UserKnownHostsFile="\$\{KNOWN_HOSTS_FILE\}"/, "ssh and the hint must use the same file");
});

// ---------- server script: version checks before any install ----------

async function build(opts = {}) {
  const mod = await import(pathToFileURL(join(REPO_ROOT, "lib", "server-script.js")).href);
  return mod.buildServerScript({ domain: "dsh.example.com", publicPort: 8443, remotePort: 58001, tunnelPubKey: PUBKEY, ...opts });
}

// Plain MSYS/Linux bash, not Git's bin\bash.exe launcher (it prepends real tools to PATH).
function findBash() {
  const cands = process.platform === "win32"
    ? ["C:\\Program Files\\Git\\usr\\bin\\bash.exe"]
    : ["/bin/bash", "/usr/bin/bash"];
  for (const c of cands) {
    if (!existsSync(c)) continue;
    const r = spawnSync(c, ["--version"], { encoding: "utf8" });
    if (r.status === 0) return c;
  }
  return null;
}

// Runs the generated script with PATH = only a dir of fake commands, so nothing real can be installed
// or written: any command we did not fake fails with 127 and `set -e` stops the script.
function runWithFakes(bash, script, fakes) {
  const dir = mkdtempSync(join(tmpdir(), "dsh-ct-card8-"));
  const fakeDir = join(dir, "bin");
  try {
    mkdirSync(fakeDir);
    for (const [name, body] of Object.entries(fakes)) {
      writeFileSync(join(fakeDir, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
    }
    const scriptPath = join(dir, "s.sh");
    writeFileSync(scriptPath, script.replace(/\r\n/g, "\n"), "utf8");
    const r = spawnSync(bash, [scriptPath.replace(/\\/g, "/")], {
      encoding: "utf8",
      env: { PATH: fakeDir, FAKE_DIR: fakeDir.replace(/\\/g, "/"), HOME: dir },
      timeout: 15000,
    });
    return { status: r.status, stderr: r.stderr || "", stdout: r.stdout || "", installed: existsSync(join(fakeDir, "INSTALL_CALLED")) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const FAKE_INSTALL = `echo called > "$FAKE_DIR/INSTALL_CALLED"`;

test("old OpenSSH stops the script before any package is installed", async (t) => {
  const bash = findBash();
  if (!bash) { t.skip("bash not available"); return; }
  const r = runWithFakes(bash, await build(), {
    ssh: `echo "OpenSSH_7.4p1, OpenSSL 1.0.2k-fips  26 Jan 2017" >&2`,
    "apt-get": FAKE_INSTALL, dnf: FAKE_INSTALL, yum: FAKE_INSTALL,
  });
  assert.equal(r.status, 1, `expected exit 1, got ${r.status}\n${r.stderr}`);
  assert.match(r.stderr, /OpenSSH 版本过低/);
  assert.equal(r.installed, false, "must not install anything on an unsupported system");
});

test("already-installed old OpenSSL stops the script before any package is installed", async (t) => {
  const bash = findBash();
  if (!bash) { t.skip("bash not available"); return; }
  const r = runWithFakes(bash, await build(), {
    ssh: `echo "OpenSSH_8.0p1, OpenSSL 1.1.1k" >&2`,
    openssl: `echo "OpenSSL 1.0.2k-fips  26 Jan 2017"`,
    "apt-get": FAKE_INSTALL, dnf: FAKE_INSTALL, yum: FAKE_INSTALL,
  });
  assert.equal(r.status, 1, `expected exit 1, got ${r.status}\n${r.stderr}`);
  assert.match(r.stderr, /OpenSSL 版本过低/);
  assert.equal(r.installed, false);
});

test("missing OpenSSL is checked right after it is installed", async (t) => {
  // Needs a freshly written file to be executable without chmod: true on MSYS (shebang), not on Linux.
  if (process.platform !== "win32") { t.skip("covered by the ordering check below on non-Windows"); return; }
  const bash = findBash();
  if (!bash) { t.skip("bash not available"); return; }
  const installOld = `${FAKE_INSTALL}\nprintf '#!/bin/bash\\necho "OpenSSL 1.0.2k-fips  26 Jan 2017"\\n' > "$FAKE_DIR/openssl"`;
  const r = runWithFakes(bash, await build(), {
    ssh: `echo "OpenSSH_8.0p1, OpenSSL 1.1.1k" >&2`,
    "apt-get": installOld, dnf: installOld, yum: installOld,
  });
  assert.equal(r.installed, true, "openssl was missing, so it must be installed first");
  assert.equal(r.status, 1, `expected exit 1, got ${r.status}\n${r.stderr}`);
  assert.match(r.stderr, /OpenSSL 版本过低/);
});

test("version checks come before the install step in the generated script", async () => {
  const s = await build();
  const sshCheck = s.indexOf("ssh -V");
  const firstInstall = Math.min(...["apt-get update", "dnf install -y nginx", "yum install -y nginx"].map((k) => s.indexOf(k)).filter((i) => i >= 0));
  assert.ok(sshCheck > 0 && sshCheck < firstInstall, "OpenSSH check must run before installing packages");
  const preOpenssl = s.indexOf("check_openssl_version\n    OPENSSL_CHECKED=1");
  assert.ok(preOpenssl > 0 && preOpenssl < firstInstall, "an installed OpenSSL must be checked before installing packages");
  const post = s.indexOf('if [ "$OPENSSL_CHECKED" -eq 0 ]; then');
  assert.ok(post > firstInstall && post < s.indexOf("openssl genrsa"), "a freshly installed OpenSSL is checked before any key is generated");
});
