package com.medimg.shared.messaging;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.List;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.slf4j.LoggerFactory;

import com.medimg.shared.metrics.MedimgMeters;

import io.micrometer.core.instrument.simple.SimpleMeterRegistry;


import ch.qos.logback.classic.Level;
import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;

class StreamTrimmerTest {

    private static final String JOBS = "ai.jobs.cpu";
    private static final String PREFIX = "ai:worker:cpu:";
    private static final String RESULTS = "ai.results";
    private static final String DLQ = "ai.results.dlq";
    private static final String GROUP = "ai-workers";
    private static final long HOUR = Duration.ofHours(1).toMillis();

    private final FakeStreams redis = new FakeStreams();
    private final SimpleMeterRegistry registry = new SimpleMeterRegistry();
    private final MedimgMeters meters = new MedimgMeters(registry);
    private final MutableClock clock = new MutableClock(Instant.parse("2026-12-23T10:00:00Z"));
    private final ListAppender<ILoggingEvent> logs = new ListAppender<>();
    private final Logger logger = (Logger) LoggerFactory.getLogger(StreamTrimmer.class);

    @BeforeEach
    void captureLogs() {
        logs.start();
        logger.addAppender(logs);
    }

    @AfterEach
    void releaseLogs() {
        logger.detachAppender(logs);
    }

    private StreamTrimmer trimmer() {
        return trimmer(Duration.ofHours(1));
    }

    private StreamTrimmer trimmer(Duration orphanAfter) {
        StreamRetentionProperties props = new StreamRetentionProperties(
                new StreamRetentionProperties.Trim(true, Duration.ofSeconds(60), orphanAfter),
                new StreamRetentionProperties.Jobs(5), new StreamRetentionProperties.Results(20),
                new StreamRetentionProperties.DeadLetter(Duration.ofDays(30), 1000));
        RetainedStreams declared = () -> List.of(
                RetainedStream.jobs(JOBS, PREFIX, Duration.ofMinutes(30)),
                RetainedStream.results(RESULTS, "core-1"),
                RetainedStream.deadLetter(DLQ));
        return new StreamTrimmer(redis, List.of(declared), props, clock, meters);
    }

    private List<ILoggingEvent> warnings() {
        return logs.list.stream().filter(e -> e.getLevel() == Level.WARN).toList();
    }

    @Test
    void aStreamUpToItsBoundIsLeftAlone() {
        redis.stream(JOBS, 5);
        redis.group(JOBS, GROUP, "100-5", null);

        trimmer().trimAll();

        assertThat(redis.writes).isEmpty();
    }

    @Test
    void aStreamOverItsBoundLosesWhatEveryGroupHasAcknowledged() {
        redis.stream(JOBS, 6);
        redis.group(JOBS, GROUP, "100-5", null);

        trimmer().trimAll();

        assertThat(redis.writes).containsExactly("trim " + JOBS + " minid 100-6");
    }

    @Test
    void theEntriesRemovedAreCountedForTheirStream() {
        redis.stream(RESULTS, 30);
        redis.group(RESULTS, "core", "500-0", null);
        redis.trimmed = 7;

        trimmer().trimAll();

        assertThat(trimmedCount(RESULTS)).isEqualTo(7);
        assertThat(trimmedCount(JOBS)).isZero();
    }

    @Test
    void bothTheAgeAndTheCapOfADeadLetterStreamAreCounted() {
        redis.stream(DLQ, 10);
        redis.trimmed = 4;
        redis.capped = 2;

        trimmer().trimAll();

        assertThat(trimmedCount(DLQ)).isEqualTo(6);
    }

    @Test
    void nothingIsCountedWhenTheTrimFails() {
        redis.stream(JOBS, 6);
        redis.group(JOBS, GROUP, "100-5", null);
        redis.failOn = JOBS;

        trimmer().trimAll();

        assertThat(trimmedCount(JOBS)).isZero();
    }

    private double trimmedCount(String stream) {
        return registry.get("medimg.stream.trimmed").tag("stream", stream).counter().count();
    }

    @Test
    void anEntryPendingToAConsumerHoldsTheTrimBack() {
        redis.stream(RESULTS, 30);
        redis.group(RESULTS, "core", "500-0", "400-2");

        trimmer().trimAll();

        assertThat(redis.writes).containsExactly("trim " + RESULTS + " minid 400-2");
    }

    @Test
    void theGroupThatHasReadLeastDecides() {
        redis.stream(JOBS, 50);
        redis.group(JOBS, "fast", "900-0", null);
        redis.group(JOBS, "slow", "200-4", null);

        trimmer().trimAll();

        assertThat(redis.writes).containsExactly("trim " + JOBS + " minid 200-5");
    }

    @Test
    void aStreamWithoutAGroupIsNeverTrimmed() {
        redis.stream(JOBS, 500);

        trimmer().trimAll();

        assertThat(redis.writes).isEmpty();
    }

    @Test
    void aStreamThatDoesNotExistIsSkippedQuietlyAndTheOthersAreStillTrimmed() {
        redis.stream(RESULTS, 30);
        redis.group(RESULTS, "core", "500-0", null);

        trimmer().trimAll();

        assertThat(redis.writes).containsExactly("trim " + RESULTS + " minid 500-1");
        assertThat(logs.list).filteredOn(e -> e.getLevel().isGreaterOrEqual(Level.WARN)).isEmpty();
    }

    @Test
    void aStoppedWorkersEntriesAreReleasedOnceItsHeartbeatHasBeenMissingForTheWholeLimit() {
        redis.stream(JOBS, 3);
        redis.group(JOBS, GROUP, "100-5", null);
        redis.consumer(JOBS, GROUP, "live", 0, 5 * HOUR);
        redis.consumer(JOBS, GROUP, "gone", 3, 2 * HOUR);
        redis.keys.add(PREFIX + "live");
        StreamTrimmer trimmer = trimmer();

        trimmer.trimAll();
        clock.advance(Duration.ofMinutes(59));
        trimmer.trimAll();
        assertThat(redis.writes).isEmpty();

        clock.advance(Duration.ofMinutes(2));
        trimmer.trimAll();

        assertThat(redis.writes).containsExactly("delconsumer " + JOBS + " " + GROUP + " gone");
        assertThat(warnings()).singleElement().satisfies(e -> assertThat(e.getFormattedMessage())
                .isEqualTo("Released 3 entries of " + JOBS + " left pending by 1 stopped consumers of " + GROUP));
    }

    @Test
    void aPausedWorkerWithAHeartbeatIsNeverReleasedHoweverLongItHasBeenSilent() {
        redis.stream(JOBS, 3);
        redis.group(JOBS, GROUP, "100-5", "50-1");
        redis.consumer(JOBS, GROUP, "paused", 4, 30 * HOUR);
        redis.keys.add(PREFIX + "paused");
        StreamTrimmer trimmer = trimmer();

        trimmer.trimAll();
        clock.advance(Duration.ofHours(5));
        trimmer.trimAll();

        assertThat(redis.writes).isEmpty();
    }

    @Test
    void aWorkerWhoseHeartbeatJustLapsedIsKeptEvenThoughItHasBeenSilentForHours() {
        redis.stream(JOBS, 3);
        redis.group(JOBS, GROUP, "100-5", null);
        redis.consumer(JOBS, GROUP, "live", 0, 5 * HOUR);
        redis.consumer(JOBS, GROUP, "restarting", 2, 5 * HOUR);
        redis.keys.add(PREFIX + "live");
        redis.keys.add(PREFIX + "restarting");
        StreamTrimmer trimmer = trimmer();
        trimmer.trimAll();
        redis.keys.remove(PREFIX + "restarting");

        clock.advance(Duration.ofMinutes(10));
        trimmer.trimAll();

        assertThat(redis.writes).isEmpty();
    }

    @Test
    void theClockOfAMissingHeartbeatRestartsWhenTheHeartbeatComesBack() {
        redis.stream(JOBS, 3);
        redis.group(JOBS, GROUP, "100-5", null);
        redis.consumer(JOBS, GROUP, "live", 0, 5 * HOUR);
        redis.consumer(JOBS, GROUP, "flapping", 2, 5 * HOUR);
        redis.keys.add(PREFIX + "live");
        StreamTrimmer trimmer = trimmer();
        trimmer.trimAll();
        clock.advance(Duration.ofMinutes(50));
        redis.keys.add(PREFIX + "flapping");
        trimmer.trimAll();
        redis.keys.remove(PREFIX + "flapping");
        clock.advance(Duration.ofMinutes(20));

        trimmer.trimAll();

        assertThat(redis.writes).isEmpty();
    }

    @Test
    void aTrimmerThatJustStartedReleasesNothingOnItsFirstPass() {
        redis.stream(JOBS, 3);
        redis.group(JOBS, GROUP, "100-5", null);
        redis.consumer(JOBS, GROUP, "live", 0, 5 * HOUR);
        redis.consumer(JOBS, GROUP, "gone", 3, 5 * HOUR);
        redis.keys.add(PREFIX + "live");

        trimmer().trimAll();

        assertThat(redis.writes).isEmpty();
    }

    @Test
    void nothingIsReleasedInAGroupWhereNoConsumerHasAHeartbeat() {
        redis.stream(JOBS, 3);
        redis.group(JOBS, GROUP, "100-5", null);
        redis.consumer(JOBS, GROUP, "a", 3, 5 * HOUR);
        redis.consumer(JOBS, GROUP, "b", 1, 5 * HOUR);
        StreamTrimmer trimmer = trimmer();

        trimmer.trimAll();
        clock.advance(Duration.ofHours(10));
        trimmer.trimAll();

        assertThat(redis.writes).isEmpty();
    }

    @Test
    void aWorkerWhoseHeartbeatComesBackLaterThanAnothersIsNotReleasedOnTheOldRecord() {
        redis.stream(JOBS, 3);
        redis.group(JOBS, GROUP, "100-5", null);
        redis.consumer(JOBS, GROUP, "first", 0, 5 * HOUR);
        redis.consumer(JOBS, GROUP, "second", 2, 5 * HOUR);
        StreamTrimmer trimmer = trimmer();
        trimmer.trimAll();
        clock.advance(Duration.ofMinutes(30));
        redis.keys.add(PREFIX + "first");
        trimmer.trimAll();

        clock.advance(Duration.ofMinutes(31));
        trimmer.trimAll();

        assertThat(redis.writes).isEmpty();
    }

    @Test
    void aResultConsumerIsRemovedOnlyWhenItIsIdleWithNothingPendingAndIsNotThisInstance() {
        redis.stream(RESULTS, 3);
        redis.group(RESULTS, "core", "100-5", null);
        redis.consumer(RESULTS, "core", "core-1", 0, 5 * HOUR);
        redis.consumer(RESULTS, "core", "core-old", 0, 5 * HOUR);
        redis.consumer(RESULTS, "core", "core-busy", 2, 5 * HOUR);
        redis.consumer(RESULTS, "core", "core-recent", 0, 1000);

        trimmer().trimAll();

        assertThat(redis.writes).containsExactly("delconsumer " + RESULTS + " core core-old");
        assertThat(warnings()).isEmpty();
    }

    @Test
    void aDeadLetterStreamIsCutByAgeThenByCountWithoutLookingAtGroups() {
        redis.stream(DLQ, 10);
        redis.group(DLQ, "unused", "0-0", null);
        redis.capped = 2;

        trimmer().trimAll();

        long cutoff = redis.timeMillis - Duration.ofDays(30).toMillis();
        assertThat(redis.writes).containsExactly("trim " + DLQ + " minid " + cutoff + "-0",
                "trim " + DLQ + " maxlen 1000");
        assertThat(warnings()).singleElement().satisfies(e -> assertThat(e.getFormattedMessage())
                .isEqualTo("Dead-letter stream " + DLQ + " over its cap of 1000: 2 oldest entries removed"));
    }

    @Test
    void aFailedPassIsReportedOnceWithTheExceptionClassOnlyAndTheNextPassTrimsAgain() {
        redis.stream(JOBS, 6);
        redis.group(JOBS, GROUP, "100-5", null);
        redis.stream(RESULTS, 30);
        redis.group(RESULTS, "core", "500-0", null);
        redis.failOn = JOBS;
        StreamTrimmer trimmer = trimmer();

        trimmer.trimAll();

        assertThat(redis.writes).containsExactly("trim " + RESULTS + " minid 500-1");
        assertThat(warnings()).singleElement().satisfies(e -> {
            assertThat(e.getFormattedMessage()).isEqualTo("Stream trim pass failed for [" + JOBS
                    + "]; trying again in PT1M: IllegalStateException");
            assertThat(e.getFormattedMessage()).doesNotContain(redis.failureDetail);
            assertThat(e.getThrowableProxy()).isNull();
        });

        redis.failOn = null;
        trimmer.trimAll();

        assertThat(redis.writes).contains("trim " + JOBS + " minid 100-6");
    }

    @Test
    void theTrimIsRefusedAtStartWhenAnOrphanWouldBeReleasedBeforeAnAttemptCanEnd() {
        assertThatThrownBy(() -> trimmer(Duration.ofMinutes(35))).isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("orphan-after");
    }

    @Test
    void theStartUpLineStatesTheIntervalAndTheBounds() {
        trimmer();

        assertThat(logs.list).filteredOn(e -> e.getLevel() == Level.INFO).extracting(ILoggingEvent::getFormattedMessage)
                .anyMatch(m -> m.contains("PT1M") && m.contains("5") && m.contains("20") && m.contains("1000"));
    }

    @Test
    void aDisabledTrimmerDoesNothingWhenScheduled() {
        StreamRetentionProperties props = new StreamRetentionProperties(
                new StreamRetentionProperties.Trim(false, Duration.ofSeconds(60), Duration.ofHours(1)),
                new StreamRetentionProperties.Jobs(5), new StreamRetentionProperties.Results(20),
                new StreamRetentionProperties.DeadLetter(Duration.ofDays(30), 1000));
        redis.stream(JOBS, 6);
        redis.group(JOBS, GROUP, "100-5", null);

        new StreamTrimmer(redis, List.of(() -> List.of(RetainedStream.jobs(JOBS, PREFIX, Duration.ofMinutes(30)))),
                props, clock, meters).scheduled();

        assertThat(redis.writes).isEmpty();
    }

    private static final class MutableClock extends Clock {
        private Instant now;

        MutableClock(Instant now) {
            this.now = now;
        }

        void advance(Duration by) {
            now = now.plus(by);
        }

        @Override
        public java.time.ZoneId getZone() {
            return ZoneOffset.UTC;
        }

        @Override
        public Clock withZone(java.time.ZoneId zone) {
            return this;
        }

        @Override
        public Instant instant() {
            return now;
        }
    }
}
