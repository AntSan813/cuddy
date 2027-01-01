-- Per-session harness feature configuration (cuddy v2): sparse JSON diff of
-- feature overrides against defaults (`tasks`, `loop`, `telemetry`). NULL
-- means every feature takes its default for the ticket (`loop: false` on a
-- draft, `true` otherwise; `tasks` and `telemetry` always default `true`).
--
-- A column only, no rows: rehearsing it counts every table the same.
-- Additive only, so older builds can still open a migrated file.

ALTER TABLE runs ADD COLUMN features_json TEXT;
