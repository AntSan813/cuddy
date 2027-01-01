-- Annotations (core/annotations.ts): a pin he drops on a workspace's page,
-- held for its agent to triage instead of becoming a task on drop. The agent attaches it to a task of its
-- ticket (one it has, or one it adds for it), or dismisses it, saying why;
-- he can do either himself from the Side Panel or the Ticket page.
--
-- annotations:
--   id               ann- and 8 hex digits.
--   ticket_slug      The ticket whose agent triages it, by slug, as tasks
--                    keep theirs. No foreign key, for the same reason as
--                    tasks.ticket_slug.
--   task_id          The task it was attached to; NULL until then. No
--                    foreign key: a task deleted later leaves the record of
--                    what was attached to it.
--   triage_state     pending (the agent has not triaged it), attached or
--                    dismissed.
--   dismiss_reason   Why it was dismissed; NULL otherwise.
--   triaged_by       Who attached or dismissed it: agent or human; NULL
--                    while pending.
--   kind             element, region or note, as a pin's task kind.
--   session_id       The agent session it was sent to.
--   page_url … anchor_json  Where the pin sits on its page, as on tasks.
--   comment          What he wrote on it.
--   attachments_json Its screenshots, [{kind: crop|viewport, relPath}],
--                    relative to the capture root, as task_messages keep them.
--   brief_path       The brief its prompt names, so the capture pruner keeps
--                    the folder while the annotation waits.
--   delivery_state, queued_prompt
--                    sent, or queued: saved while its session waited on a
--                    prompt, the prompt kept for his Send now.
--   *_at             Epoch ms.
-- The states and kinds are checked by cuddy, not by the table, so a later
-- cuddy can add one without rebuilding it (0019's rule).
--
-- A table and its indexes only, no rows: rehearsing it counts every other
-- table the same. Additive only, so v1 can still open a migrated file: v1
-- never reads it.

CREATE TABLE annotations (
  id               TEXT    PRIMARY KEY,
  ticket_slug      TEXT,
  task_id          TEXT,
  triage_state     TEXT    NOT NULL DEFAULT 'pending',
  dismiss_reason   TEXT,
  triaged_by       TEXT,
  kind            TEXT    NOT NULL DEFAULT 'element',
  session_id       TEXT,
  page_url         TEXT,
  page_key         TEXT,
  page_title       TEXT    NOT NULL DEFAULT '',
  selector         TEXT,
  target_text      TEXT,
  anchor_json      TEXT,
  comment          TEXT    NOT NULL DEFAULT '',
  attachments_json TEXT,
  brief_path       TEXT,
  delivery_state   TEXT    NOT NULL DEFAULT 'sent',
  queued_prompt    TEXT,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL
);

CREATE INDEX idx_annotations_ticket_state ON annotations(ticket_slug, triage_state, created_at DESC);
CREATE INDEX idx_annotations_task_id ON annotations(task_id);
CREATE INDEX idx_annotations_page_key ON annotations(page_key, triage_state);
