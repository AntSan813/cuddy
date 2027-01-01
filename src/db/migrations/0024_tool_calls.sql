-- Tool calls (core/telemetry.ts, Tier 1 insights): one row per call of a
-- cuddy verb on the command line or an agent tool over MCP, written only
-- while he has turned telemetry on (config.yaml `telemetry.enabled`, off by
-- default) and never for a project he excluded. Content-free: which tool,
-- whether it answered, the refusal's code and the argument it names, and
-- how long it took; never what it was given or what it answered.
--
-- tool_calls:
--   at           Epoch ms.
--   run_id       The run that called, when an agent's live run did; NULL
--   ticket_id    otherwise. The ticket and project it worked on, when known.
--   project      Plain ids, not foreign keys, as the event log keeps them:
--                a row outlives what it names.
--   surface      cli or mcp.
--   tool         The verb (task.start) or agent tool (task_start) called;
--                cuddy's own name, never the caller's text.
--   ok           1 when it answered, 0 when it was refused.
--   code, field  The refusal's code and the argument it names (call-outcome.ts
--                keeps only identifiers); NULL when it answered.
--   duration_ms  How long it took.
-- The surfaces are checked by cuddy, not by the table, so a later cuddy can
-- add one without rebuilding it (0019's rule). Rows are deleted only when
-- he clears them (clearToolCalls), all at once.
--
-- A table and its indexes only, no rows: rehearsing it counts every other
-- table the same. Additive only, so v1 can still open a migrated file: v1
-- never reads it.

CREATE TABLE tool_calls (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  at          INTEGER NOT NULL,
  run_id      INTEGER,
  ticket_id   INTEGER,
  project     TEXT,
  surface     TEXT    NOT NULL,
  tool        TEXT    NOT NULL,
  ok          INTEGER NOT NULL,
  code        TEXT,
  field       TEXT,
  duration_ms INTEGER NOT NULL
);

CREATE INDEX idx_tool_calls_at ON tool_calls(at);
CREATE INDEX idx_tool_calls_project_at ON tool_calls(project, at);
CREATE INDEX idx_tool_calls_tool_ok ON tool_calls(tool, ok);
