-- A refresh whose answer was lost can be recovered for a short time by the client that proves it knows a one-time
-- secret: recovery_hash is the hash of that secret, replaced_by the successor token the lost answer carried.
ALTER TABLE refresh_token
    ADD COLUMN recovery_hash CHAR(64),
    ADD COLUMN replaced_by   UUID REFERENCES refresh_token (id) ON DELETE SET NULL;
