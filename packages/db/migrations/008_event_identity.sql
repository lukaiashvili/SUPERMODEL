-- WhoScored can give two different events of one match the same global "id" (seen in LaLiga match 1994095:
-- an OffsideGiven and a Pass shared id 3004615187). An event is therefore identified by its global id together
-- with its team and the team's own event number. No row is changed; the uniqueness rule becomes more precise,
-- so imports stay idempotent and no source event is dropped.
ALTER TABLE match_events DROP CONSTRAINT match_events_match_id_source_event_id_key;
ALTER TABLE match_events ADD CONSTRAINT match_events_identity
  UNIQUE NULLS NOT DISTINCT (match_id, source_event_id, team_id, team_event_id);
CREATE INDEX match_events_source_id_idx ON match_events (match_id, source_event_id);
