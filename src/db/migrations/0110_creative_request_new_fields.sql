-- New Creative Request form fields.
--
--   Deck request (creative_request_deck):
--     production_approval_deadline, notes
--   Art setup request (creative_request_setup):
--     item, sample_by_date, production_date, number_of_items_in_kit, template_link,
--     monday_board_link, artwork_link, upc_link, color_formatting, special_effects, paper_stock
--
-- Packaging Format / Printing are not included yet (still under discussion).
--
-- SAFETY: additive only, all nullable. Existing requests read as NULL.

ALTER TABLE creative_request_deck
  ADD COLUMN IF NOT EXISTS production_approval_deadline date;
--> statement-breakpoint
ALTER TABLE creative_request_deck
  ADD COLUMN IF NOT EXISTS notes text;
--> statement-breakpoint
ALTER TABLE creative_request_setup
  ADD COLUMN IF NOT EXISTS item text;
--> statement-breakpoint
ALTER TABLE creative_request_setup
  ADD COLUMN IF NOT EXISTS sample_by_date date;
--> statement-breakpoint
ALTER TABLE creative_request_setup
  ADD COLUMN IF NOT EXISTS production_date date;
--> statement-breakpoint
ALTER TABLE creative_request_setup
  ADD COLUMN IF NOT EXISTS number_of_items_in_kit integer;
--> statement-breakpoint
ALTER TABLE creative_request_setup
  ADD COLUMN IF NOT EXISTS template_link text;
--> statement-breakpoint
ALTER TABLE creative_request_setup
  ADD COLUMN IF NOT EXISTS monday_board_link text;
--> statement-breakpoint
ALTER TABLE creative_request_setup
  ADD COLUMN IF NOT EXISTS artwork_link text;
--> statement-breakpoint
ALTER TABLE creative_request_setup
  ADD COLUMN IF NOT EXISTS upc_link text;
--> statement-breakpoint
ALTER TABLE creative_request_setup
  ADD COLUMN IF NOT EXISTS color_formatting text;
--> statement-breakpoint
ALTER TABLE creative_request_setup
  ADD COLUMN IF NOT EXISTS special_effects text;
--> statement-breakpoint
ALTER TABLE creative_request_setup
  ADD COLUMN IF NOT EXISTS paper_stock text;
