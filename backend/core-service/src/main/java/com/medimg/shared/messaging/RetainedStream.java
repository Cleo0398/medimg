package com.medimg.shared.messaging;

import java.time.Duration;

/**
 * A Redis stream whose old entries are removed, and what the trimmer needs to know about it.
 *
 * @param name              the stream key
 * @param kind              which bound applies and how consumers are told apart
 * @param livenessKeyPrefix jobs: the prefix of the heartbeat key a live worker keeps, followed by its consumer name
 * @param ownConsumer       results: the consumer name of this instance, which is never removed
 * @param attemptLimit      jobs: the longest time an attempt may take before its owner gives up on it
 */
public record RetainedStream(String name, Kind kind, String livenessKeyPrefix, String ownConsumer,
                             Duration attemptLimit) {

    /** How a stream is bounded. */
    public enum Kind {
        /** Dispatches to the workers; each group is owned by a worker. */
        JOBS,
        /** Results of the workers; core owns the group. */
        RESULTS,
        /** Messages core could not apply; no group reads them. */
        DEAD_LETTER
    }

    public static RetainedStream jobs(String name, String livenessKeyPrefix, Duration attemptLimit) {
        return new RetainedStream(name, Kind.JOBS, livenessKeyPrefix, null, attemptLimit);
    }

    public static RetainedStream results(String name, String ownConsumer) {
        return new RetainedStream(name, Kind.RESULTS, null, ownConsumer, null);
    }

    public static RetainedStream deadLetter(String name) {
        return new RetainedStream(name, Kind.DEAD_LETTER, null, null, null);
    }
}
