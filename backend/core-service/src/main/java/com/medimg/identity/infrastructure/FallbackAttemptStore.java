package com.medimg.identity.infrastructure;

import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Set;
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
 */
public class FallbackAttemptStore implements AttemptStore, DisposableBean {

    private static final Logger log = LoggerFactory.getLogger(FallbackAttemptStore.class);

    private final AttemptStore primary;
    private final InMemoryAttemptStore memory;
    private final Duration probeInterval;

    private boolean inMemory;
    private Instant nextProbe = Instant.MIN;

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
        return call(now, s -> s.admit(counters, attemptId, now));
    }

    @Override
    public List<StartedBlock> fail(List<Counter> counters, String attemptId, Instant now) {
        return call(now, s -> s.fail(counters, attemptId, now));
    }

    @Override
    public void release(List<Counter> counters, String attemptId, Set<String> scopesToClear) {
        // No probing here (release has no clock): in memory mode it goes to memory, else to Redis.
        call(null, s -> {
            s.release(counters, attemptId, scopesToClear);
            return null;
        });
    }

    private synchronized <T> T call(Instant now, Function<AttemptStore, T> operation) {
        if (!inMemory || (now != null && !now.isBefore(nextProbe))) {
            try {
                T result = operation.apply(primary);
                if (inMemory) {
                    inMemory = false;
                    memory.dropFailureLogs();
                    log.info("Sign-in throttle store reachable again");
                }
                return result;
            } catch (RuntimeException e) {
                if (!inMemory) {
                    inMemory = true;
                    log.warn("Sign-in throttle store unreachable, counting in memory ({})", e.getClass().getSimpleName());
                }
                if (now != null) {
                    nextProbe = now.plus(probeInterval);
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
