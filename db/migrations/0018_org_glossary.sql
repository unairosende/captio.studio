-- The terms every project of the organisation obeys, whoever it is for.
--
-- A productora's own name, its people, its studio — they are said in the work
-- it makes for every client, and until now they had to be typed into each
-- client's list or each project's, and the recogniser got them wrong in every
-- one that had not had them typed in yet.
--
-- The broadest of the three lists, so the narrowest wins a clash: project,
-- then client, then this. See `mergeGlossaries` in lib/subtitles/glossary.ts.
--
-- A table of its own rather than a column on "organization", which Better Auth
-- owns and migrates. One row per organisation, created on first write.

create table if not exists org_glossaries (
  org_id      text primary key references "organization" ("id") on delete cascade,
  -- Same shape as projects.glossary — GlossaryEntry in lib/ai/prompt.ts.
  glossary    jsonb not null default '[]'::jsonb,
  updated_at  timestamptz not null default now()
);

drop trigger if exists org_glossaries_touch_updated_at on org_glossaries;
create trigger org_glossaries_touch_updated_at
  before update on org_glossaries
  for each row execute function touch_updated_at();

-- 0010's default privileges cover tables made by the role that ran it; this
-- one may be created from the SQL editor by another. Said again, not assumed.
revoke all on org_glossaries from anon, authenticated;
