-- One row per worker queue, edited by admins on the Resources page.
-- paused: the queue's workers take no new work. threads and min_free_memory_bytes are read by later features;
-- null means today's behaviour (the worker's own configuration). Only structural rules are checked here, the
-- business bounds live in the API so they can change without a migration.
CREATE TABLE worker_queue_settings (
    queue                 VARCHAR(16) PRIMARY KEY CHECK (queue IN ('AI', 'INGEST')),
    paused                BOOLEAN     NOT NULL DEFAULT FALSE,
    paused_at             TIMESTAMPTZ,
    paused_by             UUID,
    resumed_at            TIMESTAMPTZ,
    threads               INTEGER     CHECK (threads IS NULL OR threads >= 1),
    min_free_memory_bytes BIGINT      CHECK (min_free_memory_bytes IS NULL OR min_free_memory_bytes > 0),
    version               BIGINT      NOT NULL DEFAULT 0,
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_by            UUID,
    CHECK (NOT paused OR paused_at IS NOT NULL),
    CHECK (queue = 'AI' OR (threads IS NULL AND min_free_memory_bytes IS NULL))
);

INSERT INTO worker_queue_settings (queue) VALUES ('AI'), ('INGEST');
