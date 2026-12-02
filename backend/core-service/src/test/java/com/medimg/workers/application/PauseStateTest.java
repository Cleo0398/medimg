package com.medimg.workers.application;

import static org.assertj.core.api.Assertions.assertThat;

import java.time.Instant;

import org.junit.jupiter.api.Test;

class PauseStateTest {

    private static final Instant QUEUED = Instant.parse("2026-12-02T08:00:00Z");

    @Test
    void neverResumedWaitsSinceTheGivenInstant() {
        assertThat(new PauseState(true, null).waitingSince(QUEUED)).isEqualTo(QUEUED);
    }

    @Test
    void resumedAfterQueuedWaitsSinceTheResume() {
        Instant resumed = QUEUED.plusSeconds(3600);
        assertThat(new PauseState(false, resumed).waitingSince(QUEUED)).isEqualTo(resumed);
    }

    @Test
    void resumedBeforeQueuedWaitsSinceTheGivenInstant() {
        assertThat(new PauseState(false, QUEUED.minusSeconds(60)).waitingSince(QUEUED)).isEqualTo(QUEUED);
    }
}
