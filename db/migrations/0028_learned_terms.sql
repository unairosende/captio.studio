-- What a project learns by itself from the team's corrections.
--
-- Unai asked (2026-12-09) that a project remember its terms without anybody
-- typing them into the glossary. Two kinds, both written by the server after a
-- save (lib/learn.ts): a name corrected in a transcription, filed as a spelling
-- with its misspellings, and a term a translator rendered differently from the
-- machine, filed as a rendering for that language. See lib/subtitles/learned.ts.
--
-- A column of its own rather than entries in `glossary`: the editor saves its
-- copy of the glossary whole, so anything written into it meanwhile would be
-- erased by the next save. Nothing the browser sends writes this column except
-- forgetting one entry.
alter table projects
  add column if not exists learned jsonb not null default '[]'::jsonb;
