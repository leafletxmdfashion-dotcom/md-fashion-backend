-- Seasons may overlap: a new season can start on any day, even inside an ended one. Every posting
-- already carries the season that accepted it (season_id, 20261129010000), and season figures,
-- pay and lists are read by that identity, so overlapping dates never count twice.
ALTER TABLE seasons DROP CONSTRAINT seasons_no_overlap;
