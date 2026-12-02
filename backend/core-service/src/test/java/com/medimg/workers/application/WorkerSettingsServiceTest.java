package com.medimg.workers.application;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.atLeastOnce;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.beans.BeanUtils;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.dao.OptimisticLockingFailureException;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.security.oauth2.jwt.Jwt;
import org.springframework.security.oauth2.server.resource.authentication.JwtAuthenticationToken;
import org.springframework.test.util.ReflectionTestUtils;

import com.medimg.identity.application.UserDirectory;
import com.medimg.identity.application.UserRef;
import com.medimg.shared.audit.AuditEvent;
import com.medimg.shared.web.ApiException;
import com.medimg.workers.application.WorkerSettingsDtos.QueueSettingsDto;
import com.medimg.workers.application.WorkerSettingsDtos.UpdateQueueSettings;
import com.medimg.workers.domain.QueueSettings;
import com.medimg.workers.infrastructure.QueueSettingsRepository;

class WorkerSettingsServiceTest {

    private static final Instant NOW = Instant.parse("2026-12-02T10:00:00Z");

    private final QueueSettingsRepository repository = mock(QueueSettingsRepository.class);
    private final UserDirectory directory = mock(UserDirectory.class);
    private final ApplicationEventPublisher events = mock(ApplicationEventPublisher.class);
    private final WorkerSettingsService service = new WorkerSettingsService(repository, directory, events,
            Clock.fixed(NOW, ZoneOffset.UTC));
    private final UUID admin = UUID.randomUUID();
    private final QueueSettings ai = row("AI");
    private final QueueSettings ingest = row("INGEST");

    @BeforeEach
    void setUp() {
        Jwt jwt = Jwt.withTokenValue("t").header("alg", "none").subject(admin.toString())
                .claim("preferred_username", "boss").build();
        SecurityContextHolder.getContext().setAuthentication(new JwtAuthenticationToken(jwt));
        when(repository.findById("AI")).thenReturn(Optional.of(ai));
        when(repository.findById("INGEST")).thenReturn(Optional.of(ingest));
        when(repository.saveAndFlush(any())).thenAnswer(i -> i.getArgument(0));
        when(directory.find(any())).thenReturn(Map.of(admin, new UserRef(admin, "Boss Admin")));
    }

    @AfterEach
    void tearDown() {
        SecurityContextHolder.clearContext();
    }

    @Test
    void pauseRecordsWhoAndWhenAuditsAndAnnouncesTheChange() {
        QueueSettingsDto dto = service.update(WorkerQueue.AI, new UpdateQueueSettings(true, null, null, 0L));

        assertThat(ai.isPaused()).isTrue();
        assertThat(ai.getPausedAt()).isEqualTo(NOW);
        assertThat(ai.getPausedBy()).isEqualTo(admin);
        assertThat(dto.paused()).isTrue();
        assertThat(dto.pausedBy().fullName()).isEqualTo("Boss Admin");
        AuditEvent audit = onlyAudit();
        assertThat(audit.action()).isEqualTo("WORKER_SETTINGS_CHANGED");
        assertThat(audit.resourceType()).isEqualTo("WORKER_QUEUE");
        assertThat(audit.resourceId()).isEqualTo("AI");
        assertThat(audit.detail()).isEqualTo(Map.of("paused", Map.of("from", false, "to", true)));
        verify(events).publishEvent(new WorkerSettingsChanged(WorkerQueue.AI));
    }

    @Test
    void resumeStampsTheResumeAndClearsThePause() {
        ai.pause(admin, NOW.minusSeconds(600));

        service.update(WorkerQueue.AI, new UpdateQueueSettings(false, null, null, 0L));

        assertThat(ai.isPaused()).isFalse();
        assertThat(ai.getResumedAt()).isEqualTo(NOW);
        assertThat(ai.getPausedAt()).isNull();
        assertThat(ai.getPausedBy()).isNull();
        assertThat(onlyAudit().detail()).isEqualTo(Map.of("paused", Map.of("from", true, "to", false)));
        verify(events).publishEvent(new WorkerSettingsChanged(WorkerQueue.AI));
    }

    @Test
    void sameValueChangesNothingAndIsNotAudited() {
        QueueSettingsDto dto = service.update(WorkerQueue.AI, new UpdateQueueSettings(false, null, null, 0L));

        assertThat(dto.paused()).isFalse();
        verify(repository, never()).saveAndFlush(any());
        verifyNoInteractions(events);
    }

    @Test
    void staleVersionIsRefusedAndNothingHappens() {
        ReflectionTestUtils.setField(ai, "version", 3L);

        assertThatThrownBy(() -> service.update(WorkerQueue.AI, new UpdateQueueSettings(true, null, null, 2L)))
                .isInstanceOf(OptimisticLockingFailureException.class);

        assertThat(ai.isPaused()).isFalse();
        verify(repository, never()).saveAndFlush(any());
        verifyNoInteractions(events);
    }

    @Test
    void threadsAreStoredAuditedWithOnlyTheirFieldAndAnnounced() {
        QueueSettingsDto dto = service.update(WorkerQueue.AI, new UpdateQueueSettings(false, 2, null, 0L));

        assertThat(ai.getThreads()).isEqualTo(2);
        assertThat(ai.isPaused()).isFalse();
        assertThat(ai.getUpdatedBy()).isEqualTo(admin);
        assertThat(ai.getUpdatedAt()).isEqualTo(NOW);
        assertThat(dto.threads()).isEqualTo(2);
        verify(repository).saveAndFlush(ai);
        assertThat(onlyAudit().detail()).isEqualTo(Map.of("threads", change(null, 2)));
        verify(events).publishEvent(new WorkerSettingsChanged(WorkerQueue.AI));
    }

    @Test
    void clearingThreadsIsAChange() {
        ReflectionTestUtils.setField(ai, "threads", 2);

        QueueSettingsDto dto = service.update(WorkerQueue.AI, new UpdateQueueSettings(false, null, null, 0L));

        assertThat(ai.getThreads()).isNull();
        assertThat(dto.threads()).isNull();
        assertThat(onlyAudit().detail()).isEqualTo(Map.of("threads", change(2, null)));
    }

    @Test
    void threadsAndMemoryTogetherSaveOnceAndAuditBothFields() {
        service.update(WorkerQueue.AI, new UpdateQueueSettings(false, 3, 1L << 30, 0L));

        verify(repository, times(1)).saveAndFlush(ai);
        assertThat(ai.getThreads()).isEqualTo(3);
        assertThat(ai.getMinFreeMemoryBytes()).isEqualTo(1L << 30);
        assertThat(onlyAudit().detail()).containsOnlyKeys("threads", "minFreeMemoryBytes");
        verify(events, times(1)).publishEvent(new WorkerSettingsChanged(WorkerQueue.AI));
    }

    @Test
    void sameThreadsChangeNothingAndAreNotAudited() {
        ReflectionTestUtils.setField(ai, "threads", 2);

        service.update(WorkerQueue.AI, new UpdateQueueSettings(false, 2, null, 0L));

        verify(repository, never()).saveAndFlush(any());
        verifyNoInteractions(events);
    }

    @Test
    void theMemoryGuardIsStoredAuditedWithOnlyItsFieldAndAnnounced() {
        QueueSettingsDto dto = service.update(WorkerQueue.AI, new UpdateQueueSettings(false, null, 6_442_450_944L, 0L));

        assertThat(ai.getMinFreeMemoryBytes()).isEqualTo(6_442_450_944L);
        assertThat(ai.isPaused()).isFalse();
        assertThat(ai.getUpdatedBy()).isEqualTo(admin);
        assertThat(ai.getUpdatedAt()).isEqualTo(NOW);
        assertThat(dto.minFreeMemoryBytes()).isEqualTo(6_442_450_944L);
        verify(repository).saveAndFlush(ai);
        assertThat(onlyAudit().detail())
                .isEqualTo(Map.of("minFreeMemoryBytes", change(null, 6_442_450_944L)));
        verify(events).publishEvent(new WorkerSettingsChanged(WorkerQueue.AI));
    }

    @Test
    void clearingTheMemoryGuardIsAChange() {
        ai.setMinFreeMemoryBytes(1L << 30, admin, NOW.minusSeconds(60));

        service.update(WorkerQueue.AI, new UpdateQueueSettings(false, null, null, 0L));

        assertThat(ai.getMinFreeMemoryBytes()).isNull();
        assertThat(onlyAudit().detail().get("minFreeMemoryBytes")).isEqualTo(change(1L << 30, null));
    }

    @Test
    void pausingAndSettingTheGuardTogetherSavesOnceAndAuditsBothFields() {
        service.update(WorkerQueue.AI, new UpdateQueueSettings(true, null, 1L << 30, 0L));

        verify(repository).saveAndFlush(ai);
        assertThat(ai.isPaused()).isTrue();
        assertThat(ai.getMinFreeMemoryBytes()).isEqualTo(1L << 30);
        assertThat(onlyAudit().detail()).containsOnlyKeys("paused", "minFreeMemoryBytes");
        verify(events, times(1)).publishEvent(new WorkerSettingsChanged(WorkerQueue.AI));
    }

    @Test
    void sameMemoryGuardChangesNothingAndIsNotAudited() {
        ai.setMinFreeMemoryBytes(1L << 30, admin, NOW.minusSeconds(60));

        service.update(WorkerQueue.AI, new UpdateQueueSettings(false, null, 1L << 30, 0L));

        verify(repository, never()).saveAndFlush(any());
        verifyNoInteractions(events);
    }

    @Test
    void ingestQueueRefusesThreadsAndMemory() {
        assertThatThrownBy(() -> service.update(WorkerQueue.INGEST, new UpdateQueueSettings(false, null, 1L << 30, 0L)))
                .isInstanceOfSatisfying(ApiException.class, e -> assertThat(e.getStatusCode().value()).isEqualTo(422));
        assertThat(ingest.getMinFreeMemoryBytes()).isNull();
        assertThatThrownBy(() -> service.update(WorkerQueue.INGEST, new UpdateQueueSettings(true, 2, null, 0L)))
                .isInstanceOfSatisfying(ApiException.class, e -> {
                    assertThat(e.getStatusCode().value()).isEqualTo(422);
                    assertThat(e.getBody().getDetail()).contains("only to the AI queue");
                });
    }

    @Test
    void settingsNameWhoPausedEachQueue() {
        ingest.pause(admin, NOW);

        var dto = service.settings();

        assertThat(dto.ai().paused()).isFalse();
        assertThat(dto.ai().pausedBy()).isNull();
        assertThat(dto.ingest().paused()).isTrue();
        assertThat(dto.ingest().pausedBy()).isEqualTo(new UserRef(admin, "Boss Admin"));
        verify(directory).find(List.of(admin));
    }

    @Test
    void stateAnswersOnlyThePausedFlags() {
        ingest.pause(admin, NOW);

        var state = service.state();

        assertThat(state.aiPaused()).isFalse();
        assertThat(state.ingestPaused()).isTrue();
    }

    @Test
    void pauseStateCarriesTheLastResume() {
        ai.pause(admin, NOW.minusSeconds(60));
        ai.resume(admin, NOW);

        assertThat(service.pauseState(WorkerQueue.AI)).isEqualTo(new PauseState(false, NOW));
    }

    private static Map<String, Object> change(Object from, Object to) {
        Map<String, Object> change = new HashMap<>();
        change.put("from", from);
        change.put("to", to);
        return change;
    }

    private AuditEvent onlyAudit() {
        ArgumentCaptor<Object> captor = ArgumentCaptor.forClass(Object.class);
        verify(events, atLeastOnce()).publishEvent(captor.capture());
        List<AuditEvent> audits = captor.getAllValues().stream().filter(AuditEvent.class::isInstance)
                .map(AuditEvent.class::cast).toList();
        assertThat(audits).hasSize(1);
        return audits.getFirst();
    }

    private static QueueSettings row(String queue) {
        QueueSettings row = BeanUtils.instantiateClass(QueueSettings.class);
        ReflectionTestUtils.setField(row, "queue", queue);
        ReflectionTestUtils.setField(row, "updatedAt", NOW.minusSeconds(3600));
        return row;
    }
}
