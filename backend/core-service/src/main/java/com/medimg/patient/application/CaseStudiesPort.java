package com.medimg.patient.application;

import java.net.URI;
import java.util.Collection;
import java.util.List;
import java.util.Map;
import java.util.UUID;

/** Implemented by the imaging module (dependency inversion keeps patient free of imaging). */
public interface CaseStudiesPort {

    /**
     * What the given cases hold, for the cases that hold at least one study; a fixed number of queries whatever the
     * number of cases.
     */
    Map<UUID, CaseStudies> summarize(Collection<UUID> patientIds);

    /** {@code studyIds} lists every study of the case; {@code latest} is the newest one. */
    record CaseStudies(long count, List<UUID> studyIds, LatestStudy latest) {
    }

    /** {@code thumbnailUrl} is a time-limited URL of the first series' thumbnail, or null when it has none. */
    record LatestStudy(UUID studyId, String modality, String bodyPart, URI thumbnailUrl) {
    }
}
