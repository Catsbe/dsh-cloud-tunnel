package com.deepseek.dshcloud;

import android.content.Context;
import android.net.Uri;
import android.net.http.SslCertificate;
import android.os.Build;
import android.os.Bundle;
import android.security.KeyChain;
import android.security.KeyChainException;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.Socket;
import java.security.GeneralSecurityException;
import java.security.Key;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.Principal;
import java.security.PrivateKey;
import java.security.cert.Certificate;
import java.security.cert.CertificateEncodingException;
import java.security.cert.CertificateException;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Enumeration;
import java.util.List;
import java.util.Locale;

import javax.net.ssl.HostnameVerifier;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.KeyManager;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLEngine;
import javax.net.ssl.SSLPeerUnverifiedException;
import javax.net.ssl.SSLSession;
import javax.net.ssl.TrustManager;
import javax.net.ssl.TrustManagerFactory;
import javax.net.ssl.X509ExtendedKeyManager;
import javax.net.ssl.X509TrustManager;

/**
 * 客户端证书（.p12 / 系统 KeyChain）与服务端证书指纹：
 * - .p12 文件保存在应用私有目录，读取上限 5MB；
 * - 只给 wanUrl 主机的 HTTPS 连接提供客户端证书；
 * - 服务端证书：系统信任或叶子证书 SHA-256 等于已固定指纹即放行，其余一律拒绝。
 */
final class ClientCertManager {
    private static final String TAG = "Cert";
    private static final String P12_FILENAME = "client_cert.p12";
    private static final String CLIENT_ALIAS = "dsh-client";

    static final class CertIdentity {
        PrivateKey privateKey;
        X509Certificate[] chain;
        String subjectCn = "";
        String validUntil = "";
        String modeLabel = "";

        boolean isValid() {
            return privateKey != null && chain != null && chain.length > 0;
        }

        String summary() {
            String cn = subjectCn.isEmpty() ? "未知主体" : subjectCn;
            return modeLabel + ": " + cn + (validUntil.isEmpty() ? "" : (" (有效期至 " + validUntil + ")"));
        }
    }

    /** 一次 HTTPS 连接中观察到的服务端证书问题，供上层弹首次信任框或给出准确提示。 */
    static final class TlsObservation {
        /** 服务端证书不受系统信任（或主机名不匹配）且尚未固定指纹时，记录叶子证书指纹。 */
        volatile String untrustedLeafSha256 = "";
        /** 已固定指纹，但服务端证书既不受系统信任又与固定指纹不一致时，记录实际收到的指纹。 */
        volatile String pinMismatchLeafSha256 = "";
    }

    /** 写入只在 synchronized 方法内；读取可无锁（菜单展示）。 */
    private static volatile CertIdentity cached;
    private static String cachedSignature = "";
    private static volatile String lastError = "";

    private ClientCertManager() {
    }

    // ---------------- 客户端证书 ----------------

    /** 读取当前配置对应的客户端证书（带缓存）。系统证书模式会访问 KeyChain，必须在后台线程调用。 */
    static synchronized CertIdentity getIdentity(Context ctx, TunnelConfig cfg) {
        Context app = ctx.getApplicationContext();
        String sig = signatureOf(app, cfg);
        CertIdentity current = cached;
        if (current != null && sig.equals(cachedSignature)) return current;
        CertIdentity id = loadIdentity(app, cfg);
        cached = id;
        cachedSignature = id != null ? sig : "";
        return id;
    }

    /** 仅取缓存，不加锁、不做 I/O，可在主线程调用（用于菜单展示）。 */
    static CertIdentity getCachedIdentity() {
        return cached;
    }

    /** 不加锁：缓存命中还要求「证书模式/别名/文件/密码」签名一致，过期条目不会被误用。 */
    static void invalidate() {
        cached = null;
    }

    static String getLastError() {
        return lastError;
    }

    static boolean hasStoredP12(Context ctx) {
        File f = p12File(ctx);
        return f.isFile() && f.length() > 0;
    }

    private static File p12File(Context ctx) {
        return new File(ctx.getApplicationContext().getFilesDir(), P12_FILENAME);
    }

    private static String signatureOf(Context ctx, TunnelConfig cfg) {
        if (cfg == null) return "";
        File f = p12File(ctx);
        return cfg.certMode + "|" + TunnelConfig.nonNull(cfg.systemCertAlias) + "|" + f.lastModified()
                + "|" + f.length() + "|" + TunnelConfig.nonNull(cfg.p12Password).hashCode();
    }

    private static CertIdentity loadIdentity(Context ctx, TunnelConfig cfg) {
        if (cfg == null || TunnelConfig.CERT_NONE.equals(cfg.certMode)) {
            lastError = "";
            return null;
        }
        if (TunnelConfig.CERT_P12.equals(cfg.certMode)) {
            File f = p12File(ctx);
            if (!f.isFile() || f.length() == 0) {
                lastError = "未找到已导入的 .p12 证书文件，请重新导入";
                AppLog.w(TAG, lastError);
                return null;
            }
            try (FileInputStream fis = new FileInputStream(f)) {
                CertIdentity id = parseP12(readAllBytes(fis, AppConstants.MAX_P12_BYTES), cfg.p12Password);
                lastError = "";
                return id;
            } catch (Exception e) {
                lastError = translateP12Error(e);
                AppLog.w(TAG, "加载 .p12 证书失败: " + lastError, e);
                return null;
            }
        }
        if (TunnelConfig.CERT_SYSTEM.equals(cfg.certMode)) {
            String alias = TunnelConfig.nonNull(cfg.systemCertAlias).trim();
            if (alias.isEmpty()) {
                lastError = "尚未选择系统证书";
                AppLog.w(TAG, lastError);
                return null;
            }
            try {
                PrivateKey pk = KeyChain.getPrivateKey(ctx, alias);
                X509Certificate[] chain = KeyChain.getCertificateChain(ctx, alias);
                if (pk == null || chain == null || chain.length == 0) {
                    lastError = "系统证书不可用或未授权，请重新选择";
                    AppLog.w(TAG, lastError + " alias=" + alias);
                    return null;
                }
                CertIdentity id = new CertIdentity();
                id.privateKey = pk;
                id.chain = chain;
                id.subjectCn = extractCommonName(chain[0]);
                id.validUntil = formatDate(chain[0]);
                id.modeLabel = "系统证书 [" + alias + "]";
                lastError = "";
                return id;
            } catch (KeyChainException e) {
                lastError = "读取系统证书失败: " + e.getMessage();
                AppLog.w(TAG, lastError, e);
                return null;
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                lastError = "读取系统证书被中断";
                AppLog.w(TAG, lastError, e);
                return null;
            } catch (RuntimeException e) {
                lastError = "读取系统证书失败: " + e.getMessage();
                AppLog.w(TAG, lastError, e);
                return null;
            }
        }
        lastError = "未知的证书模式: " + cfg.certMode;
        AppLog.w(TAG, lastError);
        return null;
    }

    /** 从 SAF 选择的文件导入 .p12：先用密码解析校验，成功后写入应用私有目录（先写临时文件再原子替换）。 */
    static CertIdentity importP12(Context ctx, Uri uri, String password) throws IOException {
        byte[] data;
        try (InputStream is = ctx.getContentResolver().openInputStream(uri)) {
            if (is == null) throw new IOException("无法打开所选文件");
            data = readAllBytes(is, AppConstants.MAX_P12_BYTES);
        }
        CertIdentity id;
        try {
            id = parseP12(data, password);
        } catch (Exception e) {
            AppLog.w(TAG, "解析所选 .p12 失败: " + e);
            throw new IllegalArgumentException(translateP12Error(e));
        }
        File target = p12File(ctx);
        File tmp = new File(target.getParentFile(), P12_FILENAME + ".tmp");
        try (FileOutputStream fos = new FileOutputStream(tmp)) {
            fos.write(data);
            fos.getFD().sync();
        }
        if (!tmp.renameTo(target)) {
            throw new IOException("保存证书文件失败");
        }
        invalidate();
        AppLog.i(TAG, "已导入 .p12 证书: " + id.summary());
        return id;
    }

    private static CertIdentity parseP12(byte[] data, String password) throws GeneralSecurityException, IOException {
        char[] passChars = password == null ? new char[0] : password.toCharArray();
        KeyStore ks = KeyStore.getInstance("PKCS12");
        ks.load(new ByteArrayInputStream(data), passChars);
        Enumeration<String> aliases = ks.aliases();
        while (aliases.hasMoreElements()) {
            String alias = aliases.nextElement();
            if (!ks.isKeyEntry(alias)) continue;
            Key key = ks.getKey(alias, passChars);
            if (!(key instanceof PrivateKey)) continue;
            Certificate[] rawChain = ks.getCertificateChain(alias);
            if (rawChain == null || rawChain.length == 0) {
                Certificate single = ks.getCertificate(alias);
                if (single != null) rawChain = new Certificate[]{single};
            }
            if (rawChain == null) continue;
            List<X509Certificate> xList = new ArrayList<>();
            for (Certificate c : rawChain) {
                if (c instanceof X509Certificate) xList.add((X509Certificate) c);
            }
            if (xList.isEmpty()) continue;
            CertIdentity id = new CertIdentity();
            id.privateKey = (PrivateKey) key;
            id.chain = xList.toArray(new X509Certificate[0]);
            id.subjectCn = extractCommonName(id.chain[0]);
            id.validUntil = formatDate(id.chain[0]);
            id.modeLabel = "内置 .p12";
            return id;
        }
        throw new GeneralSecurityException("该 .p12 文件中不包含有效的私钥与客户端证书");
    }

    private static String translateP12Error(Exception e) {
        String msg = e.getMessage() == null ? "" : e.getMessage().toLowerCase(Locale.US);
        if (msg.contains("mac") || msg.contains("password") || msg.contains("unrecoverable") || msg.contains("pad block")) {
            return "证书密码错误，请核对后重试";
        }
        return "解析 .p12 证书失败: " + (e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage());
    }

    // ---------------- 公网 HTTPS 连接 ----------------

    /**
     * 为连到 wanUrl 主机的 HttpsURLConnection 配置：客户端证书 + 「系统信任或固定指纹」的 TrustManager
     * + 只认 wanUrl 主机的 HostnameVerifier（无 SAN 的自签证书靠固定指纹放行）。
     */
    static void configureWanConnection(Context ctx, HttpsURLConnection conn, TunnelConfig cfg,
                                       TlsObservation observation) throws GeneralSecurityException {
        String pinned = normalizeFingerprint(cfg.pinnedSha256);
        TlsObservation obs = observation != null ? observation : new TlsObservation();
        SSLContext sslContext = SSLContext.getInstance("TLS");
        sslContext.init(buildKeyManagers(getIdentity(ctx, cfg)), new TrustManager[]{buildTrustManager(pinned, obs)}, null);
        conn.setSSLSocketFactory(sslContext.getSocketFactory());
        conn.setHostnameVerifier(buildHostnameVerifier(cfg.getWanHost(), pinned, obs));
    }

    private static KeyManager[] buildKeyManagers(final CertIdentity id) {
        if (id == null || !id.isValid()) return null;
        return new KeyManager[]{new X509ExtendedKeyManager() {
            @Override
            public String[] getClientAliases(String keyType, Principal[] issuers) {
                return new String[]{CLIENT_ALIAS};
            }

            @Override
            public String chooseClientAlias(String[] keyTypes, Principal[] issuers, Socket socket) {
                return CLIENT_ALIAS;
            }

            @Override
            public String chooseEngineClientAlias(String[] keyTypes, Principal[] issuers, SSLEngine engine) {
                return CLIENT_ALIAS;
            }

            @Override
            public String[] getServerAliases(String keyType, Principal[] issuers) {
                return null;
            }

            @Override
            public String chooseServerAlias(String keyType, Principal[] issuers, Socket socket) {
                return null;
            }

            @Override
            public X509Certificate[] getCertificateChain(String alias) {
                return id.chain;
            }

            @Override
            public PrivateKey getPrivateKey(String alias) {
                return id.privateKey;
            }
        }};
    }

    private static X509TrustManager buildTrustManager(final String pinned, final TlsObservation obs)
            throws GeneralSecurityException {
        TrustManagerFactory tmf = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
        tmf.init((KeyStore) null);
        final X509TrustManager system = findX509TrustManager(tmf.getTrustManagers());
        return new X509TrustManager() {
            @Override
            public void checkClientTrusted(X509Certificate[] chain, String authType) throws CertificateException {
                throw new CertificateException("客户端模式下不校验对端客户端证书");
            }

            @Override
            public void checkServerTrusted(X509Certificate[] chain, String authType) throws CertificateException {
                if (chain == null || chain.length == 0) {
                    throw new CertificateException("服务端没有提供证书");
                }
                String leaf = sha256Hex(chain[0]);
                if (!pinned.isEmpty() && pinned.equals(leaf)) return;
                CertificateException systemError = null;
                if (system != null) {
                    try {
                        system.checkServerTrusted(chain, authType);
                        return;
                    } catch (CertificateException e) {
                        systemError = e;
                    }
                }
                if (pinned.isEmpty()) {
                    obs.untrustedLeafSha256 = leaf;
                    throw new CertificateException("服务端证书不受系统信任，且尚未固定指纹", systemError);
                }
                obs.pinMismatchLeafSha256 = leaf;
                throw new CertificateException("服务端证书与已固定的指纹不一致", systemError);
            }

            @Override
            public X509Certificate[] getAcceptedIssuers() {
                return system != null ? system.getAcceptedIssuers() : new X509Certificate[0];
            }
        };
    }

    private static HostnameVerifier buildHostnameVerifier(final String wanHost, final String pinned,
                                                          final TlsObservation obs) {
        final HostnameVerifier systemVerifier = HttpsURLConnection.getDefaultHostnameVerifier();
        return (hostname, session) -> {
            if (hostname == null || wanHost.isEmpty() || !hostname.equalsIgnoreCase(wanHost)) {
                AppLog.w(TAG, "拒绝非公网主机的 HTTPS 会话: " + hostname);
                return false;
            }
            String leaf = peerLeafSha256(session);
            if (!pinned.isEmpty() && pinned.equals(leaf)) return true;
            if (systemVerifier.verify(hostname, session)) return true;
            if (pinned.isEmpty()) {
                if (!leaf.isEmpty()) obs.untrustedLeafSha256 = leaf;
            } else {
                obs.pinMismatchLeafSha256 = leaf;
            }
            AppLog.w(TAG, "服务端证书与主机名 " + hostname + " 不匹配，且不符合固定指纹");
            return false;
        };
    }

    private static X509TrustManager findX509TrustManager(TrustManager[] managers) {
        if (managers == null) return null;
        for (TrustManager tm : managers) {
            if (tm instanceof X509TrustManager) return (X509TrustManager) tm;
        }
        return null;
    }

    // ---------------- 指纹工具 ----------------

    static String normalizeFingerprint(String fp) {
        return fp == null ? "" : fp.trim().toUpperCase(Locale.US);
    }

    /** WebView SslError 里的证书 → SHA-256 指纹（大写冒号分隔），失败返回空串。 */
    static String sha256Of(SslCertificate sslCert) {
        X509Certificate x509 = toX509(sslCert);
        return x509 == null ? "" : sha256Hex(x509);
    }

    private static X509Certificate toX509(SslCertificate sslCert) {
        if (sslCert == null) return null;
        if (Build.VERSION.SDK_INT >= 29) {
            X509Certificate c = sslCert.getX509Certificate();
            if (c != null) return c;
        }
        try {
            Bundle b = SslCertificate.saveState(sslCert);
            byte[] bytes = b != null ? b.getByteArray("x509-certificate") : null;
            if (bytes != null && bytes.length > 0) {
                CertificateFactory cf = CertificateFactory.getInstance("X.509");
                return (X509Certificate) cf.generateCertificate(new ByteArrayInputStream(bytes));
            }
            AppLog.w(TAG, "SslCertificate 中没有原始证书数据");
        } catch (CertificateException | ClassCastException e) {
            AppLog.w(TAG, "解析 WebView 服务端证书失败", e);
        }
        return null;
    }

    private static String peerLeafSha256(SSLSession session) {
        try {
            Certificate[] certs = session.getPeerCertificates();
            if (certs != null && certs.length > 0 && certs[0] instanceof X509Certificate) {
                return sha256Hex((X509Certificate) certs[0]);
            }
        } catch (SSLPeerUnverifiedException e) {
            AppLog.w(TAG, "读取对端证书失败", e);
        }
        return "";
    }

    static String sha256Hex(X509Certificate cert) {
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(cert.getEncoded());
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < digest.length; i++) {
                if (i > 0) sb.append(':');
                sb.append(String.format(Locale.US, "%02X", digest[i] & 0xFF));
            }
            return sb.toString();
        } catch (CertificateEncodingException | NoSuchAlgorithmException e) {
            AppLog.w(TAG, "计算证书指纹失败", e);
            return "";
        }
    }

    private static String extractCommonName(X509Certificate cert) {
        if (cert == null) return "";
        String dn = cert.getSubjectX500Principal().getName();
        for (String part : dn.split(",")) {
            String trimmed = part.trim();
            if (trimmed.startsWith("CN=")) return trimmed.substring(3);
        }
        return dn;
    }

    private static String formatDate(X509Certificate cert) {
        if (cert == null || cert.getNotAfter() == null) return "";
        return new SimpleDateFormat("yyyy-MM-dd", Locale.US).format(cert.getNotAfter());
    }

    private static byte[] readAllBytes(InputStream is, int maxBytes) throws IOException {
        ByteArrayOutputStream baos = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int total = 0;
        int n;
        while ((n = is.read(buf)) != -1) {
            total += n;
            if (total > maxBytes) {
                throw new IOException("文件过大（超过 " + (maxBytes / 1024 / 1024) + "MB 上限）");
            }
            baos.write(buf, 0, n);
        }
        return baos.toByteArray();
    }
}
