package com.medimg.imaging.infrastructure;

import java.net.URI;
import java.util.ArrayList;
import java.util.Collection;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import org.springframework.stereotype.Component;

import com.medimg.imaging.infrastructure.SeriesRepository.SeriesThumbnail;
import com.medimg.imaging.infrastructure.StudyRepository.StudySummary;
import com.medimg.patient.application.CaseStudiesPort;
import com.medimg.shared.storage.ObjectStoragePort;

/**
 * Two queries whatever the number of cases: the studies of all of them, then the series of the newest study of each.
 * Signing a thumbnail's URL is local, so it costs no query.
 */
@Component
class CaseStudiesAdapter implements CaseStudiesPort {

    private final StudyRepository studies;
    private final SeriesRepository series;
    private final ObjectStoragePort storage;

    CaseStudiesAdapter(StudyRepository studies, SeriesRepository series, ObjectStoragePort storage) {
        this.studies = studies;
        this.series = series;
        this.storage = storage;
    }

    @Override
    public Map<UUID, CaseStudies> summarize(Collection<UUID> patientIds) {
        if (patientIds.isEmpty()) {
            return Map.of();
        }
        Map<UUID, List<StudySummary>> byPatient = new LinkedHashMap<>();
        for (StudySummary s : studies.summarizeByPatientIds(patientIds)) {
            byPatient.computeIfAbsent(s.getPatientId(), k -> new ArrayList<>()).add(s);
        }
        List<UUID> latestIds = byPatient.values().stream().map(l -> l.get(0).getId()).toList();
        Map<UUID, String> thumbnailKeys = firstThumbnailKeys(latestIds);

        Map<UUID, CaseStudies> out = new HashMap<>();
        byPatient.forEach((patientId, list) -> {
            StudySummary latest = list.get(0);
            String key = thumbnailKeys.get(latest.getId());
            URI thumbnail = key == null ? null : storage.presignGet(key).url();
            out.put(patientId, new CaseStudies(list.size(), list.stream().map(StudySummary::getId).toList(),
                    new LatestStudy(latest.getId(), latest.getModality(), latest.getBodyPart(), thumbnail)));
        });
        return out;
    }

    /** The thumbnail key of the series a study lists first; a study whose first series has none is absent. */
    private Map<UUID, String> firstThumbnailKeys(List<UUID> studyIds) {
        Map<UUID, String> first = new HashMap<>();
        Map<UUID, Boolean> seen = new HashMap<>();
        for (SeriesThumbnail t : series.findThumbnailsByStudyIds(studyIds)) {
            if (seen.putIfAbsent(t.getStudyId(), Boolean.TRUE) == null && t.getThumbnailKey() != null) {
                first.put(t.getStudyId(), t.getThumbnailKey());
            }
        }
        return first;
    }
}
