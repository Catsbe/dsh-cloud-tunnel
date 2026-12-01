// 卡 T5：服务器初始化脚本生成器（从 index.js 的内联模板搬出并加固）。
// 域名、端口、隧道账号、公钥等值在 JS 端校验后直接插值成脚本里的字面量；
// 公钥格式不合法时抛出错误，绝不拼进脚本。

// 公钥格式：ssh-ed25519 / ssh-rsa / ecdsa-sha2-nistp256/384/521 + 一段 base64，
// 可选一段注释（只允许字母数字和 @._-）。JS 端与脚本端使用同一套规则。
const PUBKEY_PATTERN = /^(?:ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)) [A-Za-z0-9+\/=]+(?: [A-Za-z0-9@._-]+)?$/;
const DOMAIN_PATTERN = /^[a-zA-Z0-9.-]+$/;
const TUNNEL_USER_PATTERN = /^[a-z_][a-z0-9_-]{0,31}$/;
// nginx 站点配置的固定文件名（不带端口，换端口重跑时直接覆盖，不留残留）。
export const NGINX_CONF_NAME = "dsh_cloud_tunnel.conf";

export function buildServerScript({ domain, publicPort, remotePort, tunnelUser = "dshtunnel", tunnelPubKey = "" }) {
  if (typeof domain !== "string" || !DOMAIN_PATTERN.test(domain)) {
    throw new Error("domain 不合法：只能包含字母、数字、. 和 -");
  }
  for (const [name, port] of [["publicPort", publicPort], ["remotePort", remotePort]]) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`${name} 不合法：必须是 1-65535 的整数`);
    }
  }
  if (typeof tunnelUser !== "string" || !TUNNEL_USER_PATTERN.test(tunnelUser)) {
    throw new Error("tunnelUser 不合法：必须以字母或下划线开头，只能包含小写字母、数字、_ 和 -");
  }
  const pubKey = String(tunnelPubKey ?? "").trim();
  if (pubKey && !PUBKEY_PATTERN.test(pubKey)) {
    throw new Error("tunnelPubKey 不合法：只接受 ssh-ed25519 / ssh-rsa / ecdsa-sha2-nistp256/384/521 公钥（后接 base64，可带注释）");
  }

  // 未内置公钥时：脚本开头就要求 TUNNEL_PUBKEY 环境变量，并做同样的格式检查。
  const pubKeyDocLine = pubKey ? "" : "#   TUNNEL_PUBKEY=电脑上的 SSH 公钥内容（脚本未内置公钥，必填）\n";
  const pubKeyEnvCheck = pubKey ? "" : `
# 脚本未内置公钥：必须先设置电脑上的 SSH 公钥（单行），格式不合法直接退出
: "\${TUNNEL_PUBKEY:?请先设置 TUNNEL_PUBKEY=电脑上的 SSH 公钥内容}"
PUBKEY_RE='^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)) [A-Za-z0-9+/=]+( [A-Za-z0-9@._-]+)?$'
if [[ ! "\$TUNNEL_PUBKEY" =~ \$PUBKEY_RE ]]; then
    echo "TUNNEL_PUBKEY 格式不合法：只接受 ssh-ed25519 / ssh-rsa / ecdsa-sha2-nistp256/384/521 公钥（后接 base64，可带注释）" >&2
    exit 1
fi
`;

  // authorized_keys 内容固定为一行：只允许 127.0.0.1:<remotePort> 这一条远程转发，
  // permitopen 指向不存在的端口以禁止本地转发。公钥已校验，不含单引号，可安全单引号包住。
  const authKeysWrite = pubKey
    ? `printf '%s\\n' 'restrict,port-forwarding,permitlisten="127.0.0.1:${remotePort}",permitopen="127.0.0.1:1" ${pubKey}' > ~${tunnelUser}/.ssh/authorized_keys`
    : `printf '%s %s\\n' 'restrict,port-forwarding,permitlisten="127.0.0.1:${remotePort}",permitopen="127.0.0.1:1"' "\$TUNNEL_PUBKEY" > ~${tunnelUser}/.ssh/authorized_keys`;

  // 卡 T6：publicUrl 填 IPv4 时，自签名证书的 subjectAltName 必须用 IP: 而不是 DNS:。
  const sanType = /^\d{1,3}(\.\d{1,3}){3}$/.test(domain) ? "IP" : "DNS";

  // 卡 T6：SELinux 端口标签只针对非 443 公网端口生成（443 默认已在 http_port_t 里）。
  const selinuxPortLabel = publicPort === 443 ? "" : `
    if ! command -v semanage >/dev/null 2>&1; then
        if command -v dnf >/dev/null 2>&1; then
            dnf install -y policycoreutils-python-utils
        else
            yum install -y policycoreutils-python-utils
        fi
    fi
    HTTP_PORTS="\$(semanage port -l | grep -E '^http_port_t[[:space:]]+tcp' || true)"
    if ! printf '%s\\n' "\$HTTP_PORTS" | grep -qw ${publicPort}; then
        semanage port -a -t http_port_t -p tcp ${publicPort} || semanage port -m -t http_port_t -p tcp ${publicPort}
    fi`;

  return `#!/bin/bash
# ==============================================================
# DSH 云服务器一键配置脚本 (Nginx + mTLS 双向认证)
# 适用于: Ubuntu / Debian / Alibaba Cloud Linux / RHEL 系 (apt-get / dnf / yum)
# 要求: OpenSSH >= 7.8、OpenSSL >= 1.1.1（CentOS 7 / Ubuntu 18.04 / Alibaba Cloud Linux 2 不支持）
# 可选环境变量:
#   SSL_CERT=/path/to/fullchain.pem SSL_KEY=/path/to/privkey.pem
#   P12_PASS=自定义客户端证书导入密码
${pubKeyDocLine}# ==============================================================
set -euo pipefail
umask 077
${pubKeyEnvCheck}
echo "=== 0. 检查 OpenSSH / OpenSSL 版本（在安装任何软件之前） ==="
SSH_VER_RAW="\$(ssh -V 2>&1 || true)"
if [[ "\$SSH_VER_RAW" =~ OpenSSH_([0-9]+)\\.([0-9]+) ]]; then
    if [ "\${BASH_REMATCH[1]}" -lt 7 ] || { [ "\${BASH_REMATCH[1]}" -eq 7 ] && [ "\${BASH_REMATCH[2]}" -lt 8 ]; }; then
        echo "OpenSSH 版本过低（\$SSH_VER_RAW）：隧道账号的 permitlisten 限制需要 OpenSSH 7.8 及以上，请换用 Ubuntu 20.04+ / Debian 10+ / Alibaba Cloud Linux 3 / Rocky 8+ 等系统后重跑" >&2
        exit 1
    fi
else
    echo "无法识别 OpenSSH 版本，继续执行；若隧道连不上，请确认 OpenSSH 不低于 7.8" >&2
fi
check_openssl_version() {
    OPENSSL_VER_RAW="\$(openssl version 2>&1 || true)"
    if [[ "\$OPENSSL_VER_RAW" =~ OpenSSL\\ ([0-9]+)\\.([0-9]+)\\.([0-9]+) ]]; then
        if [ "\${BASH_REMATCH[1]}" -lt 1 ] || { [ "\${BASH_REMATCH[1]}" -eq 1 ] && [ "\${BASH_REMATCH[2]}" -lt 1 ]; } || { [ "\${BASH_REMATCH[1]}" -eq 1 ] && [ "\${BASH_REMATCH[2]}" -eq 1 ] && [ "\${BASH_REMATCH[3]}" -lt 1 ]; }; then
            echo "OpenSSL 版本过低（\$OPENSSL_VER_RAW）：生成证书需要 OpenSSL 1.1.1 及以上" >&2
            exit 1
        fi
    else
        echo "无法识别 OpenSSL 版本，继续执行；若证书生成失败，请确认 OpenSSL 不低于 1.1.1" >&2
    fi
}
# 已装 openssl 就在安装前检查；没装的等第 1 步装完再查（见 1b）
OPENSSL_CHECKED=0
if command -v openssl >/dev/null 2>&1; then
    check_openssl_version
    OPENSSL_CHECKED=1
fi

echo "=== 1. 安装 Nginx 与 OpenSSL (如果尚未安装) ==="
if ! command -v nginx >/dev/null 2>&1 || ! command -v openssl >/dev/null 2>&1; then
    if command -v apt-get >/dev/null 2>&1; then
        apt-get update && apt-get install -y nginx openssl
    elif command -v dnf >/dev/null 2>&1; then
        dnf install -y nginx openssl
    elif command -v yum >/dev/null 2>&1; then
        yum install -y nginx openssl
    else
        echo "未找到 apt-get / dnf / yum，请手动安装 nginx 与 openssl 后重跑本脚本" >&2
        exit 1
    fi
fi

if [ "\$OPENSSL_CHECKED" -eq 0 ]; then
    echo "=== 1b. 检查刚安装的 OpenSSL 版本 ==="
    check_openssl_version
fi

echo "=== 2. 创建 mTLS 专用证书目录 ==="
mkdir -p /etc/nginx/dsh_mtls
chmod 700 /etc/nginx/dsh_mtls
cd /etc/nginx/dsh_mtls

echo "=== 3. 生成内部私有 CA 根证书 ==="
if [ ! -f "ca.key" ]; then
    openssl genrsa -out ca.key 2048
    openssl req -new -x509 -days 3650 -key ca.key -out ca.crt -subj "/CN=DSH-Internal-CA/O=DSH/C=CN"
fi

echo "=== 4. 签发客户端专属证书 ==="
if [ -z "\${P12_PASS:-}" ]; then
    P12_PASS="\$(openssl rand -base64 24 | tr -dc 'A-Za-z0-9' | cut -c1-12)"
fi
export P12_PASS
openssl genrsa -out client.key 2048
openssl req -new -key client.key -out client.csr -subj "/CN=Mobile-Client/O=DSH/C=CN"
openssl x509 -req -days 3650 -in client.csr -CA ca.crt -CAkey ca.key -CAcreateserial -out client.crt

# 打包为手机可直接导入的 .p12 格式（密码经环境变量传递，不出现在命令行参数里）
openssl pkcs12 -export -clcerts -in client.crt -inkey client.key -out dsh-client.p12 -passout env:P12_PASS

if [ -n "\${SSL_CERT:-}" ] && [ -n "\${SSL_KEY:-}" ]; then
    SERVER_CERT="\$SSL_CERT"
    SERVER_KEY="\$SSL_KEY"
else
    if [ ! -f "/etc/nginx/dsh_mtls/server.crt" ] || [ ! -f "/etc/nginx/dsh_mtls/server.key" ]; then
        echo "=== 未指定域名 SSL 证书，生成临时自签名服务端证书 (手机 App 支持一键信任指纹) ==="
        openssl req -x509 -nodes -days 3650 -newkey rsa:2048 \\
            -keyout /etc/nginx/dsh_mtls/server.key \\
            -out /etc/nginx/dsh_mtls/server.crt \\
            -subj "/CN=${domain}/O=DSH/C=CN" \\
            -addext "subjectAltName=${sanType}:${domain}"
    fi
    SERVER_CERT="/etc/nginx/dsh_mtls/server.crt"
    SERVER_KEY="/etc/nginx/dsh_mtls/server.key"
fi

echo "=== 5. 配置 Nginx ${publicPort} 端口 ==="
mkdir -p /etc/nginx/conf.d
# 配置文件名固定、不带端口：旧版本按 dsh_<端口>.conf 命名，换端口后旧文件残留，
# 会让 nginx 同时去绑旧端口，reload 静默失败，碰上 restart / 整机重启时 nginx 整个起不来。
DSH_NGINX_CONF=/etc/nginx/conf.d/${NGINX_CONF_NAME}
# 写新配置前，把本脚本以前生成的配置（固定文件名 + 旧版的 dsh_<端口>.conf）先挪进备份目录；
# 只认引用了 /etc/nginx/dsh_mtls/ca.crt 的文件，别人的配置不动。失败时原样放回。
NGINX_BACKUP_DIR="\$(mktemp -d /etc/nginx/dsh_mtls/conf-backup.XXXXXX)"
OLD_DSH_CONFS=""
# nginx 是否正在监听指定端口（看监听者进程名是不是 nginx，不只看端口有没有人占）
nginx_listening_on() {
    SS_OUT="\$(ss -ltnp 2>/dev/null || true)"
    printf '%s\\n' "\$SS_OUT" | awk -v p=":\$1" '\$4 ~ (p "\$") && /"nginx"/ { found = 1 } END { exit !found }'
}
nginx_running() {
    SS_OUT="\$(ss -ltnp 2>/dev/null || true)"
    printf '%s\\n' "\$SS_OUT" | grep -q '"nginx"'
}
# 放回的旧配置如果它的端口此刻并没有由 nginx 监听，说明它本来就没生效（端口多半被其他程序占着），
# 留着它，下次重启 nginx 或整机重启时 nginx 会整个起不来。脚本不替你删生产机上的文件，只明确告警。
warn_if_dead_conf() {
    command -v ss >/dev/null 2>&1 || return 0
    nginx_running || return 0
    OLD_PORT="\$(awk '\$1 == "listen" { p = \$2; sub(/;\$/, "", p); if (p ~ /^[0-9]+\$/) print p; exit }' "\$1")"
    if [ -n "\$OLD_PORT" ] && ! nginx_listening_on "\$OLD_PORT"; then
        echo "警告：放回的旧配置 \$1 监听的 \$OLD_PORT 端口现在并没有由 nginx 监听，它本来就没生效；留着它，下次重启 nginx 或整机重启时 nginx 会整个起不来。用 ss -ltnp | grep :\$OLD_PORT 确认端口被别的程序占用后，请手动删除：rm \$1" >&2
    fi
}
restore_old_nginx_confs() {
    rm -f "\$DSH_NGINX_CONF"
    for f in "\$NGINX_BACKUP_DIR"/*.conf; do
        if [ -f "\$f" ]; then
            mv "\$f" /etc/nginx/conf.d/
            warn_if_dead_conf "/etc/nginx/conf.d/\$(basename "\$f")"
        fi
    done
    rm -rf "\$NGINX_BACKUP_DIR"
}
# 从这里到第 8 步确认 nginx 生效之前，脚本任何一步失败退出（挪旧配置、nginx 校验、sshd 校验、装 semanage……），
# 都把磁盘上的 Nginx 配置放回原样，与 nginx 正在运行的配置保持一致。
on_exit_restore_nginx() {
    if [ -d "\$NGINX_BACKUP_DIR" ]; then
        restore_old_nginx_confs
        echo "脚本未完成，已撤销本次 Nginx 配置改动并放回原有配置" >&2
    fi
}
trap on_exit_restore_nginx EXIT
if [ -f "\$DSH_NGINX_CONF" ]; then
    mv "\$DSH_NGINX_CONF" "\$NGINX_BACKUP_DIR/"
fi
for f in /etc/nginx/conf.d/dsh_[0-9]*.conf; do
    if [ -f "\$f" ] && grep -q '/etc/nginx/dsh_mtls/ca.crt' "\$f"; then
        mv "\$f" "\$NGINX_BACKUP_DIR/"
        OLD_DSH_CONFS="\$OLD_DSH_CONFS \$(basename "\$f")"
    fi
done
cat << NGINX_EOF > "\$DSH_NGINX_CONF"
# 由 DSH 云服务器一键配置脚本生成；重跑脚本会覆盖本文件
server {
    listen ${publicPort} ssl;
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

if ! nginx -t; then
    restore_old_nginx_confs
    echo "Nginx 配置校验失败，已删除刚写入的配置并放回原有配置，请根据上面的报错处理后重跑本脚本" >&2
    exit 1
fi

echo "=== 5b. 放行端口与 SELinux ==="
if command -v ufw >/dev/null 2>&1; then
    ufw allow ${publicPort}/tcp comment "DSH mTLS" 2>/dev/null || true
fi
if command -v firewall-cmd >/dev/null 2>&1 && firewall-cmd --state >/dev/null 2>&1; then
    firewall-cmd --permanent --add-port=${publicPort}/tcp
    firewall-cmd --reload
fi
# 主机 nftables（手写规则的机器上 ufw / firewalld 都不存在，但 input 链的 reject/drop 兜底照样拦外网）：
# 只检测、只提示，不自动改生产防火墙。兜底 = IPv4 的 input 链 policy drop，或去掉计数/日志/备注/
# 「tcp|udp」/「ct state new」之后只剩 reject/drop 的规则。放行 = input 链或自定义链里含本端口、不限来源的 dport accept。
# 已知局限（只影响提示，不影响部署）：端口写在命名集合里会多提示一次；reject 写在 jump 过去的自定义链里会漏提示。
# 输出第一个兜底的位置「rule|policy 表族 表名 链名」，结尾按位置给出对应的手动登记步骤。
# awk 不用 [[:space:]] 等字符类，兼容 Debian 默认的 mawk。
NFT_BLOCK=""
if command -v nft >/dev/null 2>&1; then
    NFT_RULESET="\$(nft list ruleset 2>/dev/null || true)"
    NFT_BLOCK="\$(printf '%s\\n' "\$NFT_RULESET" | awk -v port=${publicPort} '
        function catchall(s) {
            gsub(/counter( packets [0-9]+ bytes [0-9]+)?/, "", s)
            gsub(/log( prefix "[^"]*")?( level [a-z]+)?/, "", s)
            gsub(/comment "[^"]*"/, "", s)
            gsub(/meta l4proto (tcp|udp|[{] *tcp, *udp *[}])/, "", s)
            gsub(/ip6? (protocol|nexthdr) (tcp|udp)/, "", s)
            gsub(/ct state new/, "", s)
            gsub(/^[ \\t]+|[ \\t]+\$/, "", s)
            return (s ~ /^(reject( with .*)?|drop)\$/)
        }
        function hasport(s,    n, i, t, r) {
            gsub(/packets [0-9]+ bytes [0-9]+/, "", s)
            gsub(/[{},]/, " ", s)
            n = split(s, t, /[ \\t]+/)
            for (i = 1; i <= n; i++) {
                if (t[i] == port) return 1
                if (t[i] ~ /^[0-9]+-[0-9]+\$/) {
                    split(t[i], r, "-")
                    if (port + 0 >= r[1] + 0 && port + 0 <= r[2] + 0) return 1
                }
            }
            return 0
        }
        \$1 == "table" { fam = \$2; tbl = \$3; next }
        \$1 == "chain" { chain = \$2; hook = ""; next }
        / hook / {
            for (i = 1; i < NF; i++) if (\$i == "hook") hook = \$(i + 1)
            if (hook == "input" && fam != "ip6" && / policy drop/ && where == "") where = "policy " fam " " tbl " " chain
            next
        }
        hook == "input" && fam != "ip6" && where == "" && catchall(\$0) { where = "rule " fam " " tbl " " chain }
        (hook == "input" || hook == "") && / accept/ && /dport/ && !/saddr/ && hasport(\$0) { allowed = 1 }
        END { if (where != "" && !allowed) { print where; exit 0 } exit 1 }
    ' || true)"
    if [ -n "\$NFT_BLOCK" ]; then
        echo "注意：主机防火墙（\$NFT_BLOCK）有 reject/drop 兜底，且没找到放行 ${publicPort} 端口的规则；本脚本不会自动改防火墙，外网（如手机 4G/5G）可能连不上，处理办法见结尾提示" >&2
    fi
fi
# SELinux Enforcing：nginx 反代 127.0.0.1 需要 httpd_can_network_connect；非 443 端口还要打 http_port_t 标签才能绑定
if command -v getenforce >/dev/null 2>&1 && [ "\$(getenforce)" = "Enforcing" ]; then
    setsebool -P httpd_can_network_connect 1${selinuxPortLabel}
fi

echo "=== 6. 创建专用隧道账号 ${tunnelUser}（禁止登录，仅允许单一远程转发） ==="
if ! id -u ${tunnelUser} >/dev/null 2>&1; then
    if [ -x /usr/sbin/nologin ]; then
        useradd --system --create-home --shell /usr/sbin/nologin ${tunnelUser}
    else
        useradd --system --create-home --shell /sbin/nologin ${tunnelUser}
    fi
fi
# useradd --system 建的账号密码字段是「!」（锁定）；sshd 在 UsePAM no 时会拒绝锁定账号的密钥登录。
# 改成「*」：仍然不能用密码登录，但不再算锁定。
usermod -p '*' ${tunnelUser}
mkdir -p ~${tunnelUser}/.ssh
chmod 700 ~${tunnelUser}/.ssh
${authKeysWrite}
chmod 600 ~${tunnelUser}/.ssh/authorized_keys
chown -R ${tunnelUser}:"\$(id -gn ${tunnelUser})" ~${tunnelUser}/.ssh

# 让 SSH 服务端更快回收断网残留隧道，避免重连时端口占用
echo "=== 7. 配置 sshd 心跳 ==="
mkdir -p /etc/ssh/sshd_config.d
SSHD_BACKUP_DIR="\$(mktemp -d)"
cp -p /etc/ssh/sshd_config "\$SSHD_BACKUP_DIR/sshd_config"
if [ -f /etc/ssh/sshd_config.d/dsh_tunnel.conf ]; then
    cp -p /etc/ssh/sshd_config.d/dsh_tunnel.conf "\$SSHD_BACKUP_DIR/dsh_tunnel.conf"
fi
cat << 'SSH_EOF' > /etc/ssh/sshd_config.d/dsh_tunnel.conf
ClientAliveInterval 15
ClientAliveCountMax 3
SSH_EOF
# RHEL 8 等发行版的 sshd_config 默认没有 Include：补上（带 # dsh-tunnel 标记，已存在就不重复追加）
if ! grep -Eq '^[[:space:]]*Include[[:space:]]+/etc/ssh/sshd_config\\.d/\\*\\.conf' /etc/ssh/sshd_config; then
    if ! grep -q '^# dsh-tunnel' /etc/ssh/sshd_config; then
        printf '# dsh-tunnel\\nInclude /etc/ssh/sshd_config.d/*.conf\\n' >> /etc/ssh/sshd_config
    fi
fi
if ! sshd -t; then
    cp -p "\$SSHD_BACKUP_DIR/sshd_config" /etc/ssh/sshd_config
    if [ -f "\$SSHD_BACKUP_DIR/dsh_tunnel.conf" ]; then
        cp -p "\$SSHD_BACKUP_DIR/dsh_tunnel.conf" /etc/ssh/sshd_config.d/dsh_tunnel.conf
    else
        rm -f /etc/ssh/sshd_config.d/dsh_tunnel.conf
    fi
    rm -rf "\$SSHD_BACKUP_DIR"
    echo "sshd 配置校验失败，已撤销本次改动，请根据上面的报错处理后重跑本脚本" >&2
    exit 1
fi
rm -rf "\$SSHD_BACKUP_DIR"
systemctl reload ssh || systemctl reload sshd

# 证书设为 644 供 Nginx 读取（私钥在 umask 077 下保持 600）；放在 reload 之前，自检失败退出时也不会漏掉
chmod 644 /etc/nginx/dsh_mtls/ca.crt
if [ -f /etc/nginx/dsh_mtls/server.crt ]; then
    chmod 644 /etc/nginx/dsh_mtls/server.crt
fi

echo "=== 8. 启动 Nginx 并设为开机自启 ==="
systemctl enable nginx
# reload 只是通知 nginx 主进程重载就返回 0；端口绑不上时 nginx 会静默沿用旧配置。
# 所以 reload 之后要自检：${publicPort} 端口的监听者确实是 nginx，且 error.log 里没有新增 [emerg]。
NGINX_ERROR_LOG=/var/log/nginx/error.log
NGINX_LOG_OFFSET=0
if [ -f "\$NGINX_ERROR_LOG" ]; then
    NGINX_LOG_OFFSET="\$(wc -c < "\$NGINX_ERROR_LOG")"
fi
NGINX_WAS_ACTIVE=0
if systemctl is-active --quiet nginx; then
    NGINX_WAS_ACTIVE=1
fi
NGINX_OK=0
if systemctl reload nginx || systemctl restart nginx; then
    if command -v ss >/dev/null 2>&1; then
        for _ in 1 2 3 4 5; do
            if nginx_listening_on ${publicPort}; then
                NGINX_OK=1
                break
            fi
            sleep 1
        done
    else
        echo "未找到 ss 命令，无法确认 ${publicPort} 端口是否由 nginx 监听，只检查 error.log" >&2
        NGINX_OK=1
    fi
fi
# nginx 主进程是在 reload 命令返回之后才异步应用配置、写日志的：再等 1 秒再看 error.log
sleep 1
NGINX_NEW_LOG=""
if [ -f "\$NGINX_ERROR_LOG" ]; then
    NGINX_NEW_LOG="\$(tail -c +"\$((NGINX_LOG_OFFSET + 1))" "\$NGINX_ERROR_LOG" || true)"
fi
NGINX_NEW_EMERG="\$(printf '%s\\n' "\$NGINX_NEW_LOG" | grep '\\[emerg\\]' || true)"
if [ "\$NGINX_OK" -ne 1 ] || [ -n "\$NGINX_NEW_EMERG" ]; then
    echo "Nginx 没有在 ${publicPort} 端口生效（常见原因：端口已被其他程序占用，可用 ss -ltnp | grep :${publicPort} 查看）。" >&2
    if [ -n "\$NGINX_NEW_LOG" ]; then
        echo "--- 本次 reload 后 \$NGINX_ERROR_LOG 新增的内容（最多 20 行）---" >&2
        printf '%s\\n' "\$NGINX_NEW_LOG" | tail -n 20 >&2
    elif [ -f "\$NGINX_ERROR_LOG" ]; then
        echo "--- \$NGINX_ERROR_LOG 末尾 ---" >&2
        tail -n 20 "\$NGINX_ERROR_LOG" >&2 || true
    fi
    # 撤销本次 Nginx 配置，让磁盘上的配置与 nginx 正在运行的保持一致，避免下次重启时 nginx 整个起不来；
    # nginx 原本没在运行就不替你启动它
    restore_old_nginx_confs
    if [ "\$NGINX_WAS_ACTIVE" -eq 1 ] && nginx -t >/dev/null 2>&1; then
        systemctl reload nginx || systemctl restart nginx || true
    fi
    echo "已撤销本次 Nginx 配置改动；请换一个空闲端口（修改 DSH 面板里的公网地址后重新获取脚本）或处理上面的报错后重跑本脚本" >&2
    exit 1
fi
rm -rf "\$NGINX_BACKUP_DIR"
if [ -n "\$OLD_DSH_CONFS" ]; then
    echo "已移除本脚本以前生成的旧配置:\$OLD_DSH_CONFS（新配置统一写在 \$DSH_NGINX_CONF）"
fi

echo "=========================================================="
echo "   Nginx 与 mTLS 配置完成！"
echo "   监听端口: ${publicPort}（已确认由 nginx 监听；脚本已尝试放行 ufw / firewalld，请确认云厂商安全组也已放行）"
echo "   Nginx 配置文件: \${DSH_NGINX_CONF}"
if [ -n "\$NFT_BLOCK" ]; then
    read -r NFT_KIND NFT_FAM NFT_TBL NFT_CHAIN <<< "\$NFT_BLOCK"
    NFT_BY_IPTABLES=0
    if [ "\$NFT_FAM" = "ip" ] && [ "\$NFT_TBL" = "filter" ] && [ "\$NFT_CHAIN" = "INPUT" ]; then
        NFT_BY_IPTABLES=1
    fi
    echo "   ⚠ 主机防火墙没有放行 ${publicPort} 端口（本脚本不改防火墙），请按顺序手动登记，每步看到成功标志再做下一步："
    if [ "\$NFT_BY_IPTABLES" -eq 1 ]; then
        # iptables-nft 管理的表：用 iptables 命令改，不要往里混写原生 nft 规则
        echo "     1) iptables -I INPUT -p tcp --dport ${publicPort} -j ACCEPT"
        echo "        成功标志：iptables -S INPUT | grep -- '--dport ${publicPort}' 有输出"
        echo "     2) 持久化：Debian/Ubuntu 执行 netfilter-persistent save；RHEL 系执行 service iptables save"
        echo "        成功标志：命令退出码为 0，没有报错"
    elif [ "\$NFT_KIND" = "rule" ]; then
        echo "     1) nft -a list chain \$NFT_FAM \$NFT_TBL \$NFT_CHAIN"
        echo "        成功标志：找到兜底 reject/drop 那一行，记下行尾 # handle 后面的编号"
        echo "     2) nft insert rule \$NFT_FAM \$NFT_TBL \$NFT_CHAIN handle <上一步的编号> tcp dport ${publicPort} accept"
        echo "        成功标志：再执行第 1 步的命令，tcp dport ${publicPort} accept 出现在那条 reject/drop 之前"
    else
        echo "     1) nft add rule \$NFT_FAM \$NFT_TBL \$NFT_CHAIN tcp dport ${publicPort} accept"
        echo "        成功标志：nft list chain \$NFT_FAM \$NFT_TBL \$NFT_CHAIN | grep 'dport ${publicPort}' 有输出"
    fi
    if [ "\$NFT_BY_IPTABLES" -eq 0 ]; then
        NFT_NEXT_STEP=2
        if [ "\$NFT_KIND" = "rule" ]; then
            NFT_NEXT_STEP=3
        fi
        echo "     \$NFT_NEXT_STEP) 把同样的规则写进开机配置（Debian/Ubuntu：/etc/nftables.conf；RHEL 系：/etc/sysconfig/nftables.conf），改之前先 cp -p 备份"
        echo "        成功标志：nft -c -f <该文件> 退出码为 0 且没有输出。不要用 nft -f 直接加载（配置开头若有 flush ruleset，会清掉 docker 等程序建的表）"
    fi
    echo "     最后：用不在白名单里的网络（如手机关掉 Wi-Fi 走 4G/5G）实测能连上"
fi
echo "   客户端证书位置: /etc/nginx/dsh_mtls/dsh-client.p12"
echo "   本次随机生成证书密码: \${P12_PASS}"
echo "   请在 DSH 面板把服务器用户名改为 ${tunnelUser}，确认能连通后再考虑禁止 root 远程登录"
echo "=========================================================="
`;
}