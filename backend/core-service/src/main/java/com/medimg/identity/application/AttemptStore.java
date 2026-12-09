package com.medimg.identity.application;

import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Set;

/**
 * Where failed password checks are counted. A counter blocks after {@code limit} failures within {@code window} and
 * stays blocked for {@code block}. Every operation takes all the counters of one attempt, so that it is atomic across
 * them. The same rules hold for every implementation (see the contract test).
 *
 * <ul>
 *   <li>{@link #admit}: if any counter is blocked, nothing is written and the answer is {@link Blocked} with the
 *       longest remaining time. Otherwise, if any counter already holds {@code limit} attempts in its window, the
 *       answer is {@link Busy}. Otherwise the attempt is added to every counter (a reservation: it counts as a
 *       failure until released) and the answer is {@link Admitted}.</li>
 *   <li>{@link #fail}: confirms the failure; a counter that reaches its limit starts a block (once) and starts
 *       counting from zero after it.</li>
 *   <li>{@link #release}: the attempt was not a failed password check; it stops counting. Counters of the given
 *       scopes are cleared altogether.</li>
 * </ul>
 */
public interface AttemptStore {

    /** One counter. {@code scope} names it in audit and logs; {@code key} is already hashed. */
    record Counter(String scope, String key, int limit, Duration window, Duration block) {
        public String blockKey() {
            return key + ":block";
        }
    }

    sealed interface Admission permits Admitted, Blocked, Busy {
    }

    record Admitted() implements Admission {
    }

    /** {@code retryAfter} is the longest time left over the blocked counters. */
    record Blocked(Duration retryAfter) implements Admission {
    }

    /** More attempts of one counter are in flight than its limit. */
    record Busy() implements Admission {
    }

    record StartedBlock(String scope, int failures, Duration block) {
    }

    Admission admit(List<Counter> counters, String attemptId, Instant now);

    List<StartedBlock> fail(List<Counter> counters, String attemptId, Instant now);

    void release(List<Counter> counters, String attemptId, Set<String> scopesToClear);
}
