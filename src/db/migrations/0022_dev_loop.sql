-- A ticket's dev loop (core/loop.ts): its steps as a small revisable graph
-- (read → plan → build → verify → ship by default; read → investigate →
-- report for a findings ticket), kept as the events that made it.
--
-- loop_events: one row per change to one ticket's loop, oldest first by id.
--   ticket_slug  The ticket whose loop it is, by slug, as tasks keep theirs.
--                No foreign key, for the same reason as tasks.ticket_slug.
--   at           Epoch ms.
--   by           Who made it: agent or human.
--   type         init, enter, complete, skip, require, amend or evidence.
--   data         The rest of the event, as JSON (core/loop.ts reads it).
-- The values are checked by cuddy, not by the table, so a later cuddy can
-- add an event type without rebuilding it.
--
-- tasks.loop_step_id: the step of its ticket's loop a task belongs to;
-- NULL for none. A task never defines the graph: the loop counts the tasks
-- that name each step when it is read.
--
-- tickets.deliverable: what the ticket delivers. NULL or 'change' for a
-- change (the default loop), 'findings' for a research, audit or spike
-- ticket (the findings loop, and no pull request).
--
-- Tables and columns only, no rows: rehearsing it counts every other table
-- the same. Additive only, so v1 can still open a migrated file: v1 never
-- reads any of them, and a row v1 writes after a rollback takes NULL.

CREATE TABLE loop_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_slug TEXT    NOT NULL,
  at          INTEGER NOT NULL,
  by          TEXT    NOT NULL,
  type        TEXT    NOT NULL,
  data        TEXT    NOT NULL DEFAULT '{}'
);

CREATE INDEX idx_loop_events_ticket_id ON loop_events(ticket_slug, id ASC);

ALTER TABLE tasks ADD COLUMN loop_step_id TEXT;

ALTER TABLE tickets ADD COLUMN deliverable TEXT;
