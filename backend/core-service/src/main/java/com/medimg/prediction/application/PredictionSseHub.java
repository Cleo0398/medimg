package com.medimg.prediction.application;

import java.io.IOException;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.http.MediaType;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.springframework.transaction.event.TransactionalEventListener;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

import com.medimg.identity.application.AccountAccess;
import com.medimg.identity.application.AuthService;
import com.medimg.identity.application.SessionsRevoked;
import com.medimg.prediction.application.PredictionDtos.PredictionChanged;
import com.medimg.prediction.application.PredictionDtos.PredictionDto;
import com.medimg.prediction.domain.JobStatus;
import com.medimg.shared.web.ApiException;

/**
 * Server-Sent Events for job progress. Subscribers are kept in memory, so a client only receives the
 * {@link PredictionChanged} events of the instance it is connected to (the deployment runs a single instance);
 * for the same reason it closes only its own streams when a user's sessions are revoked.
 */
@Component
public class PredictionSseHub {

    private static final Logger log = LoggerFactory.getLogger(PredictionSseHub.class);

    record ProgressEvent(UUID jobId, String status, int progress) {
    }

    /** The open streams of each job, each with the user who opened it. */
    private final Map<UUID, Map<SseEmitter, UUID>> emitters = new ConcurrentHashMap<>();
    private final PredictionService predictions;
    private final PredictionProperties props;
    private final AuthService auth;

    PredictionSseHub(PredictionService predictions, PredictionProperties props, AuthService auth) {
        this.predictions = predictions;
        this.props = props;
        this.auth = auth;
    }

    /**
     * The emitter is registered before the job state is read. A change published while the state is being read then
     * reaches the emitter through {@link #on}; the other order lost it, and a client that had been given a stale
     * "running" snapshot waited for ever. A terminal event completes the emitter, so a snapshot sent after it is
     * refused by the emitter and never reaches the client.
     *
     * <p>A stream belongs to the user who opened it and ends when that user's sessions are revoked
     * ({@link #on(SessionsRevoked)}). The account is checked once after the stream is registered, so a lock that
     * commits while the stream opens closes it as well: the stream is then returned closed and empty.
     */
    public SseEmitter subscribe(UUID jobId, UUID userId) {
        SseEmitter emitter = new SseEmitter(props.sseTimeout().toMillis());
        // one atomic step: a concurrent removal of another emitter cannot drop the map this one is added to
        emitters.compute(jobId, (k, v) -> {
            Map<SseEmitter, UUID> owners = v == null ? new ConcurrentHashMap<>() : v;
            owners.put(emitter, userId);
            return owners;
        });
        Runnable remove = () -> forget(jobId, emitter);
        emitter.onCompletion(remove);
        emitter.onTimeout(remove);
        emitter.onError(e -> remove.run());
        if (auth.access(userId) != AccountAccess.FULL) {
            finish(jobId, emitter);
            return emitter;
        }
        PredictionDto current;
        try {
            current = predictions.get(jobId); // 404 for unknown jobs, before the stream is returned
        } catch (RuntimeException e) {
            remove.run();
            throw e;
        }
        sendState(jobId, emitter, current);
        return emitter;
    }

    private void forget(UUID jobId, SseEmitter emitter) {
        emitters.computeIfPresent(jobId, (k, v) -> {
            v.remove(emitter);
            return v.isEmpty() ? null : v;
        });
    }

    /** Number of open streams of a job; for tests. */
    int subscriberCount(UUID jobId) {
        Map<SseEmitter, UUID> owners = emitters.get(jobId);
        return owners == null ? 0 : owners.size();
    }

    @TransactionalEventListener(fallbackExecution = true)
    void on(SessionsRevoked revoked) {
        emitters.forEach((jobId, owners) -> owners.forEach((emitter, userId) -> {
            if (userId.equals(revoked.userId())) {
                finish(jobId, emitter);
            }
        }));
    }

    @TransactionalEventListener(fallbackExecution = true)
    void on(PredictionChanged change) {
        Map<SseEmitter, UUID> owners = emitters.get(change.jobId());
        if (owners == null || owners.isEmpty()) {
            return;
        }
        Set<SseEmitter> set = owners.keySet();
        PredictionDto dto = null;
        if (JobStatus.valueOf(change.status()).isTerminal()) {
            try {
                dto = predictions.get(change.jobId());
            } catch (ApiException e) { // the case was deleted while a client was watching the job
                for (SseEmitter emitter : List.copyOf(set)) {
                    emitter.complete();
                    forget(change.jobId(), emitter); // Spring registers no callbacks on a completed emitter
                }
                return;
            }
        }
        for (SseEmitter emitter : set) {
            if (dto != null) {
                sendState(change.jobId(), emitter, dto);
            } else {
                send(emitter, "progress", new ProgressEvent(change.jobId(), change.status(), change.progress()));
            }
        }
    }

    @Scheduled(fixedDelayString = "${app.ai.sse-heartbeat}")
    void heartbeat() {
        emitters.forEach((jobId, owners) -> owners.keySet().forEach(e -> {
            try {
                e.send(SseEmitter.event().comment("hb"));
            } catch (IOException ex) {
                e.completeWithError(ex);
            } catch (IllegalStateException ex) { // already completed
                log.debug("SSE emitter already closed: {}", ex.getMessage());
                forget(jobId, e);
            }
        }));
    }

    private void sendState(UUID jobId, SseEmitter emitter, PredictionDto dto) {
        JobStatus status = JobStatus.valueOf(dto.status());
        if (status == JobStatus.DONE) {
            send(emitter, "done", dto);
            finish(jobId, emitter);
        } else if (status.isTerminal()) {
            send(emitter, "failed", dto);
            finish(jobId, emitter);
        } else {
            send(emitter, "progress", new ProgressEvent(dto.jobId(), dto.status(), dto.progress()));
        }
    }

    /** Completes the stream and forgets it: Spring registers no callbacks on an emitter completed before it starts. */
    private void finish(UUID jobId, SseEmitter emitter) {
        try {
            emitter.complete();
        } catch (RuntimeException e) {
            log.debug("SSE emitter could not be completed: {}", e.getMessage());
        } finally {
            forget(jobId, emitter);
        }
    }

    private void send(SseEmitter emitter, String name, Object data) {
        try {
            emitter.send(SseEmitter.event().name(name).data(data, MediaType.APPLICATION_JSON));
        } catch (IOException e) {
            log.debug("SSE client gone: {}", e.getMessage());
            emitter.completeWithError(e);
        } catch (IllegalStateException e) {
            // Already completed, e.g. a stale snapshot after the terminal event: nothing to send, and no error to
            // raise (completeWithError on a completed emitter would cause an error dispatch).
            log.debug("SSE emitter already closed: {}", e.getMessage());
        }
    }
}
