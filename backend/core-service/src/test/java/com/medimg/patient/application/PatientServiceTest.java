package com.medimg.patient.application;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

import java.net.URI;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.data.domain.PageImpl;
import org.springframework.data.domain.PageRequest;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.security.oauth2.jwt.Jwt;
import org.springframework.security.oauth2.server.resource.authentication.JwtAuthenticationToken;

import com.medimg.patient.application.CaseStudiesPort.CaseStudies;
import com.medimg.patient.application.CaseStudiesPort.LatestStudy;
import com.medimg.patient.application.LastAiRunPort.LastRun;
import com.medimg.patient.application.PatientService.CreatePatient;
import com.medimg.patient.application.PatientService.MarkSample;
import com.medimg.patient.domain.Patient;
import com.medimg.patient.domain.Sample;
import com.medimg.patient.infrastructure.PatientRepository;
import com.medimg.shared.web.ApiException;

class PatientServiceTest {

    private static final Instant NOW = Instant.parse("2026-11-25T10:00:00Z");

    private final PatientRepository patients = mock(PatientRepository.class);
    private final CaseStudiesPort caseStudies = mock(CaseStudiesPort.class);
    private final LastAiRunPort lastRuns = mock(LastAiRunPort.class);
    private final PatientService service = new PatientService(patients, caseStudies, lastRuns,
            Clock.fixed(NOW, ZoneOffset.UTC));

    @BeforeEach
    void authenticate() {
        Jwt jwt = Jwt.withTokenValue("t").header("alg", "none").subject(UUID.randomUUID().toString()).build();
        SecurityContextHolder.getContext().setAuthentication(new JwtAuthenticationToken(jwt));
    }

    @AfterEach
    void clear() {
        SecurityContextHolder.clearContext();
    }

    @Test
    void concurrentInsertOfTheSameCodeIsAConflict() {
        when(patients.existsByCode("CASE-1")).thenReturn(false); // the other request has not committed yet
        when(patients.saveAndFlush(any(Patient.class)))
                .thenThrow(new DataIntegrityViolationException("duplicate key value violates unique constraint"));

        assertThatThrownBy(() -> service.create(new CreatePatient("case-1", null, null, null)))
                .isInstanceOfSatisfying(ApiException.class, e -> {
                    assertThat(e.getStatusCode().value()).isEqualTo(409);
                    assertThat(e.getMessage()).isEqualTo("Case code CASE-1 already exists");
                });
    }

    @Test
    void caseIsMarkedAndUnmarkedAsASample() {
        Patient p = existing();
        when(caseStudies.summarize(List.of(p.getId()))).thenReturn(Map.of(p.getId(),
                new CaseStudiesPort.CaseStudies(2, List.of(UUID.randomUUID(), UUID.randomUUID()), null)));

        PatientDto marked = service.markSample(p.getId(), new MarkSample(" Abdomen CT ", "  ", " TotalSegmentator, CC BY 4.0 "));

        assertThat(marked.sample()).isEqualTo(new PatientDto.Sample("Abdomen CT", null, "TotalSegmentator, CC BY 4.0"));
        assertThat(marked.studyCount()).isEqualTo(2);
        assertThat(p.getUpdatedAt()).isEqualTo(NOW);

        service.unmarkSample(p.getId());
        assertThat(p.getSample()).isNull();
        service.unmarkSample(p.getId()); // not a sample any more: nothing to do
        assertThat(p.getSample()).isNull();
    }

    @Test
    void sampleNeedsATitleAndASource() {
        Patient p = existing();

        assertThatThrownBy(() -> service.markSample(p.getId(), new MarkSample(" ", null, "source")))
                .isInstanceOf(IllegalArgumentException.class);
        assertThat(p.getSample()).isNull();
    }

    @Test
    void samplesAreListedWithTheirStudyCount() {
        Patient p = existing();
        p.markAsSample(new Sample("Chest CT", "Lungs", "Zenodo"), NOW);
        when(patients.findSamples()).thenReturn(List.of(p));
        when(caseStudies.summarize(List.of(p.getId()))).thenReturn(Map.of());

        assertThat(service.listSamples()).singleElement().satisfies(dto -> {
            assertThat(dto.sample().title()).isEqualTo("Chest CT");
            assertThat(dto.sample().description()).isEqualTo("Lungs");
            assertThat(dto.studyCount()).isZero();
        });
    }

    @Test
    void theListCarriesTheLatestStudyAndTheMostRecentRunOfAnyStudyOfTheCase() {
        Patient p = existing();
        UUID older = UUID.randomUUID();
        UUID newer = UUID.randomUUID();
        URI thumbnail = URI.create("https://files.example/thumb.png?sig=1");
        PageRequest paging = PageRequest.of(0, 10);
        when(patients.findLive(paging)).thenReturn(new PageImpl<>(List.of(p), paging, 1));
        when(caseStudies.summarize(List.of(p.getId()))).thenReturn(Map.of(p.getId(),
                new CaseStudies(2, List.of(newer, older), new LatestStudy(newer, "DX", "CHEST", thumbnail))));
        // the older study holds the most recently queued job, and it is the one that counts
        when(lastRuns.latestByStudies(List.of(newer, older))).thenReturn(Map.of(
                newer, new LastRun("DONE", NOW.minusSeconds(500), NOW.minusSeconds(900)),
                older, new LastRun("RUNNING", NOW.minusSeconds(20), NOW.minusSeconds(60))));

        PatientDto dto = service.search(null, paging).content().get(0);

        assertThat(dto.studyCount()).isEqualTo(2);
        assertThat(dto.latestStudy()).isEqualTo(new PatientDto.LatestStudy("DX", "CHEST", thumbnail));
        assertThat(dto.lastAiRun()).isEqualTo(new PatientDto.LastAiRun("RUNNING", NOW.minusSeconds(20)));
    }

    @Test
    void aCaseWithoutStudiesHasNeitherFieldAndAskedNothingAboutRuns() {
        Patient p = existing();
        PageRequest paging = PageRequest.of(0, 10);
        when(patients.findLive(paging)).thenReturn(new PageImpl<>(List.of(p), paging, 1));
        when(caseStudies.summarize(List.of(p.getId()))).thenReturn(Map.of());

        PatientDto dto = service.search(null, paging).content().get(0);

        assertThat(dto.studyCount()).isZero();
        assertThat(dto.latestStudy()).isNull();
        assertThat(dto.lastAiRun()).isNull();
        verifyNoInteractions(lastRuns);
    }

    @Test
    void aStudyWithoutAThumbnailKeepsItsModalityAndABodyPartThatIsNotKnown() {
        Patient p = existing();
        UUID study = UUID.randomUUID();
        when(caseStudies.summarize(List.of(p.getId()))).thenReturn(Map.of(p.getId(),
                new CaseStudies(1, List.of(study), new LatestStudy(study, "CT", null, null))));
        when(lastRuns.latestByStudies(List.of(study))).thenReturn(Map.of());

        PatientDto dto = service.get(p.getId());

        assertThat(dto.latestStudy()).isEqualTo(new PatientDto.LatestStudy("CT", null, null));
        assertThat(dto.lastAiRun()).isNull();
    }

    @ParameterizedTest
    @ValueSource(strings = {"QUEUED", "RUNNING", "DONE", "FAILED", "CANCELLED"})
    void everyJobStatusIsCarriedAsItsName(String status) {
        Patient p = existing();
        UUID study = UUID.randomUUID();
        when(caseStudies.summarize(List.of(p.getId()))).thenReturn(Map.of(p.getId(),
                new CaseStudies(1, List.of(study), new LatestStudy(study, "DX", "CHEST", null))));
        when(lastRuns.latestByStudies(List.of(study))).thenReturn(Map.of(study, new LastRun(status, NOW, NOW)));

        assertThat(service.get(p.getId()).lastAiRun()).isEqualTo(new PatientDto.LastAiRun(status, NOW));
    }

    private Patient existing() {
        Patient p = new Patient("CASE-1", null, null, null, UUID.randomUUID(), NOW.minusSeconds(60));
        when(patients.findByIdAndDeletedAtIsNull(p.getId())).thenReturn(Optional.of(p));
        return p;
    }
}
