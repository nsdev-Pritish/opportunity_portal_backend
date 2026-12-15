-- Product Class: new NetSuite checkbox custrecord_adcvd.
--
-- SAFETY: additive only. Existing rows default to false until NetSuite re-syncs them.

ALTER TABLE product_classes
  ADD COLUMN IF NOT EXISTS adcvd boolean DEFAULT false;
