-- A review link can open one sequence instead of the whole project.
--
-- Keweke's client portal shows each client one video, and from it now offers
-- the review of that video's subtitles. A project link handed over there would
-- list every sequence in the captio project, and the team picks that project
-- freely when it imports — so one client could land on another client's work.
-- A link with a sequence opens that sequence and nothing else; without one it
-- opens the project, as every link made until now does.
--
-- On delete cascade: a link to a sequence that no longer exists opens nothing,
-- and the comments made through it went with the sequence already.
alter table review_links
  add column if not exists sequence_id uuid references sequences (id) on delete cascade;

-- linkForSequence looks for a live one before making another.
create index if not exists review_links_sequence_idx on review_links (sequence_id) where sequence_id is not null;
