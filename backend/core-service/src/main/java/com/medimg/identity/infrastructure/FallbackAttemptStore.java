package com.medimg.identity.infrastructure;

import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Set;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Function;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.DisposableBean;

import com.medimg.identity.application.AttemptStore;

/**
 * The store the application uses: Redis first, memory when Redis fails. A failed call (connection refused, timeout,
 * "OOM command not allowed", a script error) is answered from memory and switches to memory mode; the first call
 * after {@code probeInterval} tries Redis again. Never fails closed (sign-in keeps working) and never fails open
 * (the same limits apply in memory). Logs one WARN when it falls back and one INFO when Redis is back; the WARN
 * names only the exception class (its message holds the Redis host and port). No call throws.
 *
 * <p>A block started in memory stays in force after Redis is back, until it ends. Failure counts kept in memory are
 * dropped when Redis is back.
 *
 * <p>If Redis drops between an attempt's admit and its settle, the reservation stays in the Redis log until the
 * window ends and counts as one failure.
 */
public class FallbackAttemptStore implements AttemptStore, DisposableBean {

    private static final Logger log = LoggerFactory.getLogger(FallbackAttemptStore.class);

    private final AttemptStore primary;
    private final InMemoryAttemptStore memory;
    private final Duration probeInterval;

    private final AtomicBoolean inMemory = new AtomicBoolean();
    /** When Redis may be tried again; moved by compare-and-set, so that one caller probes per interval. */
    private final AtomicReference<Instant> nextProbe = new AtomicReference<>(Instant.MIN);
    /** The latest time a caller passed: {@code release} has no clock of its own. */
    private final AtomicReference<Instant> lastNow = new AtomicReference<>(Instant.now());

    public FallbackAttemptStore(AttemptStore primary, InMemoryAttemptStore memory, Duration probeInterval) {
        this.primary = primary;
        this.memory = memory;
        this.probeInterval = probeInterval;
    }

    @Override
    public Admission admit(List<Counter> counters, String attemptId, Instant now) {
        Duration memoryBlock = memory.longestBlock(counters, now);
        if (!memoryBlock.isZero()) {
            return new Blocked(memoryBlock);
        }
        lastNow.set(now);
        return call(now, s -> s.admit(counters, attemptId, now));
    }

    @Override
    public List<StartedBlock> fail(List<Counter> counters, String attemptId, Instant now) {
        lastNow.set(now);
        return call(now, s -> s.fail(counters, attemptId, now));
    }

    @Override
    public void release(List<Counter> counters, String attemptId, Set<String> scopesToClear) {
        // No probing here: in memory mode it goes to memory, else to Redis. A failure still moves the next probe.
        call(null, s -> {
            s.release(counters, attemptId, scopesToClear);
            return null;
        });
    }

    /**
     * No lock is held around the Redis call: with virtual threads a monitor held over a network round trip pins the
     * carrier thread, and a slow Redis would stall every request.
     */
    private <T> T call(Instant now, Function<AttemptStore, T> operation) {
        Instant at = now != null ? now : lastNow.get();
        // Only a scheduled probe may switch back to Redis: a call that started before the switch to memory and
        // succeeds late just returns its answer.
        boolean probing = inMemory.get();
        boolean tryPrimary;
        if (!probing) {
            tryPrimary = true;
        } else {
            Instant due = nextProbe.get();
            tryPrimary = now != null && !now.isBefore(due) && nextProbe.compareAndSet(due, now.plus(probeInterval));
        }
        if (tryPrimary) {
            try {
                T result = operation.apply(primary);
                if (probing && inMemory.compareAndSet(true, false)) {
                    memory.dropFailureLogs();
                    log.info("Sign-in throttle store reachable again");
                }
                return result;
            } catch (RuntimeException e) {
                // Move the next probe before switching, so no caller in memory mode sees the old due time.
                nextProbe.set(at.plus(probeInterval));
                if (inMemory.compareAndSet(false, true)) {
                    log.warn("Sign-in throttle store unreachable, counting in memory ({})", e.getClass().getSimpleName());
                }
            }
        }
        return operation.apply(memory);
    }

    @Override
    public void destroy() {
        if (primary instanceof DisposableBean disposable) {
            try {
                disposable.destroy();
            } catch (Exception e) {
                // shutting down: nothing to do
            }
        }
    }
}
