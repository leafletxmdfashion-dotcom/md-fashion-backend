-- Seasons are named freely (Spring 2082, Garmi 2082, Second summer…) and end when the admin ends
-- them: the fixed kind, the separate year and the planned end are gone.
ALTER TABLE seasons DROP COLUMN kind, DROP COLUMN year, DROP COLUMN planned_end;
