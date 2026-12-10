package com.medimg.report.application;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import java.math.BigDecimal;
import java.time.Instant;
import java.util.List;
import java.util.UUID;

import org.junit.jupiter.api.Test;

import com.medimg.identity.application.UserDirectory;
import com.medimg.imaging.application.ImagingDtos.SeriesRef;
import com.medimg.imaging.application.ImagingDtos.StudyRef;
import com.medimg.imaging.application.StudyService;
import com.medimg.patient.application.PatientService;
import com.medimg.patient.application.PatientService.CaseRef;
import com.medimg.prediction.application.PredictionDtos.FindingDto;
import com.medimg.report.domain.Report;
import com.medimg.report.domain.ReportLanguage;
import com.medimg.report.domain.ReportTemplate;
import com.medimg.report.infrastructure.ReportRepository;
import com.medimg.shared.storage.ObjectStoragePort;

/** What the document of a report gets from the findings it is assembled with. */
class ReportDocumentsTest {

    private static final Instant NOW = Instant.parse("2026-12-10T08:00:00Z");

    private final StudyService studies = mock(StudyService.class);
    private final PatientService patients = mock(PatientService.class);
    private final ReportDocuments documents = new ReportDocuments(mock(ReportRepository.class), studies, patients,
            mock(UserDirectory.class), mock(ObjectStoragePort.class), new ReportComposer(new ReportMessages()));

    private ReportDocument assemble(FindingDto... findings) {
        UUID studyId = UUID.randomUUID();
        UUID patientId = UUID.randomUUID();
        SeriesRef series = new SeriesRef(studyId, UUID.randomUUID(), UUID.randomUUID(), "IMAGE_2D", "DX", null,
                "IMAGE_2D", "s3://medimg/x", List.of(2000, 2500, 1), List.of(0.14, 0.14));
        when(studies.describe(any())).thenReturn(
                new StudyRef(studyId, patientId, "IMAGE_2D", "DX", null, NOW, List.of(series)));
        when(patients.describe(any())).thenReturn(new CaseRef(patientId, "CASE-1", (short) 1968, "F"));
        Report report = mock(Report.class);
        when(report.getLanguage()).thenReturn(ReportLanguage.EN);
        when(report.getTemplate()).thenReturn(ReportTemplate.CXR);
        return documents.assemble(report, List.of(findings));
    }

    private static FindingDto finding(String source, String label, BigDecimal score, BigDecimal volume) {
        return new FindingDto(UUID.randomUUID(), UUID.randomUUID(), source, label, score, volume, null, "ACCEPTED",
                null, null, 1);
    }

    @Test
    void anAiFindingWithAScoreAsksForTheScoreNote() {
        ReportDocument doc = assemble(finding("AI", "Effusion", new BigDecimal("0.87"), null));

        assertThat(doc.scoreNote()).isTrue();
        assertThat(doc.findings()).extracting(ReportDocument.FindingRow::value).containsExactly("0.87");
        assertThat(doc.findings()).extracting(ReportDocument.FindingRow::label).containsExactly("Pleural effusion");
    }

    @Test
    void volumesAndFindingsAddedByHandDoNotAskForIt() {
        assertThat(assemble(finding("AI", "liver", null, new BigDecimal("1520.46"))).scoreNote()).isFalse();
        assertThat(assemble(finding("MANUAL", "Fracture", null, null)).scoreNote()).isFalse();
        assertThat(assemble().scoreNote()).isFalse();
    }
}
