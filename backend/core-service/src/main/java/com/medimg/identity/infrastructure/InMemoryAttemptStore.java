package com.medimg.identity.infrastructure;

import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

import com.medimg.identity.application.AttemptStore;

/**
 * Counters kept in memory, under one lock. Used when Redis cannot be reached. Logs and blocks expire like the Redis
 * keys. At most {@code maxKeys} keys (logs and blocks together): when full, expired keys go first, then failure
 * logs (least recently written first), and only then blocks (the one ending soonest first), so that spraying new
 * names cannot push out an active block.
 */
public class InMemoryAttemptStore implements AttemptStore {

    private static final class Log {
        final Map<String, Long> attempts = new HashMap<>();
        long expiresAtMs;
    }

    /** Insertion order = write order: a written log is moved to the end. */
    private final LinkedHashMap<String, Log> logs = new LinkedHashMap<>();
    private final Map<String, Long> blocks = new HashMap<>();
    private final int maxKeys;

    public InMemoryAttemptStore(int maxKeys) {
        this.maxKeys = maxKeys;
    }

    @Override
    public synchronized Admission admit(List<Counter> counters, String attemptId, Instant now) {
        long nowMs = now.toEpochMilli();
        long longest = 0;
        for (Counter c : counters) {
            longest = Math.max(longest, remainingMs(c, nowMs));
        }
        if (longest > 0) {
            return new Blocked(Duration.ofMillis(longest));
        }
        for (Counter c : counters) {
            Log log = logs.get(c.key());
            if (log != null) {
                trim(c.key(), log, c, nowMs);
                if (log.attempts.size() >= c.limit()) {
                    return new Busy();
                }
            }
        }
        for (Counter c : counters) {
            write(c, attemptId, nowMs);
            makeRoom(nowMs, null);
        }
        return new Admitted();
    }

    @Override
    public synchronized List<StartedBlock> fail(List<Counter> counters, String attemptId, Instant now) {
        long nowMs = now.toEpochMilli();
        List<StartedBlock> started = new ArrayList<>();
        for (Counter c : counters) {
            if (remainingMs(c, nowMs) > 0) {
                continue;
            }
            Log log = write(c, attemptId, nowMs);
            if (log.attempts.size() >= c.limit()) {
                int failures = log.attempts.size();
                logs.remove(c.key());
                blocks.put(c.blockKey(), nowMs + c.block().toMillis());
                makeRoom(nowMs, c.blockKey());
                started.add(new StartedBlock(c.scope(), failures, c.block()));
            } else {
                makeRoom(nowMs, null);
            }
        }
        return started;
    }

    @Override
    public synchronized void release(List<Counter> counters, String attemptId, Set<String> scopesToClear) {
        for (Counter c : counters) {
            if (scopesToClear.contains(c.scope())) {
                logs.remove(c.key());
                continue;
            }
            Log log = logs.get(c.key());
            if (log != null) {
                log.attempts.remove(attemptId);
                if (log.attempts.isEmpty()) {
                    logs.remove(c.key());
                }
            }
        }
    }

    /** Longest time left on any of the counters' blocks; zero when none is blocked. Adds nothing; expired blocks are swept. */
    public synchronized Duration longestBlock(List<Counter> counters, Instant now) {
        long longest = 0;
        for (Counter c : counters) {
            longest = Math.max(longest, remainingMs(c, now.toEpochMilli()));
        }
        return Duration.ofMillis(longest);
    }

    /** Forgets the failure counts but keeps the blocks: used when Redis is back and counts again. */
    public synchronized void dropFailureLogs() {
        logs.clear();
    }

    /** Number of keys held (logs and blocks), for tests. */
    public synchronized int size() {
        return logs.size() + blocks.size();
    }

    private long remainingMs(Counter c, long nowMs) {
        Long until = blocks.get(c.blockKey());
        if (until == null) {
            return 0;
        }
        if (until <= nowMs) {
            blocks.remove(c.blockKey());
            return 0;
        }
        return until - nowMs;
    }

    private void trim(String key, Log log, Counter c, long nowMs) {
        long cutoff = nowMs - c.window().toMillis();
        log.attempts.values().removeIf(t -> t <= cutoff);
        if (log.attempts.isEmpty() || log.expiresAtMs <= nowMs) {
            logs.remove(key);
            log.attempts.clear();
        }
    }

    private Log write(Counter c, String attemptId, long nowMs) {
        Log log = logs.remove(c.key());
        if (log == null) {
            log = new Log();
        } else {
            trim(c.key(), log, c, nowMs);
        }
        log.attempts.put(attemptId, nowMs);
        log.expiresAtMs = nowMs + c.window().toMillis();
        logs.put(c.key(), log);
        return log;
    }

    /**
     * Keeps the key count within the cap. Blocks are dropped only when {@code newBlock} (the block just started,
     * never dropped itself) needs the room; a mere failure log never pushes a block out.
     */
    private void makeRoom(long nowMs, String newBlock) {
        if (logs.size() + blocks.size() <= maxKeys) {
            return;
        }
        logs.values().removeIf(l -> l.expiresAtMs <= nowMs);
        blocks.values().removeIf(until -> until <= nowMs);
        Iterator<String> oldestLog = logs.keySet().iterator();
        while (logs.size() + blocks.size() > maxKeys && oldestLog.hasNext()) {
            oldestLog.next();
            oldestLog.remove();
        }
        while (newBlock != null && logs.size() + blocks.size() > maxKeys && blocks.size() > 1) {
            String soonest = null;
            long soonestEnd = Long.MAX_VALUE;
            for (Map.Entry<String, Long> e : blocks.entrySet()) {
                if (!e.getKey().equals(newBlock) && e.getValue() < soonestEnd) {
                    soonestEnd = e.getValue();
                    soonest = e.getKey();
                }
            }
            blocks.remove(soonest);
        }
    }
}
