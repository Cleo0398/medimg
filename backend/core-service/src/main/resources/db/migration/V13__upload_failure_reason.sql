-- Why an upload failed, when the cause is one a user can fix: a code from a fixed list kept in the application, and
-- the whole numbers its text needs. Old rows keep both empty. The code has no list in the database, so a new code
-- needs no migration.
ALTER TABLE upload_session
    ADD COLUMN error_code    VARCHAR(40),
    ADD COLUMN error_numbers JSONB,
    ADD CONSTRAINT upload_session_error_numbers_need_code CHECK (error_numbers IS NULL OR error_code IS NOT NULL);
