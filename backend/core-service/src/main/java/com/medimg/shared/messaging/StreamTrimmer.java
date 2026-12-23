package com.medimg.shared.messaging;

import java.time.Clock;
import java.time.Instant;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

import com.medimg.shared.messaging.StreamAccess.Consumer;
import com.medimg.shared.messaging.StreamAccess.Group;
import com.medimg.shared.messaging.TrimFloor.GroupState;
import com.medimg.shared.metrics.MedimgMeters;

/**
 * Removes entries nobody needs from the Redis streams, so that they stop growing without end. The rules:
 * <ul>
 *   <li>A job or result stream longer than its bound loses every entry below the lowest id that some group may still
 *       read or hold pending (see {@link TrimFloor}). Entries no group has read are never removed, and neither is a
 *       stream without a group.</li>
 *   <li>The entries left pending by a worker that has stopped are released first, by removing its consumer: the
 *       worker's heartbeat must have been missing on every pass for {@code orphan-after}, and the consumer idle for
 *       as long. A group in which no consumer has a heartbeat is left alone, as that is also how Redis looks after
 *       heartbeat writes were refused for a while.</li>
 *   <li>A dead-letter stream keeps its entries for a time and up to a count.</li>
 * </ul>
 * Two instances may run a pass at the same time: each works out a floor that is safe on its own, and the other
 * commands can be repeated, so no lock is needed.
 */
@Component
public class StreamTrimmer {

    private static final Logger log = LoggerFactory.getLogger(StreamTrimmer.class);

    private final StreamAccess redis;
    private final List<RetainedStream> streams;
    private final StreamRetentionProperties props;
    private final Clock clock;
    private final MedimgMeters meters;
    /** Per stream, group and consumer: the first pass at which the heartbeat key was missing. */
    private final Map<List<String>, Instant> heartbeatMissingSince = new HashMap<>();

    StreamTrimmer(StreamAccess redis, List<RetainedStreams> declared, StreamRetentionProperties props, Clock clock,
                  MedimgMeters meters) {
        this.redis = redis;
        this.streams = declared.stream().flatMap(d -> d.streams().stream()).toList();
        this.props = props;
        this.clock = clock;
        this.meters = meters;
        props.requireOrphanAfterAbove(streams);
        log.info("Redis streams are trimmed every {}: job streams above {} entries, result streams above {}, dead "
                + "letters kept {} or {} entries; entries left by a stopped worker are released after {}",
                props.trim().interval(), props.jobs().maxLength(), props.results().maxLength(),
                props.deadLetter().maxAge(), props.deadLetter().maxLength(), props.trim().orphanAfter());
    }

    @Scheduled(initialDelayString = "${app.streams.trim.interval:60s}",
            fixedDelayString = "${app.streams.trim.interval:60s}")
    void scheduled() {
        if (props.trim().enabled()) {
            trimAll();
        }
    }

    /** One pass over every declared stream; a failure on one stream does not stop the others. */
    public synchronized void trimAll() {
        List<String> failed = new ArrayList<>();
        Set<String> exceptions = new LinkedHashSet<>();
        for (RetainedStream stream : streams) {
            try {
                trim(stream);
            } catch (RuntimeException e) {
                failed.add(stream.name());
                exceptions.add(e.getClass().getSimpleName());
                forget(stream.name());
            }
        }
        if (!failed.isEmpty()) {
            // the exception class only: its message may carry the arguments of a command
            log.warn("Stream trim pass failed for {}; trying again in {}: {}", failed, props.trim().interval(),
                    String.join(", ", exceptions));
        }
    }

    private void trim(RetainedStream stream) {
        if (!redis.exists(stream.name())) {
            forget(stream.name());
            return;
        }
        switch (stream.kind()) {
            case JOBS -> {
                releaseStoppedWorkers(stream);
                trimAcknowledged(stream);
            }
            case RESULTS -> {
                removeIdleConsumers(stream);
                trimAcknowledged(stream);
            }
            case DEAD_LETTER -> trimDeadLetters(stream);
        }
    }

    private void trimAcknowledged(RetainedStream stream) {
        if (redis.length(stream.name()) <= props.maxLength(stream.kind())) {
            return;
        }
        // the groups first, then their pending entries: an older reading of the groups only lowers the floor
        List<Group> groups = redis.groups(stream.name());
        List<GroupState> states = new ArrayList<>();
        for (Group group : groups) {
            states.add(new GroupState(group.lastDelivered(), redis.oldestPending(stream.name(), group.name())));
        }
        TrimFloor.of(states).ifPresent(floor -> meters.streamTrimmed(stream.name(),
                redis.trimBelow(stream.name(), floor)));
    }

    private void releaseStoppedWorkers(RetainedStream stream) {
        Instant now = clock.instant();
        long limit = props.trim().orphanAfter().toMillis();
        List<Group> groups = redis.groups(stream.name());
        Set<String> groupNames = new LinkedHashSet<>();
        groups.forEach(g -> groupNames.add(g.name()));
        heartbeatMissingSince.keySet().removeIf(key -> key.get(0).equals(stream.name())
                && !groupNames.contains(key.get(1)));
        for (Group group : groups) {
            List<Consumer> consumers = redis.consumers(stream.name(), group.name());
            Set<String> listed = new LinkedHashSet<>();
            consumers.forEach(c -> listed.add(c.name()));
            heartbeatMissingSince.keySet().removeIf(key -> key.get(0).equals(stream.name())
                    && key.get(1).equals(group.name()) && !listed.contains(key.get(2)));

            List<Consumer> withoutHeartbeat = new ArrayList<>();
            for (Consumer consumer : consumers) {
                List<String> key = List.of(stream.name(), group.name(), consumer.name());
                if (redis.keyExists(stream.livenessKeyPrefix() + consumer.name())) {
                    heartbeatMissingSince.remove(key);
                } else {
                    heartbeatMissingSince.putIfAbsent(key, now);
                    withoutHeartbeat.add(consumer);
                }
            }
            if (withoutHeartbeat.size() == consumers.size()) {
                // nothing says which of them is alive: what was seen of them says nothing either
                heartbeatMissingSince.keySet().removeIf(key -> key.get(0).equals(stream.name())
                        && key.get(1).equals(group.name()));
                continue;
            }
            long released = 0;
            int stopped = 0;
            for (Consumer consumer : withoutHeartbeat) {
                List<String> key = List.of(stream.name(), group.name(), consumer.name());
                Instant since = heartbeatMissingSince.get(key);
                if (!since.plusMillis(limit).isAfter(now) && consumer.idleMillis() >= limit) {
                    released += redis.deleteConsumer(stream.name(), group.name(), consumer.name());
                    heartbeatMissingSince.remove(key);
                    stopped++;
                }
            }
            if (released > 0) {
                log.warn("Released {} entries of {} left pending by {} stopped consumers of {}", released,
                        stream.name(), stopped, group.name());
            }
        }
    }

    /** Core claims the entries of any consumer after a while, so a result consumer idle for long has nothing left. */
    private void removeIdleConsumers(RetainedStream stream) {
        long limit = props.trim().orphanAfter().toMillis();
        for (Group group : redis.groups(stream.name())) {
            for (Consumer consumer : redis.consumers(stream.name(), group.name())) {
                if (consumer.pending() == 0 && consumer.idleMillis() >= limit
                        && !consumer.name().equals(stream.ownConsumer())) {
                    redis.deleteConsumer(stream.name(), group.name(), consumer.name());
                }
            }
        }
    }

    private void trimDeadLetters(RetainedStream stream) {
        StreamRetentionProperties.DeadLetter bounds = props.deadLetter();
        long cutoff = Math.max(0, redis.serverTimeMillis() - bounds.maxAge().toMillis());
        long old = redis.trimBelow(stream.name(), cutoff + "-0");
        if (old > 0) {
            log.info("Removed {} entries older than {} from {}", old, bounds.maxAge(), stream.name());
        }
        meters.streamTrimmed(stream.name(), old);
        long overCap = redis.trimToLength(stream.name(), bounds.maxLength());
        meters.streamTrimmed(stream.name(), overCap);
        if (overCap > 0) {
            log.warn("Dead-letter stream {} over its cap of {}: {} oldest entries removed", stream.name(),
                    bounds.maxLength(), overCap);
        }
    }

    /** What was seen of a stream's heartbeats says nothing once a pass could not read it. */
    private void forget(String stream) {
        heartbeatMissingSince.keySet().removeIf(key -> key.get(0).equals(stream));
    }
}
