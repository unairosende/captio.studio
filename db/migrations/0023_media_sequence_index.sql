-- Media found by the sequence it belongs to.
--
-- `media.sequence_id` is a foreign key with `on delete cascade` and the column
-- every editor load filters on (the playable upload, the bytes to delete with a
-- sequence), and nothing indexed it: each of those, and every sequence or
-- project deleted, read the organisation's whole media table to find its rows.
create index if not exists media_sequence_idx on media (sequence_id);
