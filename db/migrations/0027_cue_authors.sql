-- Who last wrote each line.
--
-- Unai wants to see what each person on the team does: in the editor, every
-- text cell shows the initials of whoever last changed its words, with the
-- name and how long ago on hover. The client counts too, through a review
-- link. What the machine wrote — transcription, translation, an imported file
-- — carries no mark until a person changes it, and moving a cue in time is
-- not writing it.
--
-- One row per cue and language. `cue_index` points at a cue number, and
-- numbers move, so the rows are recomputed by the save that moves them, in
-- the same transaction, from the track before and after it
-- (lib/subtitles/authors.ts). Never shifted in place, which is what lets the
-- primary key hold one mark per cell.
create table if not exists cue_authors (
  org_id       text not null references "organization" ("id") on delete cascade,
  sequence_id  uuid not null references sequences (id) on delete cascade,
  -- As TextEdit says it: 'source', or the translation's key.
  lang         text not null,
  cue_index    integer not null,
  -- No foreign key, like every other column naming a user: a mark is never a
  -- reason for a save to fail. A user who is gone has no name, and no mark shows.
  author_id    text,
  guest_id     uuid references review_guests (id) on delete cascade,
  at           timestamptz not null default now(),
  primary key (sequence_id, lang, cue_index),
  check ((author_id is null) <> (guest_id is null))
);

-- 0010's default privileges cover tables made by the role that ran it; this
-- one may be created from the SQL editor by another. Said again, not assumed.
revoke all on cue_authors from anon, authenticated;

-- The sequences written before this table existed get their marks read back
-- from the last thirty days of saved versions the first time somebody opens
-- them (lib/db/authors.ts). The ones made from now on are tracked from their
-- first save, so they start out rebuilt.
alter table sequences
  add column if not exists authors_rebuilt boolean not null default false;
alter table sequences
  alter column authors_rebuilt set default true;
