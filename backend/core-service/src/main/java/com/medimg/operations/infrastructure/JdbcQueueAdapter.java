package com.medimg.operations.infrastructure;

import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.OffsetDateTime;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

import com.medimg.operations.application.QueuePort;
import com.medimg.operations.application.ResourcesDtos.QueueDto;

/**
 * Waiting and running work, counted in the tables of the prediction and imaging modules: a read model, like the
 * dashboard, that changes nothing.
 */
@Component
class JdbcQueueAdapter implements QueuePort {

    private final JdbcTemplate jdbc;

    JdbcQueueAdapter(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    @Override
    public QueueDto aiJobs() {
        return jdbc.queryForObject("""
                SELECT count(*) FILTER (WHERE status = 'QUEUED')       AS waiting,
                       count(*) FILTER (WHERE status = 'RUNNING')      AS running,
                       min(queued_at) FILTER (WHERE status = 'QUEUED') AS oldest
                FROM prediction_job
                WHERE status IN ('QUEUED', 'RUNNING')
                """, JdbcQueueAdapter::queue);
    }

    /** Uploads the ingest worker handles (DICOM, NIfTI, ZIP); PNG and JPEG are processed by core itself. */
    @Override
    public QueueDto ingestJobs() {
        return jdbc.queryForObject("""
                SELECT count(*) FILTER (WHERE status = 'UPLOADED')                               AS waiting,
                       count(*) FILTER (WHERE status = 'PROCESSING')                             AS running,
                       min(coalesce(updated_at, created_at)) FILTER (WHERE status = 'UPLOADED') AS oldest
                FROM upload_session
                WHERE ingest_input IS NOT NULL AND status IN ('UPLOADED', 'PROCESSING')
                """, JdbcQueueAdapter::queue);
    }

    private static QueueDto queue(ResultSet rs, int row) throws SQLException {
        OffsetDateTime oldest = rs.getObject("oldest", OffsetDateTime.class);
        return new QueueDto(rs.getLong("waiting"), rs.getLong("running"), oldest == null ? null : oldest.toInstant());
    }
}
