package com.medimg.workers.infrastructure;

import java.util.LinkedHashMap;
import java.util.Map;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.event.EventListener;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.springframework.transaction.event.TransactionPhase;
import org.springframework.transaction.event.TransactionalEventListener;

import com.medimg.workers.application.WorkerQueue;
import com.medimg.workers.application.WorkerSettingsChanged;
import com.medimg.workers.domain.QueueSettings;

import tools.jackson.databind.ObjectMapper;

/**
 * Mirrors the queue settings (the database is the truth) to the keys the workers read: {@code control:ai} and
 * {@code control:ingest}, with no expiry, as {@code {"paused":true,"threads":null,"minFreeMemoryBytes":null,"version":3}}.
 * <p>
 * The keys are written after a change commits, when the service is ready, and again every
 * {@code app.workers.control-republish-ms} (15 s by default). The repeat heals a Redis that lost its data or a
 * write that failed: a worker that keeps its last good value while a key is missing is told again within one
 * period. Accepted risk: a worker that starts fresh inside that window after a Redis data loss has no last value
 * and acts as "not paused" until the next write.
 */
@Component
class RedisControlPublisher {

    private static final Logger log = LoggerFactory.getLogger(RedisControlPublisher.class);

    private final QueueSettingsRepository repository;
    private final StringRedisTemplate redis;
    private final ObjectMapper json;

    RedisControlPublisher(QueueSettingsRepository repository, StringRedisTemplate redis, ObjectMapper json) {
        this.repository = repository;
        this.redis = redis;
        this.json = json;
    }

    @TransactionalEventListener(phase = TransactionPhase.AFTER_COMMIT)
    void onChanged(WorkerSettingsChanged event) {
        publish(event.queue());
    }

    @EventListener(ApplicationReadyEvent.class)
    void onReady() {
        publishAll();
    }

    @Scheduled(fixedDelayString = "${app.workers.control-republish-ms:15000}")
    void publishAll() {
        for (WorkerQueue queue : WorkerQueue.values()) {
            publish(queue);
        }
    }

    private void publish(WorkerQueue queue) {
        try {
            QueueSettings row = repository.findById(queue.name()).orElse(null);
            if (row == null) {
                return;
            }
            Map<String, Object> value = new LinkedHashMap<>();
            value.put("paused", row.isPaused());
            value.put("threads", row.getThreads());
            value.put("minFreeMemoryBytes", row.getMinFreeMemoryBytes());
            value.put("version", row.getVersion());
            redis.opsForValue().set("control:" + queue.name().toLowerCase(), json.writeValueAsString(value));
        } catch (RuntimeException e) {
            log.warn("Could not publish the control of the {} queue; the next run tries again", queue, e);
        }
    }
}
