package com.medimg.workers.application;

import java.time.Clock;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.UUID;
import java.util.stream.Stream;

import org.springframework.context.ApplicationEventPublisher;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import com.medimg.identity.application.UserDirectory;
import com.medimg.identity.application.UserRef;
import com.medimg.shared.audit.AuditEvent.Outcome;
import com.medimg.shared.audit.AuditEvents;
import com.medimg.shared.security.CurrentUser;
import com.medimg.shared.web.ApiException;
import com.medimg.shared.web.ExpectedVersion;
import com.medimg.workers.application.WorkerSettingsDtos.QueueSettingsDto;
import com.medimg.workers.application.WorkerSettingsDtos.UpdateQueueSettings;
import com.medimg.workers.application.WorkerSettingsDtos.WorkerSettingsDto;
import com.medimg.workers.application.WorkerSettingsDtos.WorkersState;
import com.medimg.workers.domain.QueueSettings;
import com.medimg.workers.infrastructure.QueueSettingsRepository;

/**
 * Settings of the worker queues. Pausing a queue stops its workers taking new work; running work finishes. A change
 * needs the version the admin last read (409 otherwise), is audited as WORKER_SETTINGS_CHANGED, and is mirrored to
 * Redis after commit. A request that changes nothing is not audited.
 */
@Service
public class WorkerSettingsService implements WorkerControl {

    private final QueueSettingsRepository repository;
    private final UserDirectory userDirectory;
    private final ApplicationEventPublisher events;
    private final Clock clock;

    WorkerSettingsService(QueueSettingsRepository repository, UserDirectory userDirectory,
                          ApplicationEventPublisher events, Clock clock) {
        this.repository = repository;
        this.userDirectory = userDirectory;
        this.events = events;
        this.clock = clock;
    }

    @Override
    @Transactional(readOnly = true)
    public PauseState pauseState(WorkerQueue queue) {
        QueueSettings row = require(queue);
        return new PauseState(row.isPaused(), row.getResumedAt());
    }

    @Transactional(readOnly = true)
    public WorkerSettingsDto settings() {
        QueueSettings ai = require(WorkerQueue.AI);
        QueueSettings ingest = require(WorkerQueue.INGEST);
        List<UUID> ids = Stream.of(ai, ingest).map(QueueSettings::getPausedBy).filter(Objects::nonNull).toList();
        Map<UUID, UserRef> names = userDirectory.find(ids);
        return new WorkerSettingsDto(toDto(ai, names), toDto(ingest, names));
    }

    @Transactional(readOnly = true)
    public WorkersState state() {
        return new WorkersState(pauseState(WorkerQueue.AI).paused(), pauseState(WorkerQueue.INGEST).paused());
    }

    @Transactional
    public QueueSettingsDto update(WorkerQueue queue, UpdateQueueSettings cmd) {
        QueueSettings row = require(queue);
        ExpectedVersion.check("Worker queue settings", queue, cmd.version(), row.getVersion());
        if (queue == WorkerQueue.INGEST && (cmd.threads() != null || cmd.minFreeMemoryBytes() != null)) {
            throw ApiException.unprocessable("Thread count and memory limit apply only to the AI queue");
        }
        boolean paused = Boolean.TRUE.equals(cmd.paused());
        boolean pausedChanged = paused != row.isPaused();
        boolean threadsChanged = !Objects.equals(cmd.threads(), row.getThreads());
        boolean memoryChanged = !Objects.equals(cmd.minFreeMemoryBytes(), row.getMinFreeMemoryBytes());
        if (!pausedChanged && !threadsChanged && !memoryChanged) {
            return toDto(row, names(row));
        }
        // PostgreSQL keeps microseconds: what is returned is then what a later read returns.
        Instant now = clock.instant().truncatedTo(ChronoUnit.MICROS);
        UUID admin = CurrentUser.id();
        Map<String, Object> detail = new LinkedHashMap<>();
        if (pausedChanged) {
            if (paused) {
                row.pause(admin, now);
            } else {
                row.resume(admin, now);
            }
            detail.put("paused", change(!paused, paused));
        }
        if (threadsChanged) {
            detail.put("threads", change(row.getThreads(), cmd.threads()));
            row.setThreads(cmd.threads(), admin, now);
        }
        if (memoryChanged) {
            detail.put("minFreeMemoryBytes", change(row.getMinFreeMemoryBytes(), cmd.minFreeMemoryBytes()));
            row.setMinFreeMemoryBytes(cmd.minFreeMemoryBytes(), admin, now);
        }
        repository.saveAndFlush(row);
        events.publishEvent(AuditEvents.current("WORKER_SETTINGS_CHANGED", "WORKER_QUEUE", queue.name(),
                Outcome.SUCCESS, detail));
        events.publishEvent(new WorkerSettingsChanged(queue));
        return toDto(row, names(row));
    }

    /** {@code from} may be null (guard was off), so no {@code Map.of}. */
    private static Map<String, Object> change(Object from, Object to) {
        Map<String, Object> change = new LinkedHashMap<>();
        change.put("from", from);
        change.put("to", to);
        return change;
    }

    private QueueSettings require(WorkerQueue queue) {
        return repository.findById(queue.name()).orElseThrow(() -> ApiException.notFound("Worker queue", queue));
    }

    private Map<UUID, UserRef> names(QueueSettings row) {
        return row.getPausedBy() == null ? Map.of() : userDirectory.find(List.of(row.getPausedBy()));
    }

    private static QueueSettingsDto toDto(QueueSettings r, Map<UUID, UserRef> names) {
        return new QueueSettingsDto(r.getQueue(), r.isPaused(), r.getPausedAt(),
                r.getPausedBy() == null ? null : names.get(r.getPausedBy()), r.getResumedAt(), r.getThreads(),
                r.getMinFreeMemoryBytes(), r.getVersion(), r.getUpdatedAt());
    }
}
