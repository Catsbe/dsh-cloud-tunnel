// 卡 T5：服务器初始化脚本生成器（从 index.js 的内联模板搬出并加固）。
// 域名、端口、隧道账号、公钥等值在 JS 端校验后直接插值成脚本里的字面量；
// 公钥格式不合法时抛出错误，绝不拼进脚本。

// 公钥格式：ssh-ed25519 / ssh-rsa / ecdsa-sha2-nistp256/384/521 + 一段 base64，
// 可选一段注释（只允许字母数字和 @._-）。JS 端与脚本端使用同一套规则。
const PUBKEY_PATTERN = /^(?:ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)) [A-Za-z0-9+\/=]+(?: [A-Za-z0-9@._-]+)?$/;
const DOMAIN_PATTERN = /^[a-zA-Z0-9.-]+$/;
const TUNNEL_USER_PATTERN = /^[a-z_][a-z0-9_-]{0,31}$/;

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
cat << NGINX_EOF > /etc/nginx/conf.d/dsh_${publicPort}.conf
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
    rm -f /etc/nginx/conf.d/dsh_${publicPort}.conf
    echo "Nginx 配置校验失败，已删除刚写入的配置，请根据上面的报错处理后重跑本脚本" >&2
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

echo "=== 8. 启动 Nginx 并设为开机自启 ==="
systemctl enable nginx
systemctl reload nginx || systemctl restart nginx

# 收尾：证书设为 644 供 Nginx 读取（私钥在 umask 077 下保持 600）
chmod 644 /etc/nginx/dsh_mtls/ca.crt
if [ -f /etc/nginx/dsh_mtls/server.crt ]; then
    chmod 644 /etc/nginx/dsh_mtls/server.crt
fi

echo "=========================================================="
echo "   Nginx 与 mTLS 配置完成！"
echo "   监听端口: ${publicPort} (脚本已尝试放行 ufw / firewalld，请确认云厂商安全组也已放行)"
echo "   客户端证书位置: /etc/nginx/dsh_mtls/dsh-client.p12"
echo "   本次随机生成证书密码: \${P12_PASS}"
echo "   请在 DSH 面板把服务器用户名改为 ${tunnelUser}，确认能连通后再考虑禁止 root 远程登录"
echo "=========================================================="
`;
}