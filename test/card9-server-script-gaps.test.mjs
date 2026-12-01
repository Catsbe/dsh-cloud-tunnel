// Card T12 acceptance: the server script's four gaps found during the real-server run (T11).
// 1. nginx site config has a fixed file name; old dsh_<port>.conf left by earlier runs is removed
//    (only files this script generated), and put back if the new config fails;
// 2. a hand-written nftables input chain with a catch-all reject/drop is detected and only reported
//    (the script never changes the firewall);
// 3. after reload, the script checks that nginx really listens on the public port and that error.log
//    got no new [emerg]; otherwise it rolls back its nginx config and exits 1.
//
// The generated script is executed for real by bash. System paths (/etc, /var/log, /tmp, ~dshtunnel) are
// rewritten into a temp dir, and system commands (nginx, systemctl, ss, nft, openssl, ...) are fakes that
// model what was observed on the real server: `systemctl reload nginx` returns 0 even when a port cannot be
// bound (nginx keeps the old config and logs `[emerg] bind() ... failed`), while `restart` with such a
// config leaves nginx down.
//
// Set DSH_SCRIPT_MODULE=<path to another server-script.js> to run the same scenarios against an older
// version (used to prove these tests fail on the code before the fix).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, delimiter } from "node:path";
import { pathToFileURL } from "node:url";

const REPO_ROOT = join(import.meta.dirname, "..");
const MODULE_PATH = process.env.DSH_SCRIPT_MODULE || join(REPO_ROOT, "lib", "server-script.js");

async function build(opts = {}) {
  const mod = await import(pathToFileURL(MODULE_PATH).href);
  return mod.buildServerScript({ domain: "dsh.example.com", publicPort: 9441, remotePort: 58001, tunnelPubKey: "", ...opts });
}

// Plain MSYS/Linux bash, not Git's bin\bash.exe launcher (it prepends real tools to PATH).
function findBash() {
  const cands = process.platform === "win32" ? ["C:\\Program Files\\Git\\usr\\bin\\bash.exe"] : ["/bin/bash", "/usr/bin/bash"];
  for (const c of cands) {
    if (existsSync(c)) return c;
  }
  return null;
}
const BASH = findBash();
const SYSTEM_BIN = process.platform === "win32" ? "C:\\Program Files\\Git\\usr\\bin" : "/usr/bin:/bin";

const fwd = (p) => p.replace(/\\/g, "/");

// ---------- fakes ----------

const FAKES = {
  ssh: `echo "OpenSSH_9.6p1 Ubuntu-3ubuntu13, OpenSSL 3.0.13 30 Jan 2024" >&2`,
  sshd: `if [ -f "$FAKE_DIR/sshd_t_fail" ]; then echo "sshd: bad configuration" >&2; exit 1; fi; exit 0`,
  openssl: `
case "$1" in
  version) echo "OpenSSL 3.0.13 30 Jan 2024"; exit 0;;
  rand) echo "AbCdEfGhIjKlMnOpQrStUvWx"; exit 0;;
esac
prev=""
for a in "$@"; do
  if [ "$prev" = "-out" ] || [ "$prev" = "-keyout" ]; then : > "$a"; fi
  prev="$a"
done
exit 0`,
  nginx: `
if [ "$1" = "-t" ]; then
  if [ -f "$FAKE_DIR/nginx_t_fail" ]; then echo "nginx: [emerg] unexpected end of file" >&2; exit 1; fi
  echo "nginx: configuration file test is successful" >&2
  exit 0
fi
exit 0`,
  // nginx_state = ports nginx currently listens on (file absent = nginx not running);
  // occupied = ports held by another program (e.g. a docker container).
  systemctl: `
ST="$FAKE_DIR/nginx_state"; OCC="$FAKE_DIR/occupied"; LOG="$FAKE_ROOT/var/log/nginx/error.log"
ports() { cat "$FAKE_ROOT"/etc/nginx/conf.d/*.conf 2>/dev/null | sed -n 's/^[[:space:]]*listen[[:space:]]\\{1,\\}\\([0-9]\\{1,\\}\\).*/\\1/p' | sort -u; }
conflict() {
  [ -f "$OCC" ] || return 1
  for p in $(ports); do
    if grep -qx "$p" "$OCC"; then echo "$p"; return 0; fi
  done
  return 1
}
case "$1 $2" in
  "enable nginx"|"reload ssh"|"reload sshd") exit 0;;
  "is-active --quiet") [ -f "$ST" ]; exit $?;;
  "reload nginx")
    [ -f "$ST" ] || exit 1
    if [ -f "$FAKE_DIR/reload_always_emerg" ]; then
      echo "2026/12/01 10:00:00 [emerg] 1234#1234: something failed while applying the new config" >> "$LOG"
      exit 0
    fi
    if p="$(conflict)"; then
      echo "2026/12/01 10:00:00 [emerg] 1234#1234: bind() to 0.0.0.0:$p failed (98: Address already in use)" >> "$LOG"
      exit 0
    fi
    ports > "$ST"; exit 0;;
  "restart nginx")
    if p="$(conflict)"; then
      echo "2026/12/01 10:00:00 [emerg] 1234#1234: bind() to 0.0.0.0:$p failed (98: Address already in use)" >> "$LOG"
      rm -f "$ST"; exit 1
    fi
    ports > "$ST"; exit 0;;
esac
echo "fake systemctl: unexpected $*" >&2
exit 1`,
  ss: `
echo "State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process"
if [ -f "$FAKE_DIR/nginx_state" ]; then
  while read -r p; do
    if [ -n "$p" ]; then echo "LISTEN 0      511          0.0.0.0:$p        0.0.0.0:*    users:((\\"nginx\\",pid=100,fd=6))"; fi
  done < "$FAKE_DIR/nginx_state"
fi
if [ -f "$FAKE_DIR/occupied" ]; then
  while read -r p; do
    if [ -n "$p" ]; then echo "LISTEN 0      4096       127.0.0.1:$p        0.0.0.0:*    users:((\\"docker-proxy\\",pid=200,fd=4))"; fi
  done < "$FAKE_DIR/occupied"
fi
exit 0`,
  id: `case "$1" in -gn) echo dshtunnel;; *) echo 999;; esac`,
  useradd: `exit 0`,
  usermod: `exit 0`,
  chown: `exit 0`,
  sleep: `exit 0`,
};

const FAKE_NFT = `
if [ "$1" = "list" ]; then cat "$FAKE_DIR/nft_ruleset"; exit 0; fi
echo "$*" >> "$FAKE_DIR/NFT_WRITE_CALLED"
exit 0`;

function oldStyleConf(root, port) {
  return `server {
    listen ${port} ssl;
    server_name dsh.example.com;
    ssl_certificate     ${root}/etc/nginx/dsh_mtls/server.crt;
    ssl_certificate_key ${root}/etc/nginx/dsh_mtls/server.key;
    ssl_client_certificate ${root}/etc/nginx/dsh_mtls/ca.crt;
    ssl_verify_client on;
    location / { proxy_pass http://127.0.0.1:58001; }
}
`;
}
const OTHER_SITE = "server {\n    listen 443 ssl;\n    server_name shop.example.com;\n}\n";

/**
 * Run the generated script in a sandbox.
 * setup: { confs: {name: content|fn(root)}, nginxPorts: [..] (running) | null (stopped), occupied: [..],
 *          nftRuleset: string, nginxTFail: bool, sshdTFail: bool, reloadAlwaysEmerg: bool,
 *          logElsewhere: bool (nginx writes its error_log somewhere else), removeFakes: [names] }
 */
function runScenario(script, setup = {}) {
  const dir = mkdtempSync(join(tmpdir(), "dsh-ct-card9-"));
  const root = fwd(join(dir, "root"));
  const fakeDir = join(dir, "bin");
  const fakeFwd = fwd(fakeDir);
  try {
    for (const d of ["etc/nginx/conf.d", "etc/nginx/dsh_mtls", "etc/ssh/sshd_config.d", "var/log/nginx", "tmp", "home/dshtunnel"]) {
      mkdirSync(join(dir, "root", d), { recursive: true });
    }
    writeFileSync(join(dir, "root", "etc/nginx/nginx.conf"), `http {\n    include ${root}/etc/nginx/conf.d/*.conf;\n}\n`);
    writeFileSync(join(dir, "root", "etc/ssh/sshd_config"), `Include ${root}/etc/ssh/sshd_config.d/*.conf\n`);
    if (!setup.logElsewhere) writeFileSync(join(dir, "root", "var/log/nginx/error.log"), "2026/11/30 09:00:00 [notice] 1#1: old entry\n");
    for (const [name, content] of Object.entries(setup.confs || {})) {
      writeFileSync(join(dir, "root", "etc/nginx/conf.d", name), typeof content === "function" ? content(root) : content);
    }

    mkdirSync(fakeDir);
    const fakes = { ...FAKES, ...(setup.nftRuleset !== undefined ? { nft: FAKE_NFT } : {}) };
    if (setup.logElsewhere) fakes.systemctl = fakes.systemctl.replace('LOG="$FAKE_ROOT/var/log/nginx/error.log"', 'LOG="$FAKE_DIR/elsewhere.log"');
    for (const name of setup.removeFakes || []) delete fakes[name];
    for (const [name, body] of Object.entries(fakes)) {
      writeFileSync(join(fakeDir, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
    }
    if (setup.nftRuleset !== undefined) writeFileSync(join(fakeDir, "nft_ruleset"), setup.nftRuleset);
    if (setup.nginxPorts !== null) writeFileSync(join(fakeDir, "nginx_state"), (setup.nginxPorts || [443]).join("\n") + "\n");
    if (setup.occupied) writeFileSync(join(fakeDir, "occupied"), setup.occupied.join("\n") + "\n");
    if (setup.nginxTFail) writeFileSync(join(fakeDir, "nginx_t_fail"), "1");
    if (setup.sshdTFail) writeFileSync(join(fakeDir, "sshd_t_fail"), "1");
    if (setup.reloadAlwaysEmerg) writeFileSync(join(fakeDir, "reload_always_emerg"), "1");

    const rewritten = script.replace(/\r\n/g, "\n")
      .replaceAll("/etc/", `${root}/etc/`)
      .replaceAll("/var/log/", `${root}/var/log/`)
      .replaceAll("/tmp/", `${root}/tmp/`)
      .replaceAll("~dshtunnel", `${root}/home/dshtunnel`);
    const scriptPath = join(dir, "s.sh");
    writeFileSync(scriptPath, rewritten, "utf8");

    const env = {
      PATH: `${fakeDir}${delimiter}${SYSTEM_BIN}`,
      FAKE_DIR: fakeFwd, FAKE_ROOT: root, HOME: fwd(dir), TMPDIR: `${root}/tmp`,
      TUNNEL_PUBKEY: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHhR7v2lE1xQ0mFq3m9sZbqkq3W3pZ0yC6v0yJ8m3XkB dsh@pc",
    };
    const r = spawnSync(BASH, [fwd(scriptPath)], { encoding: "utf8", env, cwd: dir, timeout: 120000 });

    const confDir = join(dir, "root", "etc/nginx/conf.d");
    const confs = Object.fromEntries(readdirSync(confDir).sort().map((n) => [n, readFileSync(join(confDir, n), "utf8")]));
    const listening = existsSync(join(fakeDir, "nginx_state"))
      ? readFileSync(join(fakeDir, "nginx_state"), "utf8").split(/\s+/).filter(Boolean).map(Number)
      : null;
    const backupsLeft = readdirSync(join(dir, "root", "etc/nginx/dsh_mtls")).filter((n) => n.startsWith("conf-backup"));
    // Simulate a later `systemctl restart nginx` / reboot with whatever config the script left on disk.
    const restart = spawnSync(BASH, ["-c", "systemctl restart nginx"], { encoding: "utf8", env, cwd: dir });
    return {
      status: r.status, stdout: r.stdout || "", stderr: r.stderr || "", root,
      confs, listening, backupsLeft, restartOk: restart.status === 0,
      nftWrites: existsSync(join(fakeDir, "NFT_WRITE_CALLED")) ? readFileSync(join(fakeDir, "NFT_WRITE_CALLED"), "utf8") : "",
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const skipNoBash = BASH ? false : "bash not available";
const out = (r) => `exit=${r.status}\n--- stdout ---\n${r.stdout.slice(-1500)}\n--- stderr ---\n${r.stderr.slice(-1500)}`;

// ---------- gap 1: fixed file name, old dsh_<port>.conf removed ----------

test("gap 1: changing the port removes the old dsh_<port>.conf and nginx serves the new port", { skip: skipNoBash }, async () => {
  // Same as the real server: first run used 8443 (held by a docker container), rerun with 9441.
  const r = runScenario(await build({ publicPort: 9441 }), {
    confs: { "dsh_8443.conf": (root) => oldStyleConf(root, 8443), "shop.conf": OTHER_SITE },
    nginxPorts: [443], occupied: [8443],
  });
  assert.equal(r.status, 0, out(r));
  assert.deepEqual(Object.keys(r.confs), ["dsh_cloud_tunnel.conf", "shop.conf"], "old dsh_8443.conf must be gone, other sites untouched");
  assert.match(r.confs["dsh_cloud_tunnel.conf"], /listen 9441 ssl;/);
  assert.equal(r.confs["shop.conf"], OTHER_SITE);
  assert.ok(r.listening && r.listening.includes(9441), `nginx must listen on 9441, got ${r.listening}`);
  assert.equal(r.restartOk, true, "a later nginx restart / reboot must still work");
  assert.deepEqual(r.backupsLeft, [], "backup dir is cleaned up after success");
});

test("gap 1: files that merely look like ours (no dsh_mtls CA) are left alone", { skip: skipNoBash }, async () => {
  const foreign = "server {\n    listen 9999;\n    server_name other.example.com;\n}\n";
  const r = runScenario(await build(), { confs: { "dsh_9999.conf": foreign }, nginxPorts: [443] });
  assert.equal(r.status, 0, out(r));
  assert.equal(r.confs["dsh_9999.conf"], foreign);
  assert.ok("dsh_cloud_tunnel.conf" in r.confs);
});

test("gap 1: a failing `nginx -t` on rerun puts the previous working config back", { skip: skipNoBash }, async () => {
  const r = runScenario(await build(), {
    confs: { "dsh_9441.conf": (root) => oldStyleConf(root, 9441) },
    nginxPorts: [443, 9441], nginxTFail: true,
  });
  assert.equal(r.status, 1, out(r));
  assert.deepEqual(Object.keys(r.confs), ["dsh_9441.conf"], "the previous working DSH config must be restored, not deleted");
  assert.match(r.confs["dsh_9441.conf"], /listen 9441 ssl;/);
  assert.deepEqual(r.backupsLeft, []);
});

test("gap 1: a later step failing (sshd -t) also puts the previous nginx config back", { skip: skipNoBash }, async () => {
  const r = runScenario(await build({ publicPort: 9441 }), {
    confs: { "dsh_8443.conf": (root) => oldStyleConf(root, 8443), "shop.conf": OTHER_SITE },
    nginxPorts: [443], sshdTFail: true,
  });
  assert.equal(r.status, 1, out(r));
  assert.match(r.stderr, /sshd 配置校验失败/);
  assert.deepEqual(Object.keys(r.confs), ["dsh_8443.conf", "shop.conf"], "disk must match what nginx is still running");
  assert.deepEqual(r.backupsLeft, []);
});

test("gap 1: rerun with the same port replaces the fixed-name file in place", { skip: skipNoBash }, async () => {
  const r = runScenario(await build({ publicPort: 9441, remotePort: 58002 }), {
    confs: { "dsh_cloud_tunnel.conf": (root) => oldStyleConf(root, 9441) },
    nginxPorts: [443, 9441],
  });
  assert.equal(r.status, 0, out(r));
  assert.deepEqual(Object.keys(r.confs), ["dsh_cloud_tunnel.conf"]);
  assert.match(r.confs["dsh_cloud_tunnel.conf"], /proxy_pass http:\/\/127\.0\.0\.1:58002;/);
});

// ---------- gap 3: verify nginx really listens after reload ----------

test("gap 3: port held by another program → exit 1, error.log shown, config rolled back, nginx keeps running", { skip: skipNoBash }, async () => {
  const r = runScenario(await build({ publicPort: 9441 }), { confs: { "shop.conf": OTHER_SITE }, nginxPorts: [443], occupied: [9441] });
  assert.equal(r.status, 1, `reload silently failed but the script reported success:\n${out(r)}`);
  assert.match(r.stderr, /没有在 9441 端口生效/);
  assert.match(r.stderr, /bind\(\) to 0\.0\.0\.0:9441 failed/, "the error.log tail must be shown");
  assert.ok(!/配置完成/.test(r.stdout), "no success banner on failure");
  assert.deepEqual(Object.keys(r.confs), ["shop.conf"], "the non-binding DSH config must not stay on disk");
  assert.equal(r.restartOk, true, "after the rollback a later nginx restart must still bring all sites up");
  assert.deepEqual(r.backupsLeft, []);
});

test("gap 3: success banner only after nginx is confirmed listening", { skip: skipNoBash }, async () => {
  const r = runScenario(await build({ publicPort: 9441 }), { nginxPorts: [443] });
  assert.equal(r.status, 0, out(r));
  assert.match(r.stdout, /配置完成/);
  assert.ok(r.listening.includes(9441));
});

test("gap 3: nginx not running before → started by restart and verified", { skip: skipNoBash }, async () => {
  const r = runScenario(await build({ publicPort: 9441 }), { nginxPorts: null });
  assert.equal(r.status, 0, out(r));
  assert.ok(r.listening && r.listening.includes(9441));
});

// The two checks after reload (port listened by nginx / no new [emerg]) must each work on their own.
test("gap 3: same-port rerun where reload silently fails (only [emerg], port still served by the old config) → exit 1, old config back", { skip: skipNoBash }, async () => {
  const r = runScenario(await build({ publicPort: 9441, remotePort: 58002 }), {
    confs: { "dsh_cloud_tunnel.conf": (root) => oldStyleConf(root, 9441) },
    nginxPorts: [443, 9441], reloadAlwaysEmerg: true,
  });
  assert.equal(r.status, 1, `the [emerg] check alone must catch this:\n${out(r)}`);
  assert.match(r.stderr, /新增的内容[\s\S]*something failed while applying/, "the new error.log lines are shown first");
  assert.match(r.confs["dsh_cloud_tunnel.conf"], /127\.0\.0\.1:58001/, "the previous working config must be restored");
});

test("gap 3: port held by another program and nginx logs elsewhere → the listener check alone catches it", { skip: skipNoBash }, async () => {
  const r = runScenario(await build({ publicPort: 9441 }), {
    confs: { "shop.conf": OTHER_SITE }, nginxPorts: [443], occupied: [9441], logElsewhere: true,
  });
  assert.equal(r.status, 1, `the ss check alone must catch this:\n${out(r)}`);
  assert.deepEqual(Object.keys(r.confs), ["shop.conf"]);
  assert.equal(r.restartOk, true);
});

test("gap 3: no ss on the machine → falls back to the error.log check", { skip: skipNoBash || (process.platform !== "win32" && "real ss may exist on this host") }, async () => {
  const r = runScenario(await build({ publicPort: 9441 }), {
    confs: { "shop.conf": OTHER_SITE }, nginxPorts: [443], occupied: [9441], removeFakes: ["ss"],
  });
  assert.equal(r.status, 1, out(r));
  assert.match(r.stderr, /未找到 ss 命令/);
  assert.deepEqual(Object.keys(r.confs), ["shop.conf"]);
});

test("gap 3: nginx was not running and cannot start on the port → rolled back, and nginx is not started behind your back", { skip: skipNoBash }, async () => {
  const r = runScenario(await build({ publicPort: 9441 }), { confs: { "shop.conf": OTHER_SITE }, nginxPorts: null, occupied: [9441] });
  assert.equal(r.status, 1, out(r));
  assert.deepEqual(Object.keys(r.confs), ["shop.conf"]);
  assert.equal(r.listening, null, "nginx stays stopped, as it was before the script");
});

test("rollback warns about a restored old config that was never in effect (its port is held by someone else)", { skip: skipNoBash }, async () => {
  // The real server before the manual fix: dsh_8443.conf on disk while docker holds 8443; the new port is busy too.
  const r = runScenario(await build({ publicPort: 9441 }), {
    confs: { "dsh_8443.conf": (root) => oldStyleConf(root, 8443), "shop.conf": OTHER_SITE },
    nginxPorts: [443], occupied: [8443, 9441],
  });
  assert.equal(r.status, 1, out(r));
  assert.deepEqual(Object.keys(r.confs), ["dsh_8443.conf", "shop.conf"], "the script never deletes it on its own");
  assert.match(r.stderr, /警告：放回的旧配置 \S*dsh_8443\.conf 监听的 8443 端口现在并没有由 nginx 监听/);
  assert.match(r.stderr, /rm \S*dsh_8443\.conf/, "the warning says how to remove it");
});

test("rollback does not warn about a restored config that nginx is serving", { skip: skipNoBash }, async () => {
  const r = runScenario(await build({ publicPort: 9441 }), {
    confs: { "dsh_8443.conf": (root) => oldStyleConf(root, 8443) },
    nginxPorts: [443, 8443], occupied: [9441],
  });
  assert.equal(r.status, 1, out(r));
  assert.ok("dsh_8443.conf" in r.confs);
  assert.ok(!/警告：放回的旧配置/.test(r.stderr), out(r));
});

// ---------- gap 2: nftables catch-all reject is reported, never changed ----------

const NFT_TAIL_REJECT = `table inet filter {
	set whitelist_ipv4 {
		type ipv4_addr
		flags interval
		elements = { 198.51.100.0/24 }
	}

	chain input {
		type filter hook input priority filter; policy accept;
		iif "lo" accept
		ct state established,related accept
		ct state invalid drop
		ip saddr @whitelist_ipv4 accept
		tcp dport { 22, 80, 443 } accept
		meta l4proto tcp reject with tcp reset
	}
}
`;

test("gap 2: hand-written nftables with a tail reject and no rule for the port → warning, firewall untouched", { skip: skipNoBash }, async () => {
  const r = runScenario(await build({ publicPort: 9441 }), { nginxPorts: [443], nftRuleset: NFT_TAIL_REJECT });
  assert.equal(r.status, 0, out(r));
  assert.match(r.stderr, /主机防火墙（rule inet filter input）[^\n]*9441/, "a warning must name where the catch-all is and the port");
  assert.match(r.stdout, /主机防火墙没有放行 9441/, "the final banner must repeat the warning");
  assert.match(r.stdout, /nft -a list chain inet filter input/);
  assert.match(r.stdout, /nft insert rule inet filter input handle <上一步的编号> tcp dport 9441 accept/, "insert before the catch-all, not append after it");
  assert.match(r.stdout, /成功标志/, "every manual step states how to tell it worked");
  assert.match(r.stdout, /3\) 把同样的规则写进开机配置[^\n]*\/etc\/sysconfig\/nftables\.conf/);
  assert.match(r.stdout, /nft -c -f[^\n]*不要用 nft -f/);
  assert.equal(r.nftWrites, "", "the script must never change the firewall");
});

test("gap 2: native nft input chain with policy drop → `nft add rule` (append) and the persist step is numbered 2", { skip: skipNoBash }, async () => {
  const policyDrop = "table inet filter {\n\tchain input {\n\t\ttype filter hook input priority filter; policy drop;\n\t\tct state established,related accept\n\t\ttcp dport 22 accept\n\t}\n}\n";
  const r = runScenario(await build({ publicPort: 9441 }), { nginxPorts: [443], nftRuleset: policyDrop });
  assert.equal(r.status, 0, out(r));
  assert.match(r.stdout, /1\) nft add rule inet filter input tcp dport 9441 accept/);
  assert.ok(!/nft insert rule/.test(r.stdout), "there is no catch-all rule to insert before");
  assert.match(r.stdout, /2\) 把同样的规则写进开机配置/);
  assert.equal(r.nftWrites, "");
});

test("gap 2: no warning when the port is already accepted, or when only docker's forward chain drops", { skip: skipNoBash }, async () => {
  const allowed = NFT_TAIL_REJECT.replace("{ 22, 80, 443 }", "{ 22, 80, 443, 9441 }");
  const dockerOnly = `table ip filter {
	chain INPUT {
		type filter hook input priority filter; policy accept;
		ct state invalid drop
	}

	chain FORWARD {
		type filter hook forward priority filter; policy drop;
		counter packets 9441 bytes 1000 jump DOCKER-USER
	}
}
`;
  for (const [name, rules] of [["allowed", allowed], ["docker-only", dockerOnly], ["empty", ""]]) {
    const r = runScenario(await build({ publicPort: 9441 }), { nginxPorts: [443], nftRuleset: rules });
    assert.equal(r.status, 0, `${name}: ${out(r)}`);
    assert.ok(!/主机防火墙/.test(r.stderr + r.stdout), `${name}: unexpected firewall warning\n${out(r)}`);
    assert.equal(r.nftWrites, "");
  }
});

test("gap 2: iptables-nft INPUT chain with policy drop → iptables instructions, not raw nft", { skip: skipNoBash }, async () => {
  const ufwLike = `table ip filter {
	chain INPUT {
		type filter hook input priority filter; policy drop;
		counter packets 10 bytes 600 jump ufw-before-input
	}

	chain ufw-user-input {
		tcp dport 22 counter packets 0 bytes 0 accept
	}
}
`;
  const r = runScenario(await build({ publicPort: 9441 }), { nginxPorts: [443], nftRuleset: ufwLike });
  assert.equal(r.status, 0, out(r));
  assert.match(r.stdout, /主机防火墙没有放行 9441/);
  assert.match(r.stdout, /iptables -I INPUT -p tcp --dport 9441 -j ACCEPT/);
  assert.ok(!/nft (add|insert) rule/.test(r.stdout), "do not mix native nft rules into an iptables-nft table");
  const ok = runScenario(await build({ publicPort: 9441 }), { nginxPorts: [443], nftRuleset: ufwLike.replace("dport 22", "dport 9441") });
  assert.ok(!/主机防火墙没有放行/.test(ok.stdout), out(ok));
});

// ---------- gap 2: the detection rule itself, on more ruleset shapes ----------
// Runs the awk program exactly as embedded in the generated script.
const AWK = process.platform === "win32" ? "C:\\Program Files\\Git\\usr\\bin\\awk.exe" : "awk";
async function nftDetect(ruleset, port = 9441) {
  const s = await build({ publicPort: port });
  const m = s.match(/awk -v port=\d+ '\n([\s\S]*?)\n    ' \|\| true\)"/);
  assert.ok(m, "nft detection awk program not found in the generated script");
  const dir = mkdtempSync(join(tmpdir(), "dsh-ct-card9-awk-"));
  try {
    writeFileSync(join(dir, "detect.awk"), m[1], "utf8");
    const r = spawnSync(AWK, ["-v", `port=${port}`, "-f", fwd(join(dir, "detect.awk"))], { input: ruleset, encoding: "utf8" });
    assert.ok(r.status === 0 || r.status === 1, `awk failed: ${r.stderr}`);
    return (r.stdout || "").trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const nftTable = (body, fam = "inet", tbl = "filter") => `table ${fam} ${tbl} {\n${body}}\n`;
const inputChain = (rules, policy = "accept") =>
  `\tchain input {\n\t\ttype filter hook input priority filter; policy ${policy};\n${rules.map((x) => `\t\t${x}\n`).join("")}\t}\n`;

test("gap 2: detection — real catch-alls are found", { skip: existsSync(AWK) || AWK === "awk" ? false : "awk not available" }, async () => {
  const cases = {
    "tail reject (the real server)": [nftTable(inputChain(["tcp dport { 22, 80, 443 } accept", "meta l4proto tcp reject with tcp reset"])), "rule inet filter input"],
    "ct state new reject": [nftTable(inputChain(["tcp dport 22 accept", "ct state new reject"])), "rule inet filter input"],
    "logged + counted drop": [nftTable(inputChain(['log prefix "[nftables] Inbound Denied: " counter packets 3 bytes 180 drop'])), "rule inet filter input"],
    "whitelist-only accept for the port": [nftTable(inputChain(["ip saddr 198.51.100.0/24 tcp dport 9441 accept"], "drop")), "policy inet filter input"],
    "port accepted only in the output chain": [nftTable(inputChain(["tcp dport 22 accept"], "drop") + "\tchain output {\n\t\ttype filter hook output priority filter; policy accept;\n\t\ttcp dport 9441 accept\n\t}\n"), "policy inet filter input"],
    "packet counter equal to the port is not a port": [nftTable(inputChain(["tcp dport 22 counter packets 9441 bytes 1 accept", "reject"])), "rule inet filter input"],
    "iptables-nft INPUT tail reject (RHEL)": [nftTable("\tchain INPUT {\n\t\ttype filter hook input priority filter; policy accept;\n\t\tmeta l4proto tcp ct state new tcp dport 22 counter packets 3 bytes 180 accept\n\t\tcounter packets 12 bytes 9441 reject with icmp host-prohibited\n\t}\n", "ip"), "rule ip filter INPUT"],
  };
  for (const [name, [rules, want]] of Object.entries(cases)) {
    assert.equal(await nftDetect(rules), want, name);
  }
});

test("gap 2: detection — no warning for narrow drops or an already-open port", { skip: existsSync(AWK) || AWK === "awk" ? false : "awk not available" }, async () => {
  const cases = {
    "tcp flags sanity drop": nftTable(inputChain(["tcp flags & (fin|syn) == (fin|syn) drop"])),
    "icmp drop": nftTable(inputChain(["meta l4proto icmp drop"])),
    "interface drop": nftTable(inputChain(['iifname "docker0" drop'])),
    "ct state invalid drop": nftTable(inputChain(["ct state invalid drop"])),
    "blacklist drop": nftTable(inputChain(["ip saddr @blacklist drop"])),
    "port range accepted": nftTable(inputChain(["tcp dport 9000-9999 accept", "reject"])),
    "port in an anonymous set": nftTable(inputChain(["tcp dport { 22, 9441 } accept", "reject"])),
    "ip6-only catch-all": nftTable(inputChain(["reject"]), "ip6"),
    "firewalld opened the port": nftTable("\tchain filter_INPUT {\n\t\ttype filter hook input priority filter + 10; policy accept;\n\t\treject with icmpx admin-prohibited\n\t}\n\tchain filter_IN_public_allow {\n\t\ttcp dport 9441 ct state { new, untracked } accept\n\t}\n", "inet", "firewalld"),
  };
  for (const [name, rules] of Object.entries(cases)) {
    assert.equal(await nftDetect(rules), "", name);
  }
});
