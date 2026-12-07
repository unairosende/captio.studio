-- Each sequence has one person who administers it.
--
-- Until now every member could do everything to every sequence: delete it,
-- send it to the client, apply the client's feedback, restore an old version
-- over everybody's work. Unai wants the person who made a sequence to answer
-- for it. The rest of the team still writes, comments and translates; only the
-- administrator — or an owner or admin of the organisation, so no sequence is
-- left without one when somebody leaves — deletes it, renames it, drops a
-- language, changes its properties, restores a version, sends it, and applies
-- or discards the client's proposals. lib/sequence-admin.ts says which change
-- is which.
--
-- Separate from created_by because it can be handed over; created_by stays a
-- record of who made it. Null means nobody in particular: the organisation's
-- owners and admins act for it.
alter table sequences
  add column if not exists admin_id text;

update sequences set admin_id = created_by where admin_id is null;
