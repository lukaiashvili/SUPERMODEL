-- One-time removal of the VORTEX Player predictions saved before migration 015. Exactly the numbers given, nothing else:
--   psql <url> -v ON_ERROR_STOP=1 -v ids=1,2,3 -v finish=ROLLBACK -f packages/db/scripts/vortex-player-cleanup.sql
-- finish=ROLLBACK rehearses, finish=COMMIT deletes. It uses the same rule and the same log as the Delete button and turns no trigger off:
-- 015 made the nine TEST, so they may go after kickoff too. A REAL, missing or repeated number stops everything.
BEGIN;
SET LOCAL lock_timeout = '10s';
SELECT set_config('argus.cleanup_ids', :'ids', true);
DO $$
DECLARE ids BIGINT[] := string_to_array(current_setting('argus.cleanup_ids'), ',')::bigint[]; i BIGINT; n INTEGER; others TEXT;
BEGIN
  LOCK TABLE vortex_player_predictions IN SHARE ROW EXCLUSIVE MODE;
  SELECT count(*) INTO n FROM vortex_player_predictions WHERE id = ANY(ids) AND kind = 'TEST';
  IF n = 0 OR n <> cardinality(ids) THEN RAISE EXCEPTION '% numbers given, % of them are TEST predictions: nothing deleted', cardinality(ids), n; END IF;
  SELECT count(*) || coalesce(md5(string_agg(p::text, ',' ORDER BY id)), '') INTO others FROM vortex_player_predictions p WHERE id <> ALL(ids);
  FOREACH i IN ARRAY ids LOOP
    PERFORM set_config('argus.delete_vortex_player_prediction', i::text, true);
    DELETE FROM vortex_player_predictions WHERE id = i;
  END LOOP;
  IF others IS DISTINCT FROM (SELECT count(*) || coalesce(md5(string_agg(p::text, ',' ORDER BY id)), '') FROM vortex_player_predictions p) THEN RAISE EXCEPTION 'another prediction changed: nothing deleted'; END IF;
  SELECT count(*) INTO n FROM vortex_player_prediction_deletions WHERE prediction_id = ANY(ids);
  IF n <> cardinality(ids) THEN RAISE EXCEPTION 'the log is incomplete: nothing deleted'; END IF;
END $$;
SELECT prediction_id, kind, deleted_at FROM vortex_player_prediction_deletions WHERE prediction_id = ANY(string_to_array(:'ids', ',')::bigint[]) ORDER BY 1;
SELECT count(*) AS predictions_left FROM vortex_player_predictions;
:finish;
