package com.medimg.shared.security;

import java.time.Duration;

import org.springframework.boot.context.properties.ConfigurationProperties;

@ConfigurationProperties("app.security.jwt")
public record JwtProperties(
        String issuer,
        Duration accessTokenTtl,
        Duration refreshTokenTtl,
        String privateKeyLocation,
        String publicKeyLocation,
        Duration refreshRecoveryWindow) {

    /** How long after a rotation its client may still recover the successor it never received. */
    private static final Duration DEFAULT_RECOVERY_WINDOW = Duration.ofMinutes(2);

    public JwtProperties {
        if (refreshRecoveryWindow == null) {
            refreshRecoveryWindow = DEFAULT_RECOVERY_WINDOW;
        }
    }
}
