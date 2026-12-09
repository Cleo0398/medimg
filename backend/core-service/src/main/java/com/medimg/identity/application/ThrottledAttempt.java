package com.medimg.identity.application;

import java.time.Clock;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.context.ApplicationEventPublisher;

import com.medimg.shared.audit.AuditEvent.Outcome;
import com.medimg.shared.audit.AuditEvents;

/**
 * One admitted password check. It holds a slot on every counter until it is settled: {@link #failed} confirms the
 * failure, {@link #succeeded} clears what a success clears, {@link #close} (try-with-resources) gives the slot back
 * when neither ran, e.g. after a server error, so that such an attempt never counts.
 */
public class ThrottledAttempt implements AutoCloseable {

    private static final Logger log = LoggerFactory.getLogger(LoginThrottle.class);

    private final AttemptStore store;
    private final List<AttemptStore.Counter> counters;
    private final Set<String> clearOnSuccess;
    private final String id = UUID.randomUUID().toString();
    private final ApplicationEventPublisher events;
    private final Clock clock;
    private boolean settled;

    ThrottledAttempt(AttemptStore store, List<AttemptStore.Counter> counters, Set<String> clearOnSuccess,
                     ApplicationEventPublisher events, Clock clock) {
        this.store = store;
        this.counters = counters;
        this.clearOnSuccess = clearOnSuccess;
        this.events = events;
        this.clock = clock;
    }

    String id() {
        return id;
    }

    /**
     * The password was wrong. For every block this failure starts, one {@code LOGIN_THROTTLED} audit row (the username
     * as typed; the address comes from the request) and one WARN line with only the scope, the count and the length.
     */
    public void failed(UUID userIdOrNull, String usernameAsTyped) {
        settled = true;
        for (AttemptStore.StartedBlock block : store.fail(counters, id, clock.instant())) {
            long seconds = block.block().toSeconds();
            events.publishEvent(AuditEvents.of("LOGIN_THROTTLED", "USER", userIdOrNull, Outcome.FAILURE, userIdOrNull,
                    usernameAsTyped, Map.of("scope", block.scope(), "failures", block.failures(),
                            "blockSeconds", seconds)));
            log.warn("Sign-in throttle: block started (scope={}, failures={}, blockSeconds={})", block.scope(),
                    block.failures(), seconds);
        }
    }

    /** The password was right: clears the counters a success clears (never the address counter). */
    public void succeeded() {
        settled = true;
        store.release(counters, id, clearOnSuccess);
    }

    @Override
    public void close() {
        if (!settled) {
            settled = true;
            store.release(counters, id, Set.of());
        }
    }
}
