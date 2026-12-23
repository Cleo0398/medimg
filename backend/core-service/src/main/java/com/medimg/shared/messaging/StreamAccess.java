package com.medimg.shared.messaging;

import java.util.List;

/** The Redis commands {@link StreamTrimmer} needs. */
interface StreamAccess {

    /** A consumer group of a stream; {@code lastDelivered} is the id of the last entry delivered to it. */
    record Group(String name, String lastDelivered) {
    }

    /** A consumer of a group, with its unacknowledged entries and the milliseconds since it last read. */
    record Consumer(String name, long pending, long idleMillis) {
    }

    boolean exists(String stream);

    long length(String stream);

    List<Group> groups(String stream);

    /** Id of the oldest entry the group has been delivered and not acknowledged, or null when there is none. */
    String oldestPending(String stream, String group);

    List<Consumer> consumers(String stream, String group);

    boolean keyExists(String key);

    /** Removes the consumer and returns how many entries were pending to it. */
    long deleteConsumer(String stream, String group, String consumer);

    /** Removes the entries with an id below {@code minId}; returns how many. */
    long trimBelow(String stream, String minId);

    /** Keeps at most {@code maxLength} entries, the newest; returns how many were removed. */
    long trimToLength(String stream, long maxLength);

    /** Time of the Redis server in milliseconds; stream ids are taken from it. */
    long serverTimeMillis();
}
