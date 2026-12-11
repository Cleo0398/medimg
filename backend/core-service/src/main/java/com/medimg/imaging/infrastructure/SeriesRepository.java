package com.medimg.imaging.infrastructure;

import java.util.Collection;
import java.util.List;
import java.util.UUID;

import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Query;

import com.medimg.imaging.domain.Series;

public interface SeriesRepository extends JpaRepository<Series, UUID> {

    List<Series> findByStudyIdOrderByCreatedAtAsc(UUID studyId);

    List<Series> findByStudyIdIn(Collection<UUID> studyIds);

    /** The key of each series' thumbnail, oldest series first: the first one is the one a study lists first. */
    @Query("""
            select s.studyId as studyId, s.thumbnailKey as thumbnailKey
            from Series s where s.studyId in :studyIds order by s.createdAt asc, s.id
            """)
    List<SeriesThumbnail> findThumbnailsByStudyIds(Collection<UUID> studyIds);

    interface SeriesThumbnail {
        UUID getStudyId();

        String getThumbnailKey();
    }
}
