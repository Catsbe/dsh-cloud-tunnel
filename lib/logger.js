// Card T4: rotating on-disk logger with secret redaction.
// Node standard library only; synchronous writes so audit lines survive a crash.
// Logging must never throw into the plugin: every failure is swallowed.
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";

// Replace known dynamic secrets first, then mask well-known credential shapes.
// A value runs until ';', whitespace, '&' or the end of the line.
export function redact(text, secrets = []) {
  let out = String(text);
  if (Array.isArray(secrets)) {
    for (const s of secrets) {
      if (typeof s === "string" && s.length >= 8) {
        out = out.split(s).join("***");
      }
    }
  }
  out = out.replace(/dsh-auth-[^=\s;&]+=[^\s;&]*/g, "dsh-auth-***=***");
  out = out.replace(/dsh-bridge-session=[^\s;&]*/g, "dsh-bridge-session=***");
  out = out.replace(/(x-dsh-bridge-token:\s*)[^\s;&]*/gi, "$1***");
  out = out.replace(/(bearer\s+)[^\s;&]+/gi, "$1***");
  out = out.replace(/(^|[?&])token=[^\s;&]*/gi, "$1token=***");
  return out;
}

export function createLogger({
  dir,
  fileName = "dsh-cloud-tunnel.log",
  maxBytes = 1048576,
  keep = 3,
  getSecrets = () => [],
  echo = false
} = {}) {
  const filePath = join(dir, fileName);
  const stem = fileName.endsWith(".log") ? fileName.slice(0, -4) : fileName;
  const backupPath = (i) => join(dir, `${stem}.${i}.log`);

  // Rotate before writing when current size + incoming line would exceed maxBytes.
  // Backups shift one slot up; anything beyond keep-1 is dropped, so at most
  // `keep` files exist (x.log, x.1.log, ... x.(keep-1).log).
  function rotateIfNeeded(incomingBytes) {
    let size = 0;
    try { size = statSync(filePath).size; } catch { return; }
    if (size + incomingBytes <= maxBytes) return;
    try {
      if (keep <= 1) {
        try { unlinkSync(filePath); } catch {}
        return;
      }
      for (let i = keep - 1; i >= 1; i--) {
        const src = backupPath(i);
        if (!existsSync(src)) continue;
        if (i + 1 > keep - 1) {
          unlinkSync(src);
        } else {
          const dst = backupPath(i + 1);
          if (existsSync(dst)) unlinkSync(dst);
          renameSync(src, dst);
        }
      }
      renameSync(filePath, backupPath(1));
    } catch { /* rotation problems must not break logging */ }
  }

  function write(level, msg) {
    let line;
    try {
      let secrets = [];
      try { secrets = getSecrets() || []; } catch { secrets = []; }
      const text = redact(msg, secrets).replace(/\r\n|\r|\n/g, " | ");
      line = `${new Date().toISOString()} ${level} ${text}`;
    } catch { return; }
    try {
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      const payload = `${line}\n`;
      rotateIfNeeded(Buffer.byteLength(payload, "utf8"));
      appendFileSync(filePath, payload, "utf8");
    } catch { /* swallow: logging must never break the plugin */ }
    if (echo) {
      try {
        if (level === "ERROR") console.error(line);
        else if (level === "WARN") console.warn(line);
        else console.log(line);
      } catch { /* ignore */ }
    }
  }

  return {
    info: (msg) => write("INFO", msg),
    warn: (msg) => write("WARN", msg),
    error: (msg) => write("ERROR", msg)
  };
}