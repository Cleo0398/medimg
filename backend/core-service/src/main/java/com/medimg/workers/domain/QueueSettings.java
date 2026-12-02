package com.medimg.workers.domain;

import java.time.Instant;
import java.util.UUID;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import jakarta.persistence.Version;
import lombok.AccessLevel;
import lombok.Getter;
import lombok.NoArgsConstructor;

/** Settings of one worker queue (code {@code AI} or {@code INGEST}); the rows are created by the migration. */
@Entity
@Table(name = "worker_queue_settings")
@Getter
@NoArgsConstructor(access = AccessLevel.PROTECTED)
public class QueueSettings {

    @Id
    private String queue;

    @Column(nullable = false)
    private boolean paused;

    @Column(name = "paused_at")
    private Instant pausedAt;

    @Column(name = "paused_by")
    private UUID pausedBy;

    @Column(name = "resumed_at")
    private Instant resumedAt;

    private Integer threads;

    @Column(name = "min_free_memory_bytes")
    private Long minFreeMemoryBytes;

    @Version
    private long version;

    @Column(name = "updated_at", nullable = false)
    private Instant updatedAt;

    @Column(name = "updated_by")
    private UUID updatedBy;

    public void pause(UUID by, Instant now) {
        paused = true;
        pausedAt = now;
        pausedBy = by;
        touch(by, now);
    }

    public void resume(UUID by, Instant now) {
        paused = false;
        pausedAt = null;
        pausedBy = null;
        resumedAt = now;
        touch(by, now);
    }

    /** Minimum free machine memory (bytes) before a worker starts a CT job; null turns the guard off. */
    public void setMinFreeMemoryBytes(Long value, UUID by, Instant now) {
        minFreeMemoryBytes = value;
        touch(by, now);
    }

    /** Threads a worker uses per job (1 to 64); null means all the cores the worker has. */
    public void setThreads(Integer value, UUID by, Instant now) {
        threads = value;
        touch(by, now);
    }

    private void touch(UUID by, Instant now) {
        updatedAt = now;
        updatedBy = by;
    }
}
