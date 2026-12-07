-- What a client changes is a proposal until the team applies it.
--
-- Until now a correction made through a review link was written straight into
-- the sequence: the client's words replaced the team's the moment they left
-- the cell, and the only way back was digging through the save history. Unai
-- wants the team to see the client's changes first and take them in with one
-- button — «Aplicar feedback» — saved as a numbered version (v02) they can
-- always go back from.
--
-- ── Proposals ──────────────────────────────────────────────────────────────
-- One row per guest, cue and language, holding what the client wants the line
-- to say and what it said when they proposed it (so the team can see when the
-- line has moved on since). Only pending ones live here: applying writes them
-- into the sequence and deletes them, discarding deletes them, and the record
-- of what was applied is the version it made.
--
-- `cue_index` points at a cue number, and numbers move: splitting or deleting a
-- cue renumbers the ones below it. applyAnchorOps shifts these rows in the same
-- transaction as the cues, as it does for comments.
--
-- No unique index on (guest, cue, lang): shifting every row below an edit by
-- one would collide halfway through the UPDATE. The one writer
-- (proposeEdits) deletes and inserts in a transaction instead.
create table if not exists review_suggestions (
  id           uuid primary key default gen_random_uuid(),
  org_id       text not null references "organization" ("id") on delete cascade,
  sequence_id  uuid not null references sequences (id) on delete cascade,
  guest_id     uuid not null references review_guests (id) on delete cascade,
  -- As TextEdit says it: 'source', or the translation's key.
  lang         text not null,
  cue_index    integer not null,
  text         text not null,
  base_text    text not null,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

create index if not exists review_suggestions_sequence_idx on review_suggestions (sequence_id, cue_index);

-- 0010's default privileges cover tables made by the role that ran it; this
-- one may be created from the SQL editor by another. Said again, not assumed.
revoke all on review_suggestions from anon, authenticated;

-- ── Numbered versions ──────────────────────────────────────────────────────
-- Every save is already a version, called by the sequence's own counter (v37).
-- A milestone is the number people say out loud: v01 is the sequence before
-- the first feedback was applied, v02 after it, v03 after the next round. Set
-- only by applyFeedback, and a save burst never folds into one.
alter table sequence_versions
  add column if not exists milestone integer;

create unique index if not exists sequence_versions_milestone_idx
  on sequence_versions (sequence_id, milestone) where milestone is not null;
