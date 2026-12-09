package com.medimg.identity.application;

import java.time.Duration;

import org.springframework.boot.context.properties.ConfigurationProperties;

/**
 * Sign-in and password-change throttling ({@code app.security.throttle}). A counter blocks after {@code limit}
 * failures within {@code window}, for {@code block}. Defaults live in {@code application.yml}.
 *
 * @param keySecret key of the hash that turns usernames and addresses into Redis keys; empty means an unkeyed hash
 *                  (a deploy must set it). Never logged: {@link #toString()} masks it.
 */
@ConfigurationProperties("app.security.throttle")
public record ThrottleProperties(
        Limit accountAddress,
        Limit address,
        Limit account,
        Limit passwordChange,
        String keySecret,
        Duration redisTimeout,
        Duration probeInterval,
        int memoryMaxKeys) {

    public ThrottleProperties {
        if (accountAddress == null || address == null || account == null || passwordChange == null) {
            throw new IllegalArgumentException("app.security.throttle: every counter needs limit, window and block");
        }
        requirePositive(redisTimeout, "redis-timeout");
        requirePositive(probeInterval, "probe-interval");
        if (memoryMaxKeys < 1) {
            throw new IllegalArgumentException("app.security.throttle.memory-max-keys must be at least 1");
        }
    }

    /** One counter: {@code limit} failures within {@code window} start a block of {@code block}. */
    public record Limit(int limit, Duration window, Duration block) {
        public Limit {
            if (limit < 1) {
                throw new IllegalArgumentException("app.security.throttle: limit must be at least 1");
            }
            requirePositive(window, "window");
            requirePositive(block, "block");
        }
    }

    private static void requirePositive(Duration value, String name) {
        if (value == null || value.isZero() || value.isNegative()) {
            throw new IllegalArgumentException("app.security.throttle: " + name + " must be a positive duration");
        }
    }

    @Override
    public String toString() {
        return "ThrottleProperties[accountAddress=" + accountAddress + ", address=" + address + ", account=" + account
                + ", passwordChange=" + passwordChange + ", keySecret=" + (keySecret == null || keySecret.isBlank()
                        ? "<unset>" : "<masked>")
                + ", redisTimeout=" + redisTimeout + ", probeInterval=" + probeInterval
                + ", memoryMaxKeys=" + memoryMaxKeys + "]";
    }
}
