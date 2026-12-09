package com.medimg.identity.infrastructure;

import static org.assertj.core.api.Assertions.assertThat;

import java.time.Duration;
import java.util.List;
import java.util.Set;
import java.util.UUID;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.data.redis.connection.RedisStandaloneConfiguration;
import org.springframework.data.redis.connection.lettuce.LettuceConnectionFactory;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.testcontainers.containers.GenericContainer;
import org.testcontainers.junit.jupiter.Container;
import org.testcontainers.junit.jupiter.Testcontainers;

import com.medimg.identity.application.AttemptStore;
import com.medimg.identity.application.AttemptStore.Admitted;
import com.medimg.identity.application.AttemptStore.Blocked;
import com.medimg.identity.application.AttemptStore.Counter;
import com.medimg.identity.application.AttemptStoreContract;
import com.medimg.identity.application.ThrottleKeys;
import com.medimg.identity.application.ThrottleProperties;

/** The store contract against a real Redis, plus what only Redis can show: key expiry and a second store ("restart"). */
@Testcontainers
class RedisAttemptStoreIT extends AttemptStoreContract {

    @Container
    @SuppressWarnings("resource")
    static final GenericContainer<?> REDIS = new GenericContainer<>("redis:7-alpine").withExposedPorts(6379);

    private RedisAttemptStore store;
    private LettuceConnectionFactory inspectFactory;
    private StringRedisTemplate inspect;

    private static RedisStandaloneConfiguration connection() {
        return new RedisStandaloneConfiguration(REDIS.getHost(), REDIS.getMappedPort(6379));
    }

    @BeforeEach
    void setUp() {
        store = new RedisAttemptStore(connection(), false, Duration.ofSeconds(2));
        inspectFactory = new LettuceConnectionFactory(connection());
        inspectFactory.afterPropertiesSet();
        inspectFactory.start();
        inspect = new StringRedisTemplate(inspectFactory);
        inspect.getRequiredConnectionFactory().getConnection().serverCommands().flushAll();
    }

    @AfterEach
    void tearDown() {
        store.destroy();
        inspectFactory.destroy();
    }

    @Override
    protected AttemptStore store() {
        return store;
    }

    @Test
    void everyKeyExpiresWithinItsWindowOrBlockAndHoldsNoUsernameOrAddress() {
        ThrottleProperties.Limit limit = new ThrottleProperties.Limit(2, FIFTEEN, FIFTEEN);
        ThrottleProperties props = new ThrottleProperties(limit, limit, limit, limit, "", Duration.ofMillis(500),
                Duration.ofSeconds(5), 100);
        ThrottleKeys keys = new ThrottleKeys(props);
        String username = "dr-" + UUID.randomUUID();
        String address = "203.0.113.77";
        List<Counter> counters = List.of(
                new Counter("ACCOUNT_ADDRESS", keys.accountAddress(username, address), 2, FIFTEEN, FIFTEEN),
                new Counter("ADDRESS", keys.address(address), 3, FIFTEEN, FIFTEEN),
                new Counter("ACCOUNT", keys.account(username), 3, FIFTEEN, FIFTEEN));
        for (int i = 0; i < 2; i++) {
            String id = UUID.randomUUID().toString();
            store.admit(counters, id, now);
            store.fail(counters, id, now);
        }

        Set<String> found = inspect.keys("throttle:*");
        assertThat(found).isNotEmpty();
        for (String key : found) {
            Long ttl = inspect.getExpire(key, java.util.concurrent.TimeUnit.MILLISECONDS);
            assertThat(ttl).as("TTL of %s", key).isPositive().isLessThanOrEqualTo(FIFTEEN.toMillis());
            assertThat(key).doesNotContain(username).doesNotContain(address);
        }
        for (String key : found) {
            if (inspect.type(key).code().equals("zset")) {
                assertThat(inspect.opsForZSet().range(key, 0, -1))
                        .allSatisfy(member -> assertThat(member).doesNotContain(username).doesNotContain(address));
            } else {
                assertThat(inspect.opsForValue().get(key)).matches("\\d+");
            }
        }
    }

    @Test
    void aSecondStoreOnTheSameRedisSeesTheBlockWithTheRemainingTime() {
        Counter c = counter("ACCOUNT_ADDRESS", "restart", 2, FIFTEEN);
        for (int i = 0; i < 2; i++) {
            String id = UUID.randomUUID().toString();
            store.admit(List.of(c), id, now);
            store.fail(List.of(c), id, now);
        }
        RedisAttemptStore restarted = new RedisAttemptStore(connection(), false, Duration.ofSeconds(2));
        try {
            assertThat(restarted.admit(List.of(c), "x", now.plus(Duration.ofMinutes(5))))
                    .isEqualTo(new Blocked(Duration.ofMinutes(10)));
            assertThat(restarted.admit(List.of(c), "y", now.plus(FIFTEEN))).isInstanceOf(Admitted.class);
        } finally {
            restarted.destroy();
        }
    }
}
