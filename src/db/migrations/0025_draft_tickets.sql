-- Draft tickets (cuddy v2): a ticket made for a chat he adopted
-- from the Side Panel before deciding it is work (agent.adopt --draft,
-- session.adopt_draft). It holds the chat's run, tasks and loop like any
-- ticket, but stays off his backlog: the Chart, the Deck's counts, the
-- ready queue, ticket lists and stats leave it out until he promotes it
-- (ticket.promote), which clears the flag in the project he chooses.
--
-- tickets.draft  1 for a draft, 0 for every other ticket. Every existing
--                ticket, and every ticket v1 creates after a rollback (its
--                INSERT names its columns), takes the default: not a draft.
--
-- No index: the table is read whole wherever drafts are left out, and a
-- flag with two values narrows nothing an index could use.
--
-- A column only, no rows: rehearsing it counts every table the same.
-- Additive only, so v1 can still open a migrated file: v1 never reads it.

ALTER TABLE tickets ADD COLUMN draft INTEGER NOT NULL DEFAULT 0;
