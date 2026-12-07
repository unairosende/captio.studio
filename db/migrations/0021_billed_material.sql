-- What was charged stays charged when the work is deleted.
--
-- The trial and the monthly allowance were sums of `billed_seconds` over the
-- media and sequences rows. Those rows cascade away with their project, so a
-- trial that transcribed 30 minutes, exported the file and deleted the
-- sequence had its 30 minutes back — every time. This table is the record of
-- each charge, one row per charge; the material it was for may go, the row
-- stays (`on delete set null`), and only the organisation's own erasure takes it.
--
-- `media.billed_seconds` and `sequences.billed_seconds` keep their meaning as
-- "how much of this material is already paid for", which is what decides
-- whether the next translation charges anything. They are no longer what the
-- allowance is summed from, so a duplicated project can carry them over
-- without counting the same minutes twice.
create table if not exists billed_material (
  id           uuid primary key default gen_random_uuid(),
  org_id       text not null references "organization" ("id") on delete cascade,
  media_id     uuid references media (id) on delete set null,
  sequence_id  uuid references sequences (id) on delete set null,
  seconds      integer not null check (seconds > 0),
  billed_at    timestamptz not null default now()
);

-- A transcription holds the upload's declared length here before the provider
-- is paid, so ten jobs started at once cannot all fit in one minute of trial.
-- Set means a hold: replaced by the real charge when the transcript arrives,
-- deleted if it fails, and ignored once it lapses, so a function killed
-- mid-job gives the minutes back on its own.
alter table billed_material add column if not exists held_until timestamptz;

create index if not exists billed_material_org_month_idx on billed_material (org_id, billed_at);

-- See 0020: said again rather than assumed from 0010's default privileges.
revoke all on billed_material from anon, authenticated;

-- Every charge made so far, so nobody's allowance moves when this lands.
-- Guarded so a re-run does not copy them twice.
insert into billed_material (org_id, media_id, seconds, billed_at)
select m.org_id, m.id, m.billed_seconds, m.billed_at
  from media m
 where m.billed_at is not null and m.billed_seconds > 0
   and not exists (select 1 from billed_material b where b.media_id = m.id);

insert into billed_material (org_id, sequence_id, seconds, billed_at)
select s.org_id, s.id, s.billed_seconds, s.billed_at
  from sequences s
 where s.billed_at is not null and s.billed_seconds > 0
   and not exists (select 1 from billed_material b where b.sequence_id = s.id);
