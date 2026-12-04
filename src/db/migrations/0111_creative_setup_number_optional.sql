-- "Number of setups" is no longer on the Art setup · Packaging form, so it becomes
-- optional for packaging (still required for Product, enforced in the service).
--
-- SAFETY: only relaxes NOT NULL. No column is removed, existing rows are unchanged,
-- and the existing CHECK (number_of_setups >= 1) still applies when a value is sent.

ALTER TABLE creative_request_setup
  ALTER COLUMN number_of_setups DROP NOT NULL;
