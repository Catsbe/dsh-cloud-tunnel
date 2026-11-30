package com.deepseek.dshcloud;

import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.Key;
import java.security.KeyStore;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * 敏感字符串加密：AndroidKeyStore 中不可导出的 AES-256-GCM 密钥（别名固定），
 * 密文格式为 Base64(IV) + ":" + Base64(密文+认证标签)，存进 SharedPreferences。
 */
final class SecureStore {
    private static final String TAG = "SecureStore";
    private static final String KEYSTORE_PROVIDER = "AndroidKeyStore";
    private static final String KEY_ALIAS = "dsh_cloud_secrets_aes256_v1";
    private static final String TRANSFORMATION = "AES/GCM/NoPadding";
    private static final int GCM_TAG_BITS = 128;
    private static final int KEY_SIZE_BITS = 256;
    private static final String SEPARATOR = ":";

    private SecureStore() {
    }

    /** 加密失败时（例如密钥条目损坏）重建一次密钥再试。 */
    static synchronized String encrypt(String plain) throws GeneralSecurityException, IOException {
        try {
            return encryptOnce(plain);
        } catch (GeneralSecurityException first) {
            AppLog.w(TAG, "加密失败，重建 Keystore 密钥后重试", first);
            deleteKey();
            return encryptOnce(plain);
        }
    }

    /** 解密失败（密钥丢失、数据损坏）时抛出异常，由调用方清除对应值并引导用户重新配对/导入。 */
    static synchronized String decrypt(String stored) throws GeneralSecurityException, IOException {
        int idx = stored.indexOf(SEPARATOR);
        if (idx <= 0 || idx >= stored.length() - 1) {
            throw new GeneralSecurityException("密文格式无效");
        }
        byte[] iv;
        byte[] cipherText;
        try {
            iv = Base64.decode(stored.substring(0, idx), Base64.NO_WRAP);
            cipherText = Base64.decode(stored.substring(idx + 1), Base64.NO_WRAP);
        } catch (IllegalArgumentException e) {
            throw new GeneralSecurityException("密文不是有效的 Base64", e);
        }
        SecretKey key = getExistingKey();
        if (key == null) {
            throw new GeneralSecurityException("Keystore 中不存在解密密钥");
        }
        Cipher cipher = Cipher.getInstance(TRANSFORMATION);
        cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(GCM_TAG_BITS, iv));
        byte[] plain = cipher.doFinal(cipherText);
        return new String(plain, StandardCharsets.UTF_8);
    }

    private static String encryptOnce(String plain) throws GeneralSecurityException, IOException {
        Cipher cipher = Cipher.getInstance(TRANSFORMATION);
        // 不自行指定 IV：Keystore 密钥默认要求随机化加密，由 Cipher 生成 12 字节随机 IV
        cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey());
        byte[] iv = cipher.getIV();
        byte[] cipherText = cipher.doFinal(plain.getBytes(StandardCharsets.UTF_8));
        return Base64.encodeToString(iv, Base64.NO_WRAP) + SEPARATOR
                + Base64.encodeToString(cipherText, Base64.NO_WRAP);
    }

    private static KeyStore openKeyStore() throws GeneralSecurityException, IOException {
        KeyStore ks = KeyStore.getInstance(KEYSTORE_PROVIDER);
        ks.load(null);
        return ks;
    }

    private static SecretKey getExistingKey() throws GeneralSecurityException, IOException {
        Key key = openKeyStore().getKey(KEY_ALIAS, null);
        return (key instanceof SecretKey) ? (SecretKey) key : null;
    }

    private static SecretKey getOrCreateKey() throws GeneralSecurityException, IOException {
        SecretKey existing = getExistingKey();
        if (existing != null) return existing;
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE_PROVIDER);
        generator.init(new KeyGenParameterSpec.Builder(KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(KEY_SIZE_BITS)
                .build());
        SecretKey key = generator.generateKey();
        AppLog.i(TAG, "已在 AndroidKeyStore 生成新的 AES-256-GCM 密钥");
        return key;
    }

    private static void deleteKey() throws GeneralSecurityException, IOException {
        KeyStore ks = openKeyStore();
        if (ks.containsAlias(KEY_ALIAS)) {
            ks.deleteEntry(KEY_ALIAS);
            AppLog.w(TAG, "已删除旧的 Keystore 密钥条目");
        }
    }
}
