-- With no season open, nothing can be posted on any date, so say exactly that. Before, a date
-- inside the season that just ended (often today) was refused as "closed ... use a date in the
-- current season", naming a current season that does not exist, and the web app could not tell
-- the case apart (the API answers SEASON_NOT_OPEN only for this message).
-- With a season open, every answer is unchanged.
CREATE OR REPLACE FUNCTION season_lock_message(d date) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN d IS NULL OR NOT EXISTS (SELECT 1 FROM seasons) THEN NULL
    WHEN opened.start_date IS NULL THEN 'No season is open. Start the next season on the Seasons page first.'
    WHEN d >= opened.start_date THEN NULL
    WHEN closed.name IS NOT NULL THEN format(
      '%s is closed, so nothing can be dated %s. Use a date in the current season; corrections go in today.',
      closed.name, to_char(d, 'FMDD Mon YYYY'))
    ELSE format(
      '%s is before %s started (%s). Use a date in the current season.',
      to_char(d, 'FMDD Mon YYYY'), opened.name, to_char(opened.start_date, 'FMDD Mon YYYY'))
  END
  FROM (SELECT 1) one
  LEFT JOIN LATERAL (
    SELECT name FROM seasons WHERE status = 'CLOSED' AND d BETWEEN start_date AND end_date
    ORDER BY number DESC LIMIT 1
  ) closed ON true
  LEFT JOIN LATERAL (SELECT name, start_date FROM seasons WHERE status = 'OPEN') opened ON true
$$;
