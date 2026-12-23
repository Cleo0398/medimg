package com.medimg.identity.domain;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.UUID;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.EnumType;
import jakarta.persistence.Enumerated;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import lombok.AccessLevel;
import lombok.Getter;
import lombok.NoArgsConstructor;

/**
 * Only the SHA-256 hash of the opaque refresh token is stored, so a DB leak does not leak usable tokens. The id of the
 * token is the session id ({@code sid} claim) of the access token issued with it.
 */
@Entity
@Table(name = "refresh_token")
@Getter
@NoArgsConstructor(access = AccessLevel.PROTECTED)
public class RefreshToken {

    /**
     * Why a token was revoked. Only a {@link #ROTATED} token presented again means that it was stolen; the others are
     * simply refused.
     */
    public enum RevokedReason { ROTATED, LOGOUT, REUSE_DETECTED, LOCKED, PASSWORD_RESET, PASSWORD_CHANGED }

    @Id
    private UUID id;

    @Column(name = "user_id", nullable = false)
    private UUID userId;

    @Column(name = "token_hash", nullable = false, unique = true, columnDefinition = "bpchar(64)")
    private String tokenHash;

    @Column(name = "expires_at", nullable = false)
    private Instant expiresAt;

    @Column(name = "revoked_at")
    private Instant revokedAt;

    @Enumerated(EnumType.STRING)
    @Column(name = "revoked_reason")
    private RevokedReason revokedReason;

    @Column(name = "created_at", nullable = false)
    private Instant createdAt;

    /** Hash of the one-time secret that lets the client of a rotation recover its successor; null if none was sent. */
    @Column(name = "recovery_hash", columnDefinition = "bpchar(64)")
    private String recoveryHash;

    /** The token this one was rotated into, while that is the one the client may still be missing. */
    @Column(name = "replaced_by")
    private UUID replacedBy;

    public RefreshToken(UUID userId, String tokenHash, Instant expiresAt, Instant now) {
        this.id = UUID.randomUUID();
        this.userId = userId;
        this.tokenHash = tokenHash;
        this.expiresAt = expiresAt;
        this.createdAt = now;
    }

    public boolean isRevoked() {
        return revokedAt != null;
    }

    /**
     * True if the token was already exchanged for a new one, so that presenting it again is a replay. Tokens revoked
     * before the reason was recorded count as rotated.
     */
    public boolean wasRotated() {
        return revokedAt != null && (revokedReason == null || revokedReason == RevokedReason.ROTATED);
    }

    public boolean isExpired(Instant now) {
        return !expiresAt.isAfter(now);
    }

    public void revoke(Instant at, RevokedReason reason) {
        if (revokedAt == null) {
            revokedAt = at;
            revokedReason = reason;
        }
    }

    /** Exchanges this token for {@code successor}; {@code recoveryHash} is kept so that a lost answer can be recovered. */
    public void rotate(Instant at, UUID successor, String recoveryHash) {
        revoke(at, RevokedReason.ROTATED);
        this.replacedBy = successor;
        this.recoveryHash = recoveryHash;
    }

    /**
     * True if this token was rotated at most {@code window} ago and the hash it was rotated (or last recovered) with
     * is one of {@code secretHashes}. Every hash is compared, with no early exit and byte by byte in constant time, so
     * that the time depends on the number of hashes only, never on which one matched.
     */
    public boolean canRecover(List<String> secretHashes, Instant now, Duration window) {
        if (!wasRotated() || replacedBy == null || recoveryHash == null || secretHashes == null
                || !revokedAt.plus(window).isAfter(now)) {
            return false;
        }
        byte[] armed = recoveryHash.getBytes(StandardCharsets.UTF_8);
        boolean matched = false;
        for (String hash : secretHashes) {
            matched |= MessageDigest.isEqual(armed, hash.getBytes(StandardCharsets.UTF_8));
        }
        return matched;
    }

    /** The lost successor was replaced by {@code successor}; only the holder of the secret behind {@code nextRecoveryHash} may recover again. */
    public void recoveredInto(UUID successor, String nextRecoveryHash) {
        this.replacedBy = successor;
        this.recoveryHash = nextRecoveryHash;
    }
}
