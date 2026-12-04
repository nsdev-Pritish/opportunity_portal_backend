-- "Estimated item budget" and "First-time client" are no longer on the new Deck form,
-- so both become optional for Deck requests (Product and Packaging).
--
-- SAFETY: only relaxes NOT NULL. No column is removed, existing rows are unchanged,
-- and the existing CHECK (is_first_time_client IN ('Yes','No')) still applies when a value is sent.

ALTER TABLE creative_request_deck
  ALTER COLUMN item_budget DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE creative_request_deck
  ALTER COLUMN is_first_time_client DROP NOT NULL;
