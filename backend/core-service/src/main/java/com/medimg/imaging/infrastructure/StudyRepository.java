package com.medimg.imaging.infrastructure;

import java.util.Collection;
import java.util.List;
import java.util.UUID;

import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Query;

import com.medimg.imaging.domain.Study;

public interface StudyRepository extends JpaRepository<Study, UUID> {

    List<Study> findByPatientIdInOrderByCreatedAtDesc(Collection<UUID> patientIds);

    /** Every study of the given cases, newest first, without the columns a case list does not need. */
    @Query("""
            select s.id as id, s.patientId as patientId, s.modality as modality, s.bodyPart as bodyPart
            from Study s where s.patientId in :patientIds order by s.createdAt desc, s.id
            """)
    List<StudySummary> summarizeByPatientIds(Collection<UUID> patientIds);

    interface StudySummary {
        UUID getId();

        UUID getPatientId();

        String getModality();

        String getBodyPart();
    }
}
