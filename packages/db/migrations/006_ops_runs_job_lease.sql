-- Scheduled operations log + job leases. Additive only: no existing row or column is changed.

-- One row per scheduled task run (cron service): what ran, when, and what it found or did.
CREATE TABLE ops_runs (
  id           BIGSERIAL PRIMARY KEY,
  task         TEXT NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('running','succeeded','skipped','failed')),
  started_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at  TIMESTAMPTZ,
  detail       JSONB,
  error        TEXT
);
CREATE INDEX ops_runs_task_started ON ops_runs (task, started_at DESC);

-- A claimed job holds a lease; if its process dies, the lease runs out and the job can be claimed again.
ALTER TABLE data_import_jobs ADD COLUMN lease_expires_at TIMESTAMPTZ;
CREATE INDEX data_import_jobs_due ON data_import_jobs (next_attempt_at) WHERE status IN ('queued','running');
