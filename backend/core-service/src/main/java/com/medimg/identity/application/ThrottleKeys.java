package com.medimg.identity.application;

import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.util.HexFormat;
import java.util.Locale;
import java.util.UUID;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;

/**
 * Names of the throttle keys in the store. The username and the address are hashed (HMAC-SHA256 with
 * {@code app.security.throttle.key-secret}), so a key holds neither. With no secret the hash is plain SHA-256 and
 * core warns once at startup; a secret shorter than 32 bytes stops the startup. The secret is never logged.
 */
@Component
public class ThrottleKeys {

    static final int MIN_SECRET_BYTES = 32;
    private static final Logger log = LoggerFactory.getLogger(ThrottleKeys.class);

    private final byte[] secret;

    public ThrottleKeys(ThrottleProperties properties) {
        String configured = properties.keySecret();
        if (configured == null || configured.isBlank()) {
            this.secret = null;
            log.warn("THROTTLE_KEY_SECRET is not set: throttle keys use an unkeyed hash");
        } else {
            byte[] bytes = configured.getBytes(StandardCharsets.UTF_8);
            if (bytes.length < MIN_SECRET_BYTES) {
                throw new IllegalStateException("app.security.throttle.key-secret (THROTTLE_KEY_SECRET) must be at least "
                        + MIN_SECRET_BYTES + " bytes long");
            }
            this.secret = bytes;
        }
    }

    /** Trimmed and lower-cased, for counting only; the sign-in lookup itself is not changed by this. */
    public static String normalise(String username) {
        return username == null ? "" : username.strip().toLowerCase(Locale.ROOT);
    }

    public String accountAddress(String username, String bucket) {
        return key("login:acct-addr", normalise(username) + "\n" + bucket);
    }

    public String address(String bucket) {
        return key("login:addr", bucket);
    }

    public String account(String username) {
        return key("login:acct", normalise(username));
    }

    public String passwordChange(UUID userId) {
        return key("pwd", userId.toString());
    }

    private String key(String scope, String input) {
        byte[] data = (scope + "\n" + input).getBytes(StandardCharsets.UTF_8);
        try {
            byte[] digest;
            if (secret == null) {
                digest = MessageDigest.getInstance("SHA-256").digest(data);
            } else {
                Mac mac = Mac.getInstance("HmacSHA256");
                mac.init(new SecretKeySpec(secret, "HmacSHA256"));
                digest = mac.doFinal(data);
            }
            return "throttle:" + scope + ":" + HexFormat.of().formatHex(digest, 0, 16);
        } catch (GeneralSecurityException e) {
            throw new IllegalStateException("HmacSHA256 and SHA-256 are always available", e);
        }
    }
}
