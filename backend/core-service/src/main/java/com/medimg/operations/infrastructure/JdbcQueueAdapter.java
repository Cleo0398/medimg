package com.medimg.operations.infrastructure;

import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.OffsetDateTime;
import java.util.List;
import java.util.Set;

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

    @Override
    public List<ModelQueue> aiJobsByModel() {
        return jdbc.query("""
                SELECT m.code, m.version,
                       count(j.id) FILTER (WHERE j.status = 'QUEUED')  AS waiting,
                       count(j.id) FILTER (WHERE j.status = 'RUNNING') AS running
                FROM ai_model m
                LEFT JOIN prediction_job j ON j.model_id = m.id AND j.status IN ('QUEUED', 'RUNNING')
                GROUP BY m.code, m.version
                """, (rs, row) -> new ModelQueue(rs.getString("code"), rs.getString("version"), rs.getLong("waiting"),
                rs.getLong("running")));
    }

    @Override
    public long outboxPending() {
        Long count = jdbc.queryForObject("SELECT count(*) FROM outbox_message WHERE published_at IS NULL", Long.class);
        return count == null ? 0 : count;
    }

    @Override
    public Set<String> pausedQueues() {
        return Set.copyOf(jdbc.queryForList("SELECT lower(queue) FROM worker_queue_settings WHERE paused", String.class));
    }

    private static QueueDto queue(ResultSet rs, int row) throws SQLException {
        OffsetDateTime oldest = rs.getObject("oldest", OffsetDateTime.class);
        return new QueueDto(rs.getLong("waiting"), rs.getLong("running"), oldest == null ? null : oldest.toInstant());
    }
}
