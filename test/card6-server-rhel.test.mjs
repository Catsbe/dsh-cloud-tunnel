// Card T6 acceptance: server script works on RHEL-family distros and old systems fail early with a clear error.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PUBKEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHhR7v2lE1xQ0mFq3m9sZbqkq3W3pZ0yC6v0yJ8m3XkB dsh@pc";

async function build(opts = {}) {
  const mod = await import(pathToFileURL(join(REPO_ROOT, "lib", "server-script.js")).href);
  return mod.buildServerScript({ domain: "dsh.example.com", publicPort: 8443, remotePort: 58001, tunnelPubKey: PUBKEY, ...opts });
}

function findBash() {
  for (const c of ["bash", "C:\\Program Files\\Git\\bin\\bash.exe", "C:\\Program Files\\Git\\usr\\bin\\bash.exe"]) {
    const r = spawnSync(c, ["--version"], { encoding: "utf8" });
    if (r.status === 0) return c;
  }
  return null;
}

test("script stays valid bash (domain and IP variants)", async (t) => {
  const bash = findBash();
  if (!bash) { t.skip("bash not available"); return; }
  const dir = mkdtempSync(join(tmpdir(), "dsh-ct-script6-"));
  try {
    for (const opts of [{}, { domain: "203.0.113.7" }, { tunnelPubKey: "" }, { publicPort: 443 }]) {
      const file = join(dir, "s.sh");
      writeFileSync(file, await build(opts), "utf8");
      const r = spawnSync(bash, ["-n", file], { encoding: "utf8" });
      assert.equal(r.status, 0, `bash -n failed for ${JSON.stringify(opts)}: ${r.stderr}`);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("nginx is enabled at boot, not only started once", async () => {
  const s = await build();
  assert.match(s, /systemctl\s+enable\s+(--now\s+)?nginx/, "nginx must be enabled so it survives a server reboot (dnf/yum do not enable it)");
});

test("SELinux: allows nginx to proxy to the tunnel port and to listen on the public port", async () => {
  const s = await build();
  assert.match(s, /getenforce/, "script must detect SELinux mode");
  assert.match(s, /setsebool\s+-P\s+httpd_can_network_connect\s+1/, "nginx needs httpd_can_network_connect to proxy_pass to 127.0.0.1");
  assert.match(s, /semanage\s+port\s+-a\s+-t\s+http_port_t\s+-p\s+tcp\s+8443/, "non-standard public port must be labelled http_port_t");
  assert.match(s, /policycoreutils-python-utils/, "semanage may be missing; install policycoreutils-python-utils when needed");
});

test("SELinux port labelling is skipped for the standard HTTPS port", async () => {
  const s = await build({ publicPort: 443 });
  assert.ok(!/semanage\s+port\s+-a\s+-t\s+http_port_t\s+-p\s+tcp\s+443\b/.test(s), "443 is already http_port_t; do not try to add it");
});

test("firewalld is handled alongside ufw", async () => {
  const s = await build();
  assert.match(s, /firewall-cmd\s+--permanent\s+--add-port=8443\/tcp/);
  assert.match(s, /firewall-cmd\s+--reload/);
  assert.match(s, /ufw\s+allow\s+8443\/tcp/, "ufw handling must stay");
});

test("old OpenSSH / OpenSSL fail early with a clear message", async () => {
  const s = await build();
  assert.match(s, /sshd\s+-V|ssh\s+-V/, "script must read the OpenSSH version");
  assert.match(s, /openssl\s+version/, "script must read the OpenSSL version");
  assert.match(s, /7\.8/, "permitlisten needs OpenSSH >= 7.8");
  assert.match(s, /1\.1\.1/, "-addext needs OpenSSL >= 1.1.1");
  const pre = s.indexOf("openssl version");
  const firstKey = s.indexOf("openssl genrsa");
  assert.ok(pre > 0 && pre < firstKey, "version checks must run before any key or certificate is generated");
});

test("self-signed certificate uses an IP subjectAltName when publicUrl is an IP", async () => {
  const s = await build({ domain: "203.0.113.7" });
  assert.match(s, /subjectAltName=IP:203\.0\.113\.7/);
  assert.ok(!/subjectAltName=DNS:203\.0\.113\.7/.test(s));
  assert.match(await build(), /subjectAltName=DNS:dsh\.example\.com/, "hostnames keep a DNS subjectAltName");
});

test("nginx config is validated right after it is written, before the user and sshd steps", async () => {
  const s = await build();
  const write = s.indexOf("NGINX_EOF");
  const check = s.search(/if\s+!\s+nginx\s+-t/);
  const user = s.indexOf("useradd");
  const sshd = s.search(/sshd\s+-t/);
  assert.ok(write > 0 && check > write, "nginx -t must come after the config is written");
  assert.ok(check < user && check < sshd, "nginx -t must run before creating the tunnel user and touching sshd, so a later failure never leaves an unvalidated config behind");
});

test("tunnel account is unlocked for key login even with UsePAM no", async () => {
  const s = await build();
  assert.match(s, /usermod\s+-p\s+['"]\*['"]\s+dshtunnel/, "useradd --system leaves '!' (locked); sshd with UsePAM no refuses locked accounts");
});
