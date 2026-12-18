-- 003: WhoScored global event ids exceed 32-bit integers; widen every column that can hold one.
ALTER TABLE shot_events ALTER COLUMN assist_event_source_id TYPE BIGINT;
ALTER TABLE match_events ALTER COLUMN related_event_id TYPE BIGINT;
