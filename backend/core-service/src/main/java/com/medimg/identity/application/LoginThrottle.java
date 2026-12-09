package com.medimg.identity.application;

import java.time.Clock;
import java.time.Duration;
import java.util.List;
import java.util.Set;
import java.util.UUID;

import org.springframework.context.ApplicationEventPublisher;
import org.springframework.stereotype.Service;

import com.medimg.identity.application.AttemptStore.Admission;
import com.medimg.identity.application.AttemptStore.Blocked;
import com.medimg.identity.application.AttemptStore.Busy;
import com.medimg.identity.application.AttemptStore.Counter;
import com.medimg.identity.domain.ClientBucket;
import com.medimg.shared.web.ApiException;

/**
 * Limits password guessing. Sign-in is counted per username and address, per address and per username; a password
 * change per user. A refused request gets the same 429 whichever counter blocked, and costs no password check.
 */
@Service
public class LoginThrottle {

    static final String ACCOUNT_ADDRESS = "ACCOUNT_ADDRESS";
    static final String ADDRESS = "ADDRESS";
    static final String ACCOUNT = "ACCOUNT";
    static final String PASSWORD_CHANGE = "PASSWORD_CHANGE";

    private final AttemptStore store;
    private final ThrottleKeys keys;
    private final ThrottleProperties props;
    private final ApplicationEventPublisher events;
    private final Clock clock;

    public LoginThrottle(AttemptStore store, ThrottleKeys keys, ThrottleProperties props, ApplicationEventPublisher events,
                  Clock clock) {
        this.store = store;
        this.keys = keys;
        this.props = props;
        this.events = events;
        this.clock = clock;
    }

    /** @throws ApiException 429 while the username from this address, the address or the username is blocked */
    public ThrottledAttempt admitLogin(String usernameAsTyped, String clientAddress) {
        String bucket = ClientBucket.of(clientAddress);
        List<Counter> counters = List.of(
                counter(ACCOUNT_ADDRESS, keys.accountAddress(usernameAsTyped, bucket), props.accountAddress()),
                counter(ADDRESS, keys.address(bucket), props.address()),
                counter(ACCOUNT, keys.account(usernameAsTyped), props.account()));
        return admit(counters, Set.of(ACCOUNT_ADDRESS, ACCOUNT));
    }

    /** @throws ApiException 429 while this user's wrong current passwords are blocked */
    public ThrottledAttempt admitPasswordChange(UUID userId) {
        return admit(List.of(counter(PASSWORD_CHANGE, keys.passwordChange(userId), props.passwordChange())),
                Set.of(PASSWORD_CHANGE));
    }

    private ThrottledAttempt admit(List<Counter> counters, Set<String> clearOnSuccess) {
        ThrottledAttempt attempt = new ThrottledAttempt(store, counters, clearOnSuccess, events, clock);
        Admission admission = store.admit(counters, attempt.id(), clock.instant());
        if (admission instanceof Blocked blocked) {
            throw ApiException.tooManyAttempts(ceilSeconds(blocked.retryAfter()));
        }
        if (admission instanceof Busy) {
            throw ApiException.tooManyAttempts(1);
        }
        return attempt;
    }

    private static Counter counter(String scope, String key, ThrottleProperties.Limit limit) {
        return new Counter(scope, key, limit.limit(), limit.window(), limit.block());
    }

    private static long ceilSeconds(Duration duration) {
        return (duration.toMillis() + 999) / 1000;
    }
}
