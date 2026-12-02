package com.medimg.workers.infrastructure;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatCode;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyList;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoMoreInteractions;
import static org.mockito.Mockito.when;

import java.time.Instant;
import java.util.List;
import java.util.Optional;
import java.util.UUID;

import org.junit.jupiter.api.Test;
import org.springframework.beans.BeanUtils;
import org.springframework.data.redis.RedisConnectionFailureException;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.script.RedisScript;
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
    private final RedisControlPublisher publisher =
            new RedisControlPublisher(repository, redis, JsonMapper.builder().build());

    RedisControlPublisherTest() {
        when(repository.findById("AI")).thenReturn(Optional.of(row("AI", true, 3)));
        when(repository.findById("INGEST")).thenReturn(Optional.of(row("INGEST", false, 0)));
    }

    @Test
    void aChangeWritesOnlyThatQueuesKeyWithoutExpiry() {
        publisher.onChanged(new WorkerSettingsChanged(WorkerQueue.AI));

        verify(redis).execute(RedisControlPublisher.WRITE_IF_NOT_OLDER, List.of("control:ai"), AI_VALUE, "3");
        verifyNoMoreInteractions(redis);
    }

    @Test
    void theScriptKeepsANewerStoredVersionAndOtherwiseWrites() {
        String script = ((org.springframework.data.redis.core.script.DefaultRedisScript<Long>)
                RedisControlPublisher.WRITE_IF_NOT_OLDER).getScriptAsString();

        assertThat(script).contains("tonumber(d.version) > tonumber(ARGV[2])").contains("return 0")
                .contains("redis.call('SET', KEYS[1], ARGV[1])");
    }

    @Test
    void publishAllWritesBothKeys() {
        publisher.publishAll();

        verify(redis).execute(RedisControlPublisher.WRITE_IF_NOT_OLDER, List.of("control:ai"), AI_VALUE, "3");
        verify(redis).execute(RedisControlPublisher.WRITE_IF_NOT_OLDER, List.of("control:ingest"), INGEST_VALUE, "0");
        verifyNoMoreInteractions(redis);
    }

    @Test
    void aRedisFailureIsSwallowedAndTheOtherQueueStillGoesOut() {
        doThrow(new RedisConnectionFailureException("down")).when(redis)
                .execute(any(RedisScript.class), eq(List.of("control:ai")), any(Object[].class));

        assertThatCode(publisher::publishAll).doesNotThrowAnyException();

        verify(redis).execute(RedisControlPublisher.WRITE_IF_NOT_OLDER, List.of("control:ingest"), INGEST_VALUE, "0");
    }

    @Test
    void aMissingRowWritesNothing() {
        when(repository.findById("AI")).thenReturn(Optional.empty());

        publisher.onChanged(new WorkerSettingsChanged(WorkerQueue.AI));

        verify(redis, never()).execute(any(RedisScript.class), anyList(), any(Object[].class));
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
