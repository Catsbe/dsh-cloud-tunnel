// knownHostsPath: 插件实际使用的 known_hosts 文件（随 DSH_HOME 变化），只用于提示文案。
export function classifySshFailure(stderrText, code, remotePort, knownHostsPath = "~/.dsh/cloud-tunnel-known_hosts") {
  const raw = (stderrText || "").trim();
  const lines = raw.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const meaningfulLines = lines.filter(l => !/^debug\d+:/i.test(l) && !l.startsWith("Warning: Permanently added"));
  const msg = meaningfulLines.join("\n") || raw;

  if (/remote port forwarding failed/i.test(msg)) {
    return {
      retryable: true,
      message: `服务器远程端口 ${remotePort} 已被占用（可能是残留连接尚未释放），正在退避重试`
    };
  }
  if (/Permission denied|Too many authentication failures|No more authentication methods/i.test(msg)) {
    return {
      retryable: false,
      message: "SSH 认证失败：请检查服务器用户名和私钥文件（已停止自动重试以避免触发服务器封禁）"
    };
  }
  if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(msg)) {
    return {
      retryable: false,
      message: `SSH 主机密钥校验失败：服务器主机密钥已变化（例如重装过系统）。确认服务器可信后，删除 ${knownHostsPath} 里该服务器的记录再重连`
    };
  }
  if (/Could not resolve hostname|Name or service not known|Temporary failure in name resolution|No such host is known/i.test(msg)) {
    return {
      retryable: true,
      message: "无法解析服务器地址（网络可能尚未就绪），正在退避重试；若持续失败请检查域名配置"
    };
  }
  if (/Connection refused/i.test(msg)) {
    return {
      retryable: true,
      message: "服务器拒绝连接，请检查服务器 IP 与 SSH 端口"
    };
  }
  if (/timed out/i.test(msg)) {
    return {
      retryable: true,
      message: "连接服务器超时，请检查网络、服务器 IP 或安全组防火墙"
    };
  }
  if (meaningfulLines.length > 0) {
    return {
      retryable: true,
      message: meaningfulLines[0].slice(0, 220)
    };
  }
  return {
    retryable: true,
    message: `SSH 意外退出 (退出代码: ${code})`
  };
}