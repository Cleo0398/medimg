-- The queue and metrics gauges count uploads the ingest worker has not finished with. Almost every row is finished,
-- so an index on only the open ones stays tiny.
CREATE INDEX idx_upload_session_ingest_open ON upload_session (status)
    WHERE ingest_input IS NOT NULL AND status IN ('UPLOADED', 'PROCESSING');
