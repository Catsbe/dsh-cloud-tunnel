// Card T5 acceptance: server bootstrap script works on distro Nginx, fails loudly, least privilege.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { startPlugin, readRepoFile, repoFileExists } from "./harness.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PUBKEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHhR7v2lE1xQ0mFq3m9sZbqkq3W3pZ0yC6v0yJ8m3XkB dsh@pc";

async function loadBuilder() {
  assert.ok(repoFileExists("lib/server-script.js"), "lib/server-script.js must exist");
  const mod = await import(pathToFileURL(join(REPO_ROOT, "lib", "server-script.js")).href);
  assert.equal(typeof mod.buildServerScript, "function", "lib/server-script.js must export buildServerScript");
  return mod.buildServerScript;
}

function findBash() {
  const candidates = ["bash", "C:\\Program Files\\Git\\bin\\bash.exe", "C:\\Program Files\\Git\\usr\\bin\\bash.exe"];
  for (const c of candidates) {
    const r = spawnSync(c, ["--version"], { encoding: "utf8" });
    if (r.status === 0) return c;
  }
  return null;
}

test("generated script is valid bash", async (t) => {
  const build = await loadBuilder();
  const bash = findBash();
  if (!bash) { t.skip("bash not available"); return; }
  const dir = mkdtempSync(join(tmpdir(), "dsh-ct-script-"));
  try {
    for (const tunnelPubKey of [PUBKEY, ""]) {
      const file = join(dir, "s.sh");
      writeFileSync(file, build({ domain: "dsh.example.com", publicPort: 8443, remotePort: 58001, tunnelPubKey }), "utf8");
      const r = spawnSync(bash, ["-n", file], { encoding: "utf8" });
      assert.equal(r.status, 0, `bash -n failed: ${r.stderr}`);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Nginx config works on distro Nginx (no `http2 on;`)", async () => {
  const s = (await loadBuilder())({ domain: "dsh.example.com", publicPort: 8443, remotePort: 58001, tunnelPubKey: PUBKEY });
  assert.ok(!/^\s*http2\s+on\s*;/m.test(s), "`http2 on;` needs Nginx >= 1.25.1; distro Nginx (Ubuntu 22/24, Debian 12) rejects it");
  assert.match(s, /listen\s+8443\s+ssl/);
  assert.match(s, /ssl_verify_client\s+on;/);
  assert.match(s, /proxy_pass\s+http:\/\/127\.0\.0\.1:58001;/);
});

test("a failing `nginx -t` removes the new site config and exits non-zero", async () => {
  const s = (await loadBuilder())({ domain: "dsh.example.com", publicPort: 8443, remotePort: 58001, tunnelPubKey: PUBKEY });
  assert.ok(!/nginx -t\s*&&\s*systemctl reload nginx/.test(s), "`nginx -t && reload` does not stop the script under set -e");
  const m = s.match(/if\s+!\s+nginx\s+-t[\s\S]{0,400}?\bfi\b/);
  assert.ok(m, "script must branch on `if ! nginx -t`");
  // 卡 T12：配置文件名固定为 dsh_cloud_tunnel.conf；失败时删掉新配置并放回原有配置（实跑见 card9）
  assert.match(m[0], /restore_old_nginx_confs/, "on failure the generated conf must be removed and the previous one restored");
  assert.match(s, /restore_old_nginx_confs\(\)\s*\{\s*\n\s*rm\s+-f\s+"\$DSH_NGINX_CONF"/, "restore must remove the generated conf");
  assert.match(s, /DSH_NGINX_CONF=\/etc\/nginx\/conf\.d\/dsh_cloud_tunnel\.conf/);
  assert.match(m[0], /exit\s+1/, "on failure the script must exit 1");
});

test("supports apt and dnf/yum based distros", async () => {
  const s = (await loadBuilder())({ domain: "dsh.example.com", publicPort: 8443, remotePort: 58001, tunnelPubKey: PUBKEY });
  assert.match(s, /apt-get/);
  assert.match(s, /\bdnf\b|\byum\b/);
});

test("secrets and keys are protected", async () => {
  const s = (await loadBuilder())({ domain: "dsh.example.com", publicPort: 8443, remotePort: 58001, tunnelPubKey: PUBKEY });
  assert.match(s, /^umask 077$/m, "script must set umask 077 before creating keys");
  assert.ok(!/-passout\s+["']?pass:/.test(s), "p12 password must not be passed on the command line (visible in ps)");
  assert.match(s, /-passout\s+env:P12_PASS/);
  assert.match(s, /subjectAltName=DNS:dsh\.example\.com/, "self-signed server cert must carry a subjectAltName");
});

test("creates a dedicated tunnel user limited to one remote forward", async () => {
  const s = (await loadBuilder())({ domain: "dsh.example.com", publicPort: 8443, remotePort: 58001, tunnelPubKey: PUBKEY });
  assert.match(s, /useradd[^\n]*dshtunnel/, "script must create the dshtunnel user");
  assert.match(s, /nologin/, "tunnel user must not get a login shell");
  assert.ok(s.includes(`restrict,port-forwarding,permitlisten="127.0.0.1:58001",permitopen="127.0.0.1:1" ${PUBKEY}`),
    "authorized_keys line must restrict the key to a single 127.0.0.1 remote forward and block local forwards");
  assert.match(s, /sshd\s+-t/, "sshd config must be validated before reload");
});

test("without a local public key the script requires TUNNEL_PUBKEY", async () => {
  const s = (await loadBuilder())({ domain: "dsh.example.com", publicPort: 8443, remotePort: 58001, tunnelPubKey: "" });
  assert.match(s, /TUNNEL_PUBKEY/);
});

test("malformed public keys are never embedded into the script", async () => {
  const build = await loadBuilder();
  for (const bad of ["ssh-ed25519 AAAA'; rm -rf / #", "ssh-ed25519 AAAA$(reboot)", "not-a-key AAAA", "ssh-ed25519 AAAA\nrm -rf /"]) {
    let s;
    try { s = build({ domain: "dsh.example.com", publicPort: 8443, remotePort: 58001, tunnelPubKey: bad }); } catch { continue; }
    assert.ok(!s.includes("rm -rf /") && !s.includes("$(reboot)"), `malformed key leaked into script: ${JSON.stringify(bad)}`);
  }
});

test("index.js no longer carries the inline script", () => {
  const index = readRepoFile("index.js");
  assert.ok(/from\s+["']\.\/lib\/server-script\.js["']/.test(index), "index.js must import ./lib/server-script.js");
  assert.ok(!/ssl_verify_client/.test(index), "the Nginx template must live in lib/server-script.js only");
});

// ---------- route integration ----------

let h;
before(async () => { h = await startPlugin({ config: { publicUrl: "https://dsh.example.com:8443", remotePort: 58001 } }); });
after(async () => { await h.dispose(); });

test("server-script route returns the generated script", async () => {
  const r = await h.adminGet("/api/cloud-tunnel/server-script");
  assert.equal(r.status, 200);
  const text = typeof r.body === "string" ? r.body : JSON.stringify(r.body);
  assert.match(text, /^#!\/bin\/bash/);
  assert.match(text, /listen\s+8443\s+ssl/);
  assert.match(text, /TUNNEL_PUBKEY/, "no keyPath configured → script must ask for TUNNEL_PUBKEY");
});
