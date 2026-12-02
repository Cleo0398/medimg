package com.medimg.workers.infrastructure;

import static org.assertj.core.api.Assertions.assertThatCode;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoMoreInteractions;
import static org.mockito.Mockito.when;

import java.time.Instant;
import java.util.Optional;
import java.util.UUID;

import org.junit.jupiter.api.Test;
import org.springframework.beans.BeanUtils;
import org.springframework.data.redis.RedisConnectionFailureException;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.ValueOperations;
import org.springframework.test.util.ReflectionTestUtils;

import com.medimg.workers.application.WorkerQueue;
import com.medimg.workers.application.WorkerSettingsChanged;
import com.medimg.workers.domain.QueueSettings;

import tools.jackson.databind.json.JsonMapper;

class RedisControlPublisherTest {

    private static final String AI_VALUE =
            "{\"paused\":true,\"threads\":null,\"minFreeMemoryBytes\":null,\"version\":3}";
    private static final String INGEST_VALUE =
            "{\"paused\":false,\"threads\":null,\"minFreeMemoryBytes\":null,\"version\":0}";

    private final QueueSettingsRepository repository = mock(QueueSettingsRepository.class);
    private final StringRedisTemplate redis = mock(StringRedisTemplate.class);
    @SuppressWarnings("unchecked")
    private final ValueOperations<String, String> ops = mock(ValueOperations.class);
    private final RedisControlPublisher publisher =
            new RedisControlPublisher(repository, redis, JsonMapper.builder().build());

    RedisControlPublisherTest() {
        when(redis.opsForValue()).thenReturn(ops);
        when(repository.findById("AI")).thenReturn(Optional.of(row("AI", true, 3)));
        when(repository.findById("INGEST")).thenReturn(Optional.of(row("INGEST", false, 0)));
    }

    @Test
    void aChangeWritesOnlyThatQueuesKeyWithoutExpiry() {
        publisher.onChanged(new WorkerSettingsChanged(WorkerQueue.AI));

        verify(ops).set("control:ai", AI_VALUE);
        verifyNoMoreInteractions(ops);
    }

    @Test
    void publishAllWritesBothKeys() {
        publisher.publishAll();

        verify(ops).set("control:ai", AI_VALUE);
        verify(ops).set("control:ingest", INGEST_VALUE);
        verifyNoMoreInteractions(ops);
    }

    @Test
    void aRedisFailureIsSwallowedAndTheOtherQueueStillGoesOut() {
        doThrow(new RedisConnectionFailureException("down")).when(ops).set(eq("control:ai"), anyString());

        assertThatCode(publisher::publishAll).doesNotThrowAnyException();

        verify(ops).set("control:ingest", INGEST_VALUE);
    }

    @Test
    void aMissingRowWritesNothing() {
        when(repository.findById("AI")).thenReturn(Optional.empty());

        publisher.onChanged(new WorkerSettingsChanged(WorkerQueue.AI));

        verify(ops, never()).set(anyString(), any());
    }

    private static QueueSettings row(String queue, boolean paused, long version) {
        QueueSettings row = BeanUtils.instantiateClass(QueueSettings.class);
        ReflectionTestUtils.setField(row, "queue", queue);
        ReflectionTestUtils.setField(row, "paused", paused);
        ReflectionTestUtils.setField(row, "version", version);
        ReflectionTestUtils.setField(row, "updatedAt", Instant.parse("2026-12-02T10:00:00Z"));
        ReflectionTestUtils.setField(row, "pausedBy", paused ? UUID.randomUUID() : null);
        return row;
    }
}
