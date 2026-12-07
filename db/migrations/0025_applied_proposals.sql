-- A client's correction keeps its row once the team applies it.
--
-- Until now applying a proposal wrote it into the sequence and deleted it, so
-- nothing said afterwards which lines the client had changed. Unai wants the
-- editor to paint them: orange while a proposal waits, green once applied —
-- the same as a comment, open then resolved.
--
-- Applying sets `applied_at` instead of deleting. Discarding still deletes:
-- a correction the team said no to changed nothing. Pending is
-- `applied_at is null`, and everything that read «the proposals» before —
-- the count, the review view, what the client sees, «Enviar revisión» —
-- reads only those. The anchors move applied rows like any other, so the mark
-- follows its cue through splits and deletions.
--
-- Rows applied before this migration were deleted then; they are not
-- rebuilt from the versions, whose cue numbers may have moved since.
alter table review_suggestions
  add column if not exists applied_at timestamptz;
