-- Art setup request · Packaging: two multi-select fields.
--   packaging_format: any of 'Bellyband', 'Box'
--   printing:         any of 'Offset', 'Digital'
-- Allowed values are validated in creativeRequest.service.ts.
--
-- SAFETY: additive only, nullable. Existing requests read as NULL.

ALTER TABLE creative_request_setup
  ADD COLUMN IF NOT EXISTS packaging_format text[];
--> statement-breakpoint
ALTER TABLE creative_request_setup
  ADD COLUMN IF NOT EXISTS printing text[];
