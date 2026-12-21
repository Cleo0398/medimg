package com.medimg.identity.application;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.List;
import java.util.Optional;
import java.util.Set;
import java.util.UUID;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.mockito.ArgumentCaptor;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.http.HttpStatus;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.security.oauth2.jwt.Jwt;
import org.springframework.security.oauth2.jwt.JwtEncoder;
import org.springframework.security.oauth2.jwt.JwtEncoderParameters;
import org.springframework.security.oauth2.server.resource.authentication.JwtAuthenticationToken;
import org.springframework.transaction.support.TransactionOperations;

import com.medimg.identity.domain.AppUser;
import com.medimg.identity.domain.RefreshToken;
import com.medimg.identity.domain.RefreshToken.RevokedReason;
import com.medimg.identity.domain.Role;
import com.medimg.identity.infrastructure.AppUserRepository;
import com.medimg.identity.infrastructure.AppUserRepository.AccountState;
import com.medimg.identity.infrastructure.RefreshTokenRepository;
import com.medimg.shared.audit.AuditEvent;
import com.medimg.shared.audit.AuditEvent.Outcome;
import com.medimg.shared.security.JwtProperties;
import com.medimg.shared.web.ApiException;

class AuthServiceTest {

    private static final Instant NOW = Instant.parse("2026-11-26T08:00:00Z");
    private static final String ADDRESS = "203.0.113.7";
    private static final Duration WINDOW = Duration.ofMinutes(2);
    /** Passwords of the fixtures, made up for each run. */
    private static final String CURRENT = "pw-" + UUID.randomUUID();
    private static final String NEXT = "pw-" + UUID.randomUUID();
    private static final String TEMP = "pw-" + UUID.randomUUID();

    private final AppUserRepository users = mock(AppUserRepository.class);
    private final RefreshTokenRepository tokens = mock(RefreshTokenRepository.class);
    private final PasswordEncoder encoder = mock(PasswordEncoder.class);
    private final JwtEncoder jwtEncoder = mock(JwtEncoder.class);
    private final ApplicationEventPublisher events = mock(ApplicationEventPublisher.class);
    private final LoginThrottle throttle = mock(LoginThrottle.class);
    private final ThrottledAttempt attempt = mock(ThrottledAttempt.class);
    private AuthService service;

    private AppUser user;

    @BeforeEach
    void setUp() {
        when(encoder.encode(anyString())).thenAnswer(i -> "bcrypt(" + i.getArgument(0) + ")");
        when(encoder.matches(anyString(), anyString()))
                .thenAnswer(i -> ("bcrypt(" + i.getArgument(0) + ")").equals(i.getArgument(1)));
        when(jwtEncoder.encode(any(JwtEncoderParameters.class))).thenAnswer(i -> Jwt.withTokenValue("access")
                .header("alg", "RS256").claims(c -> c.putAll(((JwtEncoderParameters) i.getArgument(0)).getClaims().getClaims()))
                .build());
        when(tokens.save(any())).thenAnswer(i -> i.getArgument(0));
        service = new AuthService(users, tokens, encoder, jwtEncoder,
                new JwtProperties("medimg-core", Duration.ofMinutes(15), Duration.ofDays(7), null, null, WINDOW), events,
                Clock.fixed(NOW, ZoneOffset.UTC), throttle, TransactionOperations.withoutTransaction());
        when(throttle.admitLogin(anyString(), anyString())).thenReturn(attempt);
        when(throttle.admitPasswordChange(any())).thenReturn(attempt);

        user = new AppUser("doctor", "bcrypt(" + CURRENT + ")", "Doctor", null, Set.of(Role.DOCTOR), NOW);
        when(users.findByUsernameIgnoreCase("doctor")).thenReturn(Optional.of(user));
        when(users.findById(user.getId())).thenReturn(Optional.of(user));
        when(users.saveAndFlush(any())).thenAnswer(i -> i.getArgument(0));
    }

    @AfterEach
    void tearDown() {
        SecurityContextHolder.clearContext();
    }

    private void authenticate(UUID sessionId) {
        Jwt.Builder jwt = Jwt.withTokenValue("t").header("alg", "none").subject(user.getId().toString());
        if (sessionId != null) {
            jwt.claim("sid", sessionId.toString());
        }
        SecurityContextHolder.getContext().setAuthentication(new JwtAuthenticationToken(jwt.build()));
    }

    private AuditEvent lastAudit() {
        ArgumentCaptor<AuditEvent> captor = ArgumentCaptor.forClass(AuditEvent.class);
        verify(events, org.mockito.Mockito.atLeastOnce()).publishEvent(captor.capture());
        return captor.getValue();
    }

    private static void assertProblem(Throwable e, HttpStatus status, String type) {
        ApiException api = (ApiException) e;
        assertThat(api.getStatusCode()).isEqualTo(status);
        assertThat(api.getBody().getType().toString()).isEqualTo("/problems/" + type);
    }

    // --- login -------------------------------------------------------------------------------------------------------

    @Test
    void loginIssuesATokenNamingItsSessionAndRecordsTheLoginWithoutTouchingTheVersion() {
        TokenResponse response = service.login("doctor", CURRENT, ADDRESS);

        ArgumentCaptor<RefreshToken> session = ArgumentCaptor.forClass(RefreshToken.class);
        verify(tokens).save(session.capture());
        ArgumentCaptor<JwtEncoderParameters> params = ArgumentCaptor.forClass(JwtEncoderParameters.class);
        verify(jwtEncoder).encode(params.capture());
        assertThat(params.getValue().getClaims().getClaimAsString("sid")).isEqualTo(session.getValue().getId().toString());
        assertThat(response.user().passwordChangeRequired()).isFalse();
        verify(users).recordLogin(user.getId(), NOW);
        verify(users, never()).saveAndFlush(any());
    }

    @Test
    void aLockedUserGetsTheAnswerOfWrongCredentialsAndTheAuditTellsWhy() {
        user.lock(UUID.randomUUID(), NOW);

        Throwable locked = org.assertj.core.api.Assertions.catchThrowable(() -> service.login("doctor", CURRENT, ADDRESS));
        Throwable wrong = org.assertj.core.api.Assertions.catchThrowable(() -> service.login("nobody", generated(), ADDRESS));

        assertThat(((ApiException) locked).getStatusCode()).isEqualTo(HttpStatus.UNAUTHORIZED);
        assertThat(((ApiException) locked).getBody()).isEqualTo(((ApiException) wrong).getBody());
        verify(tokens, never()).save(any());
        ArgumentCaptor<AuditEvent> captor = ArgumentCaptor.forClass(AuditEvent.class);
        verify(events, org.mockito.Mockito.times(2)).publishEvent(captor.capture());
        assertThat(captor.getAllValues()).extracting(e -> e.detail().get("reason")).containsExactly("locked", "unknown_user");
        assertThat(captor.getAllValues().getFirst().action()).isEqualTo("LOGIN_FAILED");
    }

    @Test
    void aWrongPasswordIsAuditedAsSuch() {
        assertThatThrownBy(() -> service.login("doctor", generated(), ADDRESS)).isInstanceOf(ApiException.class);
        assertThat(lastAudit().detail()).containsEntry("reason", "bad_password");
    }

    @Test
    void aPasswordLongerThanBcryptAcceptsNeverMatches() {
        String longPassword = "x".repeat(73);
        user.changePassword("bcrypt(" + longPassword + ")", NOW);
        assertThatThrownBy(() -> service.login("doctor", longPassword, ADDRESS)).isInstanceOf(ApiException.class);
    }

    @Test
    void loginWithATemporaryPasswordStillIssuesTokensAndSaysAChangeIsRequired() {
        user.resetPassword("bcrypt(" + TEMP + ")", NOW);
        assertThat(service.login("doctor", TEMP, ADDRESS).user().passwordChangeRequired()).isTrue();
    }

    // --- refresh -----------------------------------------------------------------------------------------------------

    private RefreshToken stored(String raw) {
        RefreshToken t = new RefreshToken(user.getId(), AuthService.sha256(raw), NOW.plusSeconds(3600), NOW.minusSeconds(60));
        when(tokens.findByTokenHash(AuthService.sha256(raw))).thenReturn(Optional.of(t));
        when(tokens.findUserIdByTokenHash(AuthService.sha256(raw))).thenReturn(Optional.of(user.getId()));
        when(tokens.findByTokenHashForUpdate(AuthService.sha256(raw))).thenReturn(Optional.of(t));
        when(users.lockById(user.getId())).thenReturn(Optional.of(user.getId()));
        return t;
    }

    @Test
    void refreshRotatesTheToken() {
        RefreshToken t = stored("r1");
        service.refresh("r1", null, null);
        assertThat(t.getRevokedReason()).isEqualTo(RevokedReason.ROTATED);
    }

    @Test
    void aLockedUserCannotRefreshAndThatIsNotTakenForTheft() {
        RefreshToken t = stored("r1");
        user.lock(UUID.randomUUID(), NOW);
        assertThatThrownBy(() -> service.refresh("r1", null, null)).satisfies(e ->
                assertThat(((ApiException) e).getStatusCode()).isEqualTo(HttpStatus.UNAUTHORIZED));
        assertThat(t.getRevokedReason()).isEqualTo(RevokedReason.LOCKED);
        verify(tokens, never()).revokeAllForUser(any(), any(), any());
        verify(tokens, never()).save(any());
    }

    @Test
    void replayingARotatedTokenRevokesEverySession() {
        RefreshToken t = stored("r1");
        t.revoke(NOW.minusSeconds(10), RevokedReason.ROTATED);
        assertThatThrownBy(() -> service.refresh("r1", null, null)).isInstanceOf(ApiException.class);
        verify(tokens).revokeAllForUser(user.getId(), NOW, RevokedReason.REUSE_DETECTED);
        assertThat(lastAudit().action()).isEqualTo("REFRESH_TOKEN_REUSE");
    }

    @Test
    void aTokenRevokedByAPasswordChangeIsRefusedWithoutRevokingTheOtherSessions() {
        RefreshToken t = stored("r1");
        t.revoke(NOW.minusSeconds(10), RevokedReason.PASSWORD_CHANGED);
        assertThatThrownBy(() -> service.refresh("r1", null, null)).hasMessage("Refresh token revoked");
        verify(tokens, never()).revokeAllForUser(any(), any(), any());
    }

    @Test
    void anExpiredTokenIsRefused() {
        RefreshToken t = new RefreshToken(user.getId(), AuthService.sha256("old"), NOW.minusSeconds(1), NOW.minusSeconds(99));
        when(tokens.findUserIdByTokenHash(AuthService.sha256("old"))).thenReturn(Optional.of(user.getId()));
        when(tokens.findByTokenHashForUpdate(AuthService.sha256("old"))).thenReturn(Optional.of(t));
        when(users.lockById(user.getId())).thenReturn(Optional.of(user.getId()));
        assertThatThrownBy(() -> service.refresh("old", null, null)).hasMessage("Refresh token expired");
    }

    @Test
    void logoutRevokesTheTokenAsLoggedOut() {
        RefreshToken t = stored("r1");
        service.logout("r1");
        assertThat(t.getRevokedReason()).isEqualTo(RevokedReason.LOGOUT);
    }

    @Test
    void logoutLoadsTheTokenUnderTheRowLockAndKeepsTheReasonOfARotatedOne() {
        RefreshToken t = stored("r1");
        t.revoke(NOW, RevokedReason.ROTATED);

        service.logout("r1");

        verify(tokens).findByTokenHashForUpdate(AuthService.sha256("r1"));
        verify(tokens, never()).findByTokenHash(any());
        assertThat(t.getRevokedReason()).isEqualTo(RevokedReason.ROTATED);
    }

    // --- recovery of a refresh whose answer was lost ----------------------------------------------------------------

    private static final String SECRET = "secret-" + UUID.randomUUID();
    private static final String HASH_OF_SECRET = AuthService.sha256(SECRET);
    private static final String NEXT_HASH = AuthService.sha256("next-" + UUID.randomUUID());

    /** A token rotated {@code agoSeconds} ago into an unused successor; the client left {@link #HASH_OF_SECRET}. */
    private RefreshToken rotatedInto(String raw, RefreshToken successor, long agoSeconds) {
        RefreshToken t = stored(raw);
        t.rotate(NOW.minusSeconds(agoSeconds), successor.getId(), HASH_OF_SECRET);
        when(tokens.findByIdForUpdate(successor.getId())).thenReturn(Optional.of(successor));
        return t;
    }

    private RefreshToken unusedSuccessor() {
        return new RefreshToken(user.getId(), AuthService.sha256("succ-" + UUID.randomUUID()), NOW.plusSeconds(3600),
                NOW.minusSeconds(30));
    }

    @Test
    void refreshStoresTheRecoveryHashAndTheSuccessorOnTheRotatedToken() {
        RefreshToken t = stored("r1");

        service.refresh("r1", HASH_OF_SECRET, null);

        ArgumentCaptor<RefreshToken> saved = ArgumentCaptor.forClass(RefreshToken.class);
        verify(tokens).save(saved.capture());
        assertThat(t.getReplacedBy()).isEqualTo(saved.getValue().getId());
        assertThat(t.getRecoveryHash()).isEqualTo(HASH_OF_SECRET);
        assertThat(t.getRevokedReason()).isEqualTo(RevokedReason.ROTATED);
    }

    @Test
    void theUserRowIsLockedBeforeTheTokenRow() {
        stored("r1");

        service.refresh("r1", null, null);

        var order = org.mockito.Mockito.inOrder(users, tokens);
        order.verify(tokens).findUserIdByTokenHash(AuthService.sha256("r1"));
        order.verify(users).lockById(user.getId());
        order.verify(tokens).findByTokenHashForUpdate(AuthService.sha256("r1"));
    }

    @Test
    void aRecoveryLocksTheUserThenTheRotatedTokenThenItsSuccessor() {
        RefreshToken successor = unusedSuccessor();
        rotatedInto("r1", successor, 10);

        service.refresh("r1", NEXT_HASH, List.of(SECRET));

        var order = org.mockito.Mockito.inOrder(users, tokens);
        order.verify(tokens).findUserIdByTokenHash(AuthService.sha256("r1"));
        order.verify(users).lockById(user.getId());
        order.verify(tokens).findByTokenHashForUpdate(AuthService.sha256("r1"));
        order.verify(tokens).findByIdForUpdate(successor.getId());
    }

    @Test
    void aLostAnswerIsRecoveredWithinTheWindowAndTheUnusedSuccessorIsRevoked() {
        RefreshToken successor = unusedSuccessor();
        RefreshToken t = rotatedInto("r1", successor, 60);

        TokenResponse response = service.refresh("r1", NEXT_HASH, List.of(SECRET));

        assertThat(response.refreshToken()).isNotBlank();
        assertThat(successor.getRevokedReason()).isEqualTo(RevokedReason.ROTATED);
        ArgumentCaptor<RefreshToken> saved = ArgumentCaptor.forClass(RefreshToken.class);
        verify(tokens).save(saved.capture());
        assertThat(t.getReplacedBy()).isEqualTo(saved.getValue().getId());
        assertThat(t.getRecoveryHash()).isEqualTo(NEXT_HASH);
        verify(tokens, never()).revokeAllForUser(any(), any(), any());
        AuditEvent audit = lastAudit();
        assertThat(audit.action()).isEqualTo("REFRESH_TOKEN_RECOVERED");
        assertThat(audit.outcome()).isEqualTo(Outcome.SUCCESS);
    }

    @Test
    void theRecoveryWindowRunsFromTheFirstRotation() {
        RefreshToken successor = unusedSuccessor();
        rotatedInto("r1", successor, WINDOW.toSeconds() - 1);

        assertThat(service.refresh("r1", null, List.of(SECRET)).refreshToken()).isNotBlank();
    }

    @Test
    void afterTheWindowARotatedTokenIsReuseEvenWithTheRightSecret() {
        RefreshToken successor = unusedSuccessor();
        rotatedInto("r1", successor, WINDOW.toSeconds() + 1);

        assertThatThrownBy(() -> service.refresh("r1", null, List.of(SECRET))).hasMessage("Refresh token already used");

        verify(tokens).revokeAllForUser(user.getId(), NOW, RevokedReason.REUSE_DETECTED);
        assertThat(lastAudit().action()).isEqualTo("REFRESH_TOKEN_REUSE");
    }

    @Test
    void exactlyAtTheEndOfTheWindowItIsReuse() {
        rotatedInto("r1", unusedSuccessor(), WINDOW.toSeconds());

        assertThatThrownBy(() -> service.refresh("r1", null, List.of(SECRET))).hasMessage("Refresh token already used");

        verify(tokens).revokeAllForUser(user.getId(), NOW, RevokedReason.REUSE_DETECTED);
    }

    @Test
    void aWrongSecretIsReuse() {
        rotatedInto("r1", unusedSuccessor(), 10);

        assertThatThrownBy(() -> service.refresh("r1", null, List.of("not-" + SECRET))).hasMessage("Refresh token already used");

        verify(tokens).revokeAllForUser(user.getId(), NOW, RevokedReason.REUSE_DETECTED);
    }

    @Test
    void aRotatedTokenWithoutASecretIsReuse() {
        rotatedInto("r1", unusedSuccessor(), 10);

        assertThatThrownBy(() -> service.refresh("r1", NEXT_HASH, null)).hasMessage("Refresh token already used");

        verify(tokens).revokeAllForUser(user.getId(), NOW, RevokedReason.REUSE_DETECTED);
    }

    @Test
    void aSuccessorThatWasAlreadyUsedMakesItReuse() {
        RefreshToken successor = unusedSuccessor();
        successor.revoke(NOW.minusSeconds(5), RevokedReason.ROTATED);
        rotatedInto("r1", successor, 10);

        assertThatThrownBy(() -> service.refresh("r1", null, List.of(SECRET))).hasMessage("Refresh token already used");

        verify(tokens).revokeAllForUser(user.getId(), NOW, RevokedReason.REUSE_DETECTED);
    }

    @Test
    void aSecondRecoveryWithTheSameSecretIsReuse() {
        rotatedInto("r1", unusedSuccessor(), 10);
        service.refresh("r1", NEXT_HASH, List.of(SECRET));
        ArgumentCaptor<RefreshToken> saved = ArgumentCaptor.forClass(RefreshToken.class);
        verify(tokens).save(saved.capture());
        // the new successor is unused, so that only the hash on the token can refuse the secret
        when(tokens.findByIdForUpdate(saved.getValue().getId())).thenReturn(Optional.of(saved.getValue()));

        assertThatThrownBy(() -> service.refresh("r1", null, List.of(SECRET))).hasMessage("Refresh token already used");

        verify(tokens).revokeAllForUser(user.getId(), NOW, RevokedReason.REUSE_DETECTED);
    }

    @Test
    void recoveringWithTheHashOfTheSecretJustUsedIsReuse() {
        RefreshToken t = rotatedInto("r1", unusedSuccessor(), 10);

        assertThatThrownBy(() -> service.refresh("r1", HASH_OF_SECRET, List.of(SECRET))).hasMessage("Refresh token already used");

        verify(tokens).revokeAllForUser(user.getId(), NOW, RevokedReason.REUSE_DETECTED);
        assertThat(lastAudit().action()).isEqualTo("REFRESH_TOKEN_REUSE");
        verify(tokens, never()).save(any());
        assertThat(t.getRecoveryHash()).isEqualTo(HASH_OF_SECRET);
    }

    @Test
    void aSecretSentWithATokenThatWasNotRotatedIsIgnored() {
        RefreshToken t = stored("r1");

        TokenResponse response = service.refresh("r1", NEXT_HASH, List.of(SECRET));

        assertThat(response.refreshToken()).isNotBlank();
        assertThat(t.getRevokedReason()).isEqualTo(RevokedReason.ROTATED);
        assertThat(t.getRecoveryHash()).isEqualTo(NEXT_HASH);
        verify(events, never()).publishEvent(any(AuditEvent.class));
    }

    @Test
    void aTokenRotatedWithoutARecoveryHashCannotBeRecovered() {
        RefreshToken t = stored("r1");
        RefreshToken successor = unusedSuccessor();
        t.rotate(NOW.minusSeconds(10), successor.getId(), null);
        when(tokens.findByIdForUpdate(successor.getId())).thenReturn(Optional.of(successor));

        assertThatThrownBy(() -> service.refresh("r1", null, List.of(SECRET))).hasMessage("Refresh token already used");
    }

    @Test
    void noAuditEventCarriesATokenASecretOrAHash() {
        RefreshToken successor = unusedSuccessor();
        RefreshToken t = rotatedInto("r1", successor, 10);

        service.refresh("r1", NEXT_HASH, List.of(SECRET));
        assertThatThrownBy(() -> service.refresh("r1", null, List.of(SECRET)));

        ArgumentCaptor<AuditEvent> captor = ArgumentCaptor.forClass(AuditEvent.class);
        verify(events, org.mockito.Mockito.atLeastOnce()).publishEvent(captor.capture());
        for (AuditEvent e : captor.getAllValues()) {
            String all = e.toString();
            for (String secret : List.of(SECRET, HASH_OF_SECRET, NEXT_HASH, AuthService.sha256("r1"),
                    t.getTokenHash())) {
                assertThat(all).doesNotContain(secret);
            }
        }
    }

    // --- recovery with a list of secrets ---------------------------------------------------------------------------

    private static final String SECRET_2 = "secret2-" + UUID.randomUUID();
    private static final String HASH_OF_SECRET_2 = AuthService.sha256(SECRET_2);
    private static final String SECRET_3 = "secret3-" + UUID.randomUUID();
    private static final String THIRD_HASH = AuthService.sha256("third-" + UUID.randomUUID());

    /** Sends a recovery and returns the successor it issued, made recoverable by the next request. */
    private RefreshToken recoverAndStubNewSuccessor(String raw, String nextHash, List<String> secrets) {
        service.refresh(raw, nextHash, secrets);
        ArgumentCaptor<RefreshToken> saved = ArgumentCaptor.forClass(RefreshToken.class);
        verify(tokens, org.mockito.Mockito.atLeastOnce()).save(saved.capture());
        RefreshToken successor = saved.getValue();
        when(tokens.findByIdForUpdate(successor.getId())).thenReturn(Optional.of(successor));
        return successor;
    }

    @Test
    void whenTheSecondRefreshNeverArrivedTheListHoldsTheSecretOfTheFirstOne() {
        RefreshToken successor = unusedSuccessor();
        rotatedInto("r1", successor, 60);

        // the first answer was lost, the second send never reached the server: its secret is only in the list
        TokenResponse response = service.refresh("r1", THIRD_HASH, List.of(SECRET, SECRET_2));

        assertThat(response.refreshToken()).isNotBlank();
        assertThat(successor.getRevokedReason()).isEqualTo(RevokedReason.ROTATED);
        assertThat(lastAudit().action()).isEqualTo("REFRESH_TOKEN_RECOVERED");
        verify(tokens, never()).revokeAllForUser(any(), any(), any());
    }

    @Test
    void whenTheSecondRefreshArrivedButItsAnswerWasLostTheNewestSecretOpensIt() {
        rotatedInto("r1", unusedSuccessor(), 60);
        recoverAndStubNewSuccessor("r1", HASH_OF_SECRET_2, List.of(SECRET));

        TokenResponse response = service.refresh("r1", THIRD_HASH, List.of(SECRET, SECRET_2));

        assertThat(response.refreshToken()).isNotBlank();
        verify(tokens, never()).revokeAllForUser(any(), any(), any());
    }

    @Test
    void aSpentSecretAloneIsReuseAfterTheRecoveryItOpened() {
        rotatedInto("r1", unusedSuccessor(), 60);
        recoverAndStubNewSuccessor("r1", HASH_OF_SECRET_2, List.of(SECRET));

        assertThatThrownBy(() -> service.refresh("r1", null, List.of(SECRET))).hasMessage("Refresh token already used");

        verify(tokens).revokeAllForUser(user.getId(), NOW, RevokedReason.REUSE_DETECTED);
        assertThat(lastAudit().action()).isEqualTo("REFRESH_TOKEN_REUSE");
    }

    @Test
    void theWholeListIsReuseAfterTheRecoveryTheSecondSecretOpened() {
        rotatedInto("r1", unusedSuccessor(), 60);
        recoverAndStubNewSuccessor("r1", HASH_OF_SECRET_2, List.of(SECRET));
        recoverAndStubNewSuccessor("r1", THIRD_HASH, List.of(SECRET, SECRET_2));

        assertThatThrownBy(() -> service.refresh("r1", null, List.of(SECRET, SECRET_2)))
                .hasMessage("Refresh token already used");

        verify(tokens).revokeAllForUser(user.getId(), NOW, RevokedReason.REUSE_DETECTED);
    }

    @ParameterizedTest
    @ValueSource(ints = {0, 1, 2})
    void armingTheHashOfAnyPresentedSecretOnARotatedTokenIsReuse(int position) {
        rotatedInto("r1", unusedSuccessor(), 10);
        List<String> secrets = List.of(SECRET, SECRET_2, SECRET_3);
        String armed = AuthService.sha256(secrets.get(position));

        assertThatThrownBy(() -> service.refresh("r1", armed, secrets)).hasMessage("Refresh token already used");

        verify(tokens).revokeAllForUser(user.getId(), NOW, RevokedReason.REUSE_DETECTED);
        verify(tokens, never()).save(any());
    }

    @ParameterizedTest
    @ValueSource(ints = {0, 1, 2})
    void armingTheHashOfAnyPresentedSecretOnATokenNeverRotatedIsABadRequestThatChangesNothing(int position) {
        RefreshToken t = stored("r1");
        List<String> secrets = List.of(SECRET, SECRET_2, SECRET_3);
        String armed = AuthService.sha256(secrets.get(position));

        assertThatThrownBy(() -> service.refresh("r1", armed, secrets)).satisfies(e -> {
            assertThat(((ApiException) e).getStatusCode()).isEqualTo(HttpStatus.BAD_REQUEST);
            assertThat(((ApiException) e).getBody().getDetail()).isEqualTo("Invalid refresh request");
        });

        assertThat(t.isRevoked()).isFalse();
        assertThat(t.getReplacedBy()).isNull();
        verify(tokens, never()).save(any());
        verify(tokens, never()).revokeAllForUser(any(), any(), any());
        verify(events, never()).publishEvent(any(AuditEvent.class));
    }

    @Test
    void aTokenNeverRotatedStillGetsItsOtherRefusalsBeforeTheArmingCheck() {
        RefreshToken revoked = stored("r1");
        revoked.revoke(NOW.minusSeconds(10), RevokedReason.LOGOUT);

        assertThatThrownBy(() -> service.refresh("r1", HASH_OF_SECRET, List.of(SECRET)))
                .hasMessage("Refresh token revoked");
    }

    @Test
    void aTokenNeverRotatedIgnoresTheListAndStoresTheNewHash() {
        RefreshToken t = stored("r1");

        TokenResponse response = service.refresh("r1", NEXT_HASH, List.of(SECRET, SECRET_2));

        assertThat(response.refreshToken()).isNotBlank();
        assertThat(t.getRecoveryHash()).isEqualTo(NEXT_HASH);
        verify(events, never()).publishEvent(any(AuditEvent.class));
    }

    @Test
    void aRecoveryDoesNotExtendTheWindow() {
        RefreshToken t = rotatedInto("r1", unusedSuccessor(), 60);

        recoverAndStubNewSuccessor("r1", HASH_OF_SECRET_2, List.of(SECRET));

        assertThat(t.getRevokedAt()).isEqualTo(NOW.minusSeconds(60));
        // the new hash opens a recovery until two minutes after the first rotation, and not a second longer
        Instant firstRotation = NOW.minusSeconds(60);
        assertThat(t.canRecover(List.of(HASH_OF_SECRET_2), firstRotation.plusSeconds(WINDOW.toSeconds() - 1), WINDOW)).isTrue();
        assertThat(t.canRecover(List.of(HASH_OF_SECRET_2), firstRotation.plus(WINDOW), WINDOW)).isFalse();
    }

    @Test
    void aListIsRefusedAtTheEndOfTheWindowAndAfterIt() {
        rotatedInto("r1", unusedSuccessor(), WINDOW.toSeconds());

        assertThatThrownBy(() -> service.refresh("r1", THIRD_HASH, List.of(SECRET, SECRET_2)))
                .hasMessage("Refresh token already used");
        verify(tokens).revokeAllForUser(user.getId(), NOW, RevokedReason.REUSE_DETECTED);
    }

    @Test
    void aListOfWrongSecretsIsReuseWhileTheSuccessorIsStillUnused() {
        RefreshToken successor = unusedSuccessor();
        rotatedInto("r1", successor, 10);

        assertThatThrownBy(() -> service.refresh("r1", null, List.of("x-" + SECRET, "y-" + SECRET)))
                .hasMessage("Refresh token already used");

        verify(tokens).revokeAllForUser(user.getId(), NOW, RevokedReason.REUSE_DETECTED);
        assertThat(successor.isRevoked()).isFalse();
    }

    @Test
    void anEmptyListIsReuseWhileTheSuccessorIsStillUnused() {
        RefreshToken successor = unusedSuccessor();
        rotatedInto("r1", successor, 10);

        assertThatThrownBy(() -> service.refresh("r1", null, List.of())).hasMessage("Refresh token already used");

        verify(tokens).revokeAllForUser(user.getId(), NOW, RevokedReason.REUSE_DETECTED);
        assertThat(successor.isRevoked()).isFalse();
    }

    @Test
    void theRightSecretIsReuseOnceTheSuccessorWasUsed() {
        RefreshToken used = unusedSuccessor();
        used.revoke(NOW.minusSeconds(5), RevokedReason.ROTATED);
        rotatedInto("r1", used, 10);

        assertThatThrownBy(() -> service.refresh("r1", null, List.of(SECRET))).hasMessage("Refresh token already used");

        verify(tokens).revokeAllForUser(user.getId(), NOW, RevokedReason.REUSE_DETECTED);
    }

    @Test
    void noAuditEventHoldsAnyValueOfAListRequest() {
        RefreshToken successor = unusedSuccessor();
        rotatedInto("r1", successor, 10);
        service.refresh("r1", THIRD_HASH, List.of(SECRET, SECRET_2));
        assertThatThrownBy(() -> service.refresh("r1", null, List.of(SECRET_3)));

        ArgumentCaptor<AuditEvent> captor = ArgumentCaptor.forClass(AuditEvent.class);
        verify(events, org.mockito.Mockito.atLeastOnce()).publishEvent(captor.capture());
        for (AuditEvent e : captor.getAllValues()) {
            for (String value : List.of(SECRET, SECRET_2, SECRET_3, HASH_OF_SECRET, HASH_OF_SECRET_2, THIRD_HASH,
                    AuthService.sha256("r1"))) {
                assertThat(e.toString()).doesNotContain(value);
            }
        }
    }

    // --- access ------------------------------------------------------------------------------------------------------

    private static AccountState state(String status, boolean changeRequired) {
        return new AccountState() {
            @Override
            public String getStatus() {
                return status;
            }

            @Override
            public boolean getPasswordChangeRequired() {
                return changeRequired;
            }
        };
    }

    @Test
    void accessFollowsTheCurrentStateOfTheAccount() {
        UUID id = UUID.randomUUID();
        when(users.findAccountState(id)).thenReturn(Optional.of(state("ACTIVE", false)));
        assertThat(service.access(id)).isEqualTo(AccountAccess.FULL);
        when(users.findAccountState(id)).thenReturn(Optional.of(state("ACTIVE", true)));
        assertThat(service.access(id)).isEqualTo(AccountAccess.PASSWORD_CHANGE_ONLY);
        when(users.findAccountState(id)).thenReturn(Optional.of(state("LOCKED", true)));
        assertThat(service.access(id)).isEqualTo(AccountAccess.NONE);
        when(users.findAccountState(id)).thenReturn(Optional.empty());
        assertThat(service.access(id)).isEqualTo(AccountAccess.NONE);
    }

    // --- change password ---------------------------------------------------------------------------------------------

    @Test
    void aWrongCurrentPasswordIsA422NotA401() {
        authenticate(null);
        assertThatThrownBy(() -> service.changePassword(user.getId(), generated(), NEXT))
                .satisfies(e -> assertProblem(e, HttpStatus.UNPROCESSABLE_CONTENT, "wrong-current-password"));
        assertThat(user.getPasswordHash()).isEqualTo("bcrypt(" + CURRENT + ")");
        assertThat(lastAudit().outcome()).isEqualTo(Outcome.FAILURE);
        assertThat(lastAudit().detail()).containsEntry("reason", "wrong_current_password");
    }

    @Test
    void theNewPasswordMustMeetThePolicyAndEveryBrokenRuleIsListed() {
        authenticate(null);
        assertThatThrownBy(() -> service.changePassword(user.getId(), CURRENT, "doctor"))
                .satisfies(e -> {
                    assertProblem(e, HttpStatus.UNPROCESSABLE_CONTENT, "password-policy");
                    assertThat(((ApiException) e).getBody().getProperties())
                            .containsEntry("violations", List.of("TOO_SHORT", "NO_DIGIT", "CONTAINS_USERNAME"));
                });
        assertThat(lastAudit().toString()).doesNotContain(CURRENT);
    }

    @Test
    void theNewPasswordMustDifferFromTheCurrentOne() {
        authenticate(null);
        assertThatThrownBy(() -> service.changePassword(user.getId(), CURRENT, CURRENT))
                .satisfies(e -> assertThat(((ApiException) e).getBody().getProperties())
                        .containsEntry("violations", List.of("SAME_AS_CURRENT")));
    }

    @Test
    void aChangeKeepsTheCurrentSessionAndRevokesTheOthers() {
        UUID sid = UUID.randomUUID();
        authenticate(sid);
        user.resetPassword("bcrypt(" + CURRENT + ")", NOW.minusSeconds(60));
        when(tokens.revokeOthersForUser(user.getId(), sid, NOW, RevokedReason.PASSWORD_CHANGED)).thenReturn(3);

        service.changePassword(user.getId(), CURRENT, NEXT);

        assertThat(user.getPasswordHash()).isEqualTo("bcrypt(" + NEXT + ")");
        assertThat(user.isPasswordChangeRequired()).isFalse();
        verify(tokens, never()).revokeAllForUser(any(), any(), any());
        AuditEvent audit = lastAudit();
        assertThat(audit.action()).isEqualTo("PASSWORD_CHANGED");
        assertThat(audit.outcome()).isEqualTo(Outcome.SUCCESS);
        assertThat(audit.detail()).containsEntry("otherSessionsRevoked", 3);
        assertThat(audit.toString()).doesNotContain(NEXT).doesNotContain("bcrypt");
    }

    @Test
    void withoutASessionIdEverySessionIsRevoked() {
        authenticate(null);
        service.changePassword(user.getId(), CURRENT, NEXT);
        verify(tokens).revokeAllForUser(user.getId(), NOW, RevokedReason.PASSWORD_CHANGED);
    }

    // --- throttling --------------------------------------------------------------------------------------------------

    private static String generated() {
        return "pw-" + UUID.randomUUID();
    }

    @Test
    void aRefusedSignInRunsNoPasswordCheckNoLookupAndWritesNoAudit() {
        when(throttle.admitLogin("doctor", ADDRESS)).thenThrow(ApiException.tooManyAttempts(60));

        assertThatThrownBy(() -> service.login("doctor", generated(), ADDRESS))
                .satisfies(e -> assertThat(((ApiException) e).getStatusCode()).isEqualTo(HttpStatus.TOO_MANY_REQUESTS));

        verify(encoder, never()).matches(anyString(), anyString());
        verify(users, never()).findByUsernameIgnoreCase(anyString());
        verify(events, never()).publishEvent(any(Object.class));
    }

    @Test
    void aWrongPasswordIsCountedForTheUserBeforeThe401() {
        assertThatThrownBy(() -> service.login("doctor", generated(), ADDRESS)).satisfies(e ->
                assertThat(((ApiException) e).getStatusCode()).isEqualTo(HttpStatus.UNAUTHORIZED));

        verify(attempt).failed(user.getId(), "doctor");
        verify(attempt, never()).succeeded();
    }

    @Test
    void anUnknownUserIsCountedWithoutAnId() {
        assertThatThrownBy(() -> service.login("nobody", generated(), ADDRESS)).isInstanceOf(ApiException.class);

        verify(attempt).failed(null, "nobody");
    }

    @Test
    void aLockedUserIsCountedLikeAWrongPassword() {
        user.lock(UUID.randomUUID(), NOW);

        assertThatThrownBy(() -> service.login("doctor", CURRENT, ADDRESS)).isInstanceOf(ApiException.class);

        verify(attempt).failed(user.getId(), "doctor");
    }

    @Test
    void aPasswordOver72BytesIsCounted() {
        assertThatThrownBy(() -> service.login("doctor", "x".repeat(73), ADDRESS)).isInstanceOf(ApiException.class);

        verify(attempt).failed(user.getId(), "doctor");
    }

    @Test
    void theRightPasswordClearsWhatASuccessClears() {
        TokenResponse response = service.login("doctor", CURRENT, ADDRESS);

        assertThat(response.accessToken()).isNotNull();
        verify(attempt).succeeded();
        verify(attempt, never()).failed(any(), anyString());
    }

    @Test
    void aRefusedPasswordChangeChangesNothing() {
        authenticate(null);
        when(throttle.admitPasswordChange(user.getId())).thenThrow(ApiException.tooManyAttempts(60));

        assertThatThrownBy(() -> service.changePassword(user.getId(), CURRENT, NEXT))
                .satisfies(e -> assertThat(((ApiException) e).getStatusCode()).isEqualTo(HttpStatus.TOO_MANY_REQUESTS));

        assertThat(user.getPasswordHash()).isEqualTo("bcrypt(" + CURRENT + ")");
        verify(encoder, never()).matches(anyString(), anyString());
    }

    @Test
    void aWrongCurrentPasswordIsCountedForTheSignedInUser() {
        authenticate(null);

        assertThatThrownBy(() -> service.changePassword(user.getId(), generated(), NEXT))
                .isInstanceOf(ApiException.class);

        verify(attempt).failed(user.getId(), "doctor");
    }

    @Test
    void aPolicyViolationNeitherCountsNorClears() {
        authenticate(null);

        assertThatThrownBy(() -> service.changePassword(user.getId(), CURRENT, "doctor"))
                .isInstanceOf(ApiException.class);

        verify(attempt, never()).failed(any(), anyString());
        verify(attempt, never()).succeeded();
    }

    @Test
    void aSuccessfulChangeClearsTheCounter() {
        authenticate(null);

        service.changePassword(user.getId(), CURRENT, NEXT);

        verify(attempt).succeeded();
    }
}
