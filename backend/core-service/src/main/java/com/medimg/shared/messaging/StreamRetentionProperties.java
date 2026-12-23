package com.medimg.shared.messaging;

import java.time.Duration;
import java.util.List;

import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.boot.context.properties.bind.DefaultValue;

import com.medimg.shared.messaging.RetainedStream.Kind;

/**
 * How long the Redis streams keep their entries.
 *
 * @param trim       how often the trimmer runs and when it releases the entries of a stopped worker
 * @param jobs       bound of the job streams
 * @param results    bound of the result streams
 * @param deadLetter retention of the dead-letter streams
 */
@ConfigurationProperties("app.streams")
public record StreamRetentionProperties(@DefaultValue Trim trim, @DefaultValue Jobs jobs,
                                        @DefaultValue Results results, @DefaultValue DeadLetter deadLetter) {

    private static final Duration SAFETY_MARGIN = Duration.ofMinutes(5);

    /**
     * @param enabled     whether the scheduled trim runs
     * @param interval    pause between two passes
     * @param orphanAfter how long a worker's heartbeat must have been missing, and the worker silent, before the
     *                    entries it left pending are released
     */
    public record Trim(@DefaultValue("true") boolean enabled, @DefaultValue("60s") Duration interval,
                       @DefaultValue("1h") Duration orphanAfter) {
    }

    /** @param maxLength the length above which acknowledged entries are removed */
    public record Jobs(@DefaultValue("1000") long maxLength) {
    }

    /** @param maxLength the length above which acknowledged entries are removed */
    public record Results(@DefaultValue("2000") long maxLength) {
    }

    /**
     * @param maxAge    entries older than this are removed
     * @param maxLength the most entries kept; the oldest go first
     */
    public record DeadLetter(@DefaultValue("30d") Duration maxAge, @DefaultValue("1000") long maxLength) {
    }

    public long maxLength(Kind kind) {
        return switch (kind) {
            case JOBS -> jobs.maxLength();
            case RESULTS -> results.maxLength();
            case DEAD_LETTER -> deadLetter.maxLength();
        };
    }

    /**
     * A worker that is only slow must not be taken for a stopped one: {@code orphan-after} has to outlast every
     * attempt limit, with a margin.
     */
    public void requireOrphanAfterAbove(List<RetainedStream> streams) {
        for (RetainedStream stream : streams) {
            Duration limit = stream.attemptLimit();
            if (limit != null && trim.orphanAfter().compareTo(limit.plus(SAFETY_MARGIN)) <= 0) {
                throw new IllegalStateException("app.streams.trim.orphan-after (" + trim.orphanAfter()
                        + ") must be longer than the attempt limit of " + stream.name() + " (" + limit
                        + ") plus " + SAFETY_MARGIN);
            }
        }
    }
}
