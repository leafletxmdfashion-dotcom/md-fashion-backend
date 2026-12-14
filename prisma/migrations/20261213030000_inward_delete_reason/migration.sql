-- Delete has an optional reason: a cancelled purchase may have none, a live one never has one.
ALTER TABLE fabric_inwards DROP CONSTRAINT fabric_inwards_reversal_complete;
ALTER TABLE fabric_inwards ADD CONSTRAINT fabric_inwards_reversal_reason
  CHECK (reversal_reason IS NULL OR reversed_at IS NOT NULL);
