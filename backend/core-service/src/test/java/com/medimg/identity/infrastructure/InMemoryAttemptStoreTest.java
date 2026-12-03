package com.medimg.identity.infrastructure;

import static org.assertj.core.api.Assertions.assertThat;

import java.time.Duration;
import java.util.List;
import java.util.UUID;

import org.junit.jupiter.api.Test;

import com.medimg.identity.application.AttemptStore;
import com.medimg.identity.application.AttemptStore.Admitted;
import com.medimg.identity.application.AttemptStore.Blocked;
import com.medimg.identity.application.AttemptStore.Counter;
import com.medimg.identity.application.AttemptStoreContract;

class InMemoryAttemptStoreTest extends AttemptStoreContract {

    private final InMemoryAttemptStore store = new InMemoryAttemptStore(100_000);

    @Override
    protected AttemptStore store() {
        return store;
    }

    private static Counter one(String key, Duration block) {
        return new Counter("ACCOUNT", key, 1, Duration.ofMinutes(15), block);
    }

    private void failOn(InMemoryAttemptStore s, Counter c) {
        String id = UUID.randomUUID().toString();
        s.admit(List.of(c), id, now);
        s.fail(List.of(c), id, now);
    }

    @Test
    void whenFullFailureLogsGoBeforeBlocksAndTheOldestLogGoesFirst() {
        InMemoryAttemptStore small = new InMemoryAttemptStore(10);
        List<Counter> blocked = List.of(one("b1", FIFTEEN), one("b2", FIFTEEN), one("b3", FIFTEEN));
        blocked.forEach(c -> failOn(small, c));
        assertThat(small.size()).isEqualTo(3);

        Counter slow = new Counter("ACCOUNT", "log-0", 5, FIFTEEN, FIFTEEN);
        for (int i = 0; i < 20; i++) {
            Counter c = new Counter("ACCOUNT", "log-" + i, 5, FIFTEEN, FIFTEEN);
            small.admit(List.of(c), UUID.randomUUID().toString(), now);
        }

        assertThat(small.size()).isLessThanOrEqualTo(10);
        blocked.forEach(c -> assertThat(small.admit(List.of(c), "x", now)).isInstanceOf(Blocked.class));
        // the oldest log was dropped, the newest kept: log-0 starts again from zero, log-19 holds one attempt
        assertThat(small.admit(List.of(slow), "y", now)).isInstanceOf(Admitted.class);
    }

    @Test
    void whenOnlyBlocksFillTheCapTheBlockEndingSoonestGoes() {
        InMemoryAttemptStore small = new InMemoryAttemptStore(3);
        Counter b1 = one("s1", FIFTEEN);
        Counter b2 = one("s2", FIFTEEN);
        Counter b3 = one("s3", FIFTEEN);
        Counter b4 = one("s4", FIFTEEN);
        failOn(small, b1);
        now = now.plus(Duration.ofMinutes(1));
        failOn(small, b2);
        now = now.plus(Duration.ofMinutes(1));
        failOn(small, b3);
        now = now.plus(Duration.ofMinutes(1));
        failOn(small, b4);

        assertThat(small.size()).isEqualTo(3);
        assertThat(small.admit(List.of(b1), "x", now)).isInstanceOf(Admitted.class);
        assertThat(small.admit(List.of(b2), "x", now)).isInstanceOf(Blocked.class);
        assertThat(small.admit(List.of(b3), "x", now)).isInstanceOf(Blocked.class);
        assertThat(small.admit(List.of(b4), "x", now)).isInstanceOf(Blocked.class);
    }

    @Test
    void expiredKeysAreSweptBeforeAnythingActiveIsDropped() {
        InMemoryAttemptStore small = new InMemoryAttemptStore(3);
        Counter old1 = one("o1", FIFTEEN);
        Counter old2 = one("o2", FIFTEEN);
        failOn(small, old1);
        failOn(small, old2);
        Counter active = one("act", FIFTEEN);
        now = now.plus(Duration.ofMinutes(20));
        failOn(small, active);
        failOn(small, one("n1", FIFTEEN));
        failOn(small, one("n2", FIFTEEN));

        assertThat(small.admit(List.of(active), "x", now)).isInstanceOf(Blocked.class);
    }
}
