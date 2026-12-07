-- A client saying they have finished reviewing a sequence: «Enviar revisión».
--
-- Their corrections and notes are saved as they make them, and nothing told
-- them so, nor told the team when they were done: a correction sends no mail
-- at all. Unai wants a button the client presses at the end, so the client
-- knows it arrived and the team hears of it once, with what is waiting.
--
-- One row each time it is pressed with something new, holding what there was
-- to see then: the client's pending proposals and their notes since the last
-- time. The latest row is how a second press with nothing new is told apart
-- (no mail), and how the button says «Enviada» when they come back.
create table if not exists review_submissions (
  id           uuid primary key default gen_random_uuid(),
  org_id       text not null references "organization" ("id") on delete cascade,
  link_id      uuid not null references review_links (id) on delete cascade,
  guest_id     uuid not null references review_guests (id) on delete cascade,
  sequence_id  uuid not null references sequences (id) on delete cascade,
  proposals    integer not null,
  comments     integer not null,
  created_at   timestamptz not null default now()
);

create index if not exists review_submissions_guest_idx
  on review_submissions (sequence_id, guest_id, created_at desc);

-- See 0020: said again rather than assumed from 0010's default privileges.
revoke all on review_submissions from anon, authenticated;
