package com.medimg.prediction.infrastructure;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import java.time.Duration;
import java.util.UUID;

import org.junit.jupiter.api.Test;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.ValueOperations;

class RedisJobQueueAdapterTest {

    private final StringRedisTemplate redis = mock(StringRedisTemplate.class);
    @SuppressWarnings("unchecked")
    private final ValueOperations<String, String> values = mock(ValueOperations.class);
    private final RedisJobQueueAdapter adapter = new RedisJobQueueAdapter(redis);
    private final UUID jobId = UUID.randomUUID();

    @Test
    void theCancelFlagBelongsToOneAttemptAndLastsADay() {
        when(redis.opsForValue()).thenReturn(values);

        adapter.markCancelled(jobId, 2);

        verify(values).set("ai:job:" + jobId + ":2:cancelled", "1", Duration.ofDays(1));
    }

    @Test
    void aJobIsHeldWhenTheMarkerOfItsAttemptExists() {
        when(redis.hasKey("ai:job:" + jobId + ":2:held")).thenReturn(true);

        assertThat(adapter.isHeldForMemory(jobId, 2)).isTrue();
        assertThat(adapter.isHeldForMemory(jobId, 1)).isFalse();
    }
}
