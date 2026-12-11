package com.medimg.patient.application;

import java.security.SecureRandom;
import java.time.Clock;
import java.util.Comparator;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.UUID;

import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.data.domain.Page;
import org.springframework.data.domain.Pageable;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.util.StringUtils;

import com.medimg.patient.domain.Patient;
import com.medimg.patient.domain.Sample;
import com.medimg.patient.infrastructure.PatientRepository;
import com.medimg.shared.audit.Audited;
import com.medimg.shared.persistence.LikePatterns;
import com.medimg.shared.security.CurrentUser;
import com.medimg.shared.web.ApiException;
import com.medimg.shared.web.PageResponse;

@Service
public class PatientService {

    private static final SecureRandom RANDOM = new SecureRandom();
    private static final String CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

    public record CreatePatient(String code, Short birthYear, String sex, String note) {
    }

    public record UpdatePatient(Short birthYear, String sex, String note) {
    }

    public record MarkSample(String title, String description, String source) {
    }

    /** What other modules may show about a case: its pseudonymous code, birth year and sex. */
    public record CaseRef(UUID id, String code, Short birthYear, String sex) {
    }

    private final PatientRepository patients;
    private final CaseStudiesPort caseStudies;
    private final LastAiRunPort lastRuns;
    private final Clock clock;

    PatientService(PatientRepository patients, CaseStudiesPort caseStudies, LastAiRunPort lastRuns, Clock clock) {
        this.patients = patients;
        this.caseStudies = caseStudies;
        this.lastRuns = lastRuns;
        this.clock = clock;
    }

    @Transactional(readOnly = true)
    public PageResponse<PatientDto> search(String q, Pageable pageable) {
        String pattern = LikePatterns.contains(q);
        Page<Patient> page = pattern == null ? patients.findLive(pageable) : patients.search(pattern, pageable);
        // built by hand: PageResponse.of maps one element at a time and cannot take a batch mapper
        return new PageResponse<>(toDtos(page.getContent()), page.getNumber(), page.getSize(), page.getTotalElements(),
                page.getTotalPages());
    }

    @Transactional(readOnly = true)
    @Audited(action = "PATIENT_VIEW", resource = "PATIENT")
    public PatientDto get(UUID id) {
        Patient p = require(id);
        return toDtos(List.of(p)).get(0);
    }

    @Transactional
    @Audited(action = "PATIENT_CREATE", resource = "PATIENT")
    public PatientDto create(CreatePatient cmd) {
        String code = StringUtils.hasText(cmd.code()) ? cmd.code().trim().toUpperCase() : generateCode();
        if (patients.existsByCode(code)) {
            throw duplicateCode(code);
        }
        Patient p = new Patient(code, cmd.birthYear(), cmd.sex(), cmd.note(), CurrentUser.id(), clock.instant());
        try {
            // flush now so that a concurrent insert of the same code fails here and not at commit
            return toDto(patients.saveAndFlush(p), null, null);
        } catch (DataIntegrityViolationException e) {
            throw duplicateCode(code);
        }
    }

    @Transactional
    @Audited(action = "PATIENT_UPDATE", resource = "PATIENT")
    public PatientDto update(UUID id, UpdatePatient cmd) {
        Patient p = require(id);
        p.update(cmd.birthYear(), cmd.sex(), cmd.note(), clock.instant());
        return toDtos(List.of(p)).get(0);
    }

    @Transactional
    @Audited(action = "PATIENT_DELETE", resource = "PATIENT")
    public void delete(UUID id) {
        require(id).softDelete(clock.instant());
    }

    @Transactional
    @Audited(action = "SAMPLE_MARKED", resource = "PATIENT")
    public PatientDto markSample(UUID id, MarkSample cmd) {
        Patient p = require(id);
        p.markAsSample(new Sample(cmd.title().trim(), StringUtils.hasText(cmd.description()) ? cmd.description().trim() : null,
                cmd.source().trim()), clock.instant());
        return toDtos(List.of(p)).get(0);
    }

    @Transactional
    @Audited(action = "SAMPLE_UNMARKED", resource = "PATIENT")
    public void unmarkSample(UUID id) {
        require(id).unmarkAsSample(clock.instant());
    }

    /** The sample cases, by title. */
    @Transactional(readOnly = true)
    public List<PatientDto> listSamples() {
        return toDtos(patients.findSamples());
    }

    /** For other modules, e.g. the header of a report; not audited as a view of the case. */
    @Transactional(readOnly = true)
    public CaseRef describe(UUID id) {
        Patient p = require(id);
        return new CaseRef(p.getId(), p.getCode(), p.getBirthYear(), p.getSex());
    }

    /** Used by other modules (e.g. imaging) to validate a case reference. */
    @Transactional(readOnly = true)
    public void requireExists(UUID id) {
        require(id);
    }

    /** False for unknown and for deleted cases; other modules hide data that belongs to such cases. */
    @Transactional(readOnly = true)
    public boolean exists(UUID id) {
        return patients.findByIdAndDeletedAtIsNull(id).isPresent();
    }

    private Patient require(UUID id) {
        return patients.findByIdAndDeletedAtIsNull(id).orElseThrow(() -> ApiException.notFound("Case", id));
    }

    private String generateCode() {
        for (int i = 0; i < 5; i++) {
            StringBuilder sb = new StringBuilder("CASE-");
            for (int j = 0; j < 6; j++) {
                sb.append(CODE_ALPHABET.charAt(RANDOM.nextInt(CODE_ALPHABET.length())));
            }
            if (!patients.existsByCode(sb.toString())) {
                return sb.toString();
            }
        }
        throw new IllegalStateException("Could not generate a unique case code");
    }

    private static ApiException duplicateCode(String code) {
        return ApiException.conflict("Case code " + code + " already exists");
    }

    /** Looks the studies and runs of all the cases up at once, so the queries do not grow with the number of cases. */
    private List<PatientDto> toDtos(List<Patient> list) {
        if (list.isEmpty()) {
            return List.of();
        }
        Map<UUID, CaseStudiesPort.CaseStudies> studies = caseStudies.summarize(list.stream().map(Patient::getId).toList());
        List<UUID> studyIds = studies.values().stream().flatMap(c -> c.studyIds().stream()).toList();
        Map<UUID, LastAiRunPort.LastRun> runs = studyIds.isEmpty() ? Map.of() : lastRuns.latestByStudies(studyIds);
        return list.stream().map(p -> toDto(p, studies.get(p.getId()), runs)).toList();
    }

    private static PatientDto toDto(Patient p, CaseStudiesPort.CaseStudies studies, Map<UUID, LastAiRunPort.LastRun> runs) {
        Sample sample = p.getSample();
        PatientDto.LatestStudy latest = null;
        PatientDto.LastAiRun lastRun = null;
        long count = 0;
        if (studies != null) {
            count = studies.count();
            CaseStudiesPort.LatestStudy l = studies.latest();
            latest = l == null ? null : new PatientDto.LatestStudy(l.modality(), l.bodyPart(), l.thumbnailUrl());
            lastRun = studies.studyIds().stream().map(runs::get).filter(Objects::nonNull)
                    .max(Comparator.comparing(LastAiRunPort.LastRun::queuedAt))
                    .map(r -> new PatientDto.LastAiRun(r.status(), r.at())).orElse(null);
        }
        return new PatientDto(p.getId(), p.getCode(), p.getBirthYear(), p.getSex(), p.getNote(), count, p.getCreatedAt(),
                sample == null ? null : new PatientDto.Sample(sample.title(), sample.description(), sample.source()),
                latest, lastRun);
    }
}
