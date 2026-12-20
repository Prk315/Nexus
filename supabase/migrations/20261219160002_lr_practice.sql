-- Dynamic deliberate practice (the course "dojo"), 2026-12-19.
--
-- Replaces the hand-written archetype catalogs (code-practice ARCHETYPES-aads.md /
-- ARCHETYPES-hqp.md: fixed forms, fixed week tables, concept families typed in by
-- hand) with a data-driven loop:
--
--   lr_practice_brief(course)  — the course's pensum DAG turned into facts: per
--                                concept its week, prereqs, dependents, newest
--                                evidence, memory, last time practised, and
--                                whether a weak prerequisite blocks it
--   /practice <course>         — an Opus agent (code-practice skill) reads the
--                                brief, decides WHICH concepts to train and at
--                                WHAT difficulty, and authors the session in the
--                                course's medium
--   lr_practice_session        — every plan, what was authored for it, and the
--                                outcome; /review verdicts land in
--                                lr_concept_evidence as before (source 'dojo'),
--                                so the next brief sees them
--
-- New weeks enter through the DAG (course_week ingest) and are picked up by the
-- next brief — nothing to re-author by hand.
--
-- Additive only: two tables, two functions, one trigger. Safe in any order.

-- ── Course registry ──────────────────────────────────────────────────────────
-- Which pensum DAG a course plans from, and the medium its sessions are authored
-- in. A course without a pensum graph (VR, and HPPS until its folder is ingested)
-- has a row but no c_id: the brief says so instead of planning from nothing.
create table if not exists lr_practice_course (
  course_key    text primary key,
  label         text    not null,
  title         text    not null,
  pensum_c_id   bigint  references lr_course(c_id),
  term_start    date,
  medium        jsonb   not null default '{}'::jsonb,
  active        boolean not null default true,
  note          text
);

insert into lr_practice_course (course_key, label, title, pensum_c_id, term_start, medium, note) values
  ('aads', 'AADS', 'Advanced Algorithms and Data Structures', 16, '2026-11-16',
   '{"kind":"code","repo":"code-practice","track":"aads","language":"python","profile":"media/aads.md"}', null),
  ('hqp',  'HQP',  'Hybrid Quantum Programming',              17, '2026-11-16',
   '{"kind":"code","repo":"code-practice","track":"hqp","language":"haskell","profile":"media/hqp.md"}', null),
  ('hpps', 'HPPS', 'High Performance Programming and Systems', 18, null,
   '{"kind":"code","repo":"code-practice","track":"hpps","language":"c","profile":"media/hpps.md"}',
   'Pensum graph not ingested yet (course_week: infra only until the new course folder).'),
  ('vr',   'VR',   'Virtual Reality',                          null, null,
   '{"kind":"unset","profile":"media/vr.md"}',
   'No pensum graph and no medium decided yet.')
on conflict (course_key) do nothing;

-- ── Sessions ─────────────────────────────────────────────────────────────────
-- plan (written by the planner, validated below):
--   { "assessment": "<the holistic read: new / recent / difficult>",
--     "focus": "<one sentence>", "minutes": 90, "rung": "L1",
--     "items": [ { "concept_id": "cw-…", "role": "new|review|repair|stretch|support",
--                  "target": "trace|apply|adapt|transfer", "rationale": "…" } ],
--     "reps":  [ { "slug": "…", "concept_ids": ["cw-…"], "shape": "<what is built>" } ] }
-- artifact: { "repo": "code-practice", "projects": ["17-…", …] }
-- outcome:  { "verdicts": { "<concept_id>": "exercised|superficial|missed" }, "note": "…" }
create table if not exists lr_practice_session (
  session_id    bigint generated always as identity primary key,
  user_id       text        not null default 'default',
  course_key    text        not null references lr_practice_course(course_key),
  slug          text        not null,
  status        text        not null default 'planned',
  plan          jsonb       not null,
  artifact      jsonb,
  outcome       jsonb,
  authored_by   text,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  completed_at  timestamptz,
  unique (user_id, slug)
);

create index if not exists lr_practice_session_course_idx
  on lr_practice_session (user_id, course_key, created_at desc);

-- A plan that names a concept outside the course's own DAG fails LOUDLY: the
-- curriculum boundary (only what is in the course folder) is enforced here, not
-- left to the agent's discipline. Same for unknown roles/targets/statuses.
create or replace function lr_practice_session_check() returns trigger
language plpgsql as $$
declare
  it     jsonb;
  v_cid  bigint;
  cid    text;
begin
  if new.status not in ('planned', 'authored', 'active', 'done', 'abandoned') then
    raise exception 'lr_practice_session: unknown status %', new.status;
  end if;
  if jsonb_typeof(new.plan->'items') is distinct from 'array'
     or jsonb_array_length(new.plan->'items') = 0 then
    raise exception 'lr_practice_session: plan.items must be a non-empty array';
  end if;
  select pensum_c_id into v_cid from lr_practice_course where course_key = new.course_key;
  if v_cid is null then
    raise exception 'lr_practice_session: course % has no pensum graph to plan from', new.course_key;
  end if;
  for it in select * from jsonb_array_elements(new.plan->'items') loop
    cid := it->>'concept_id';
    if not exists (select 1 from lr_concept k join lr_topic t on t.t_id = k.t_id
                   where k.concept_id = cid and t.c_id = v_cid) then
      raise exception 'lr_practice_session: concept % is not in the % pensum graph', cid, new.course_key;
    end if;
    if coalesce(it->>'role', '') not in ('new', 'review', 'repair', 'stretch', 'support') then
      raise exception 'lr_practice_session: % has unknown role %', cid, it->>'role';
    end if;
    if coalesce(it->>'target', '') not in ('trace', 'apply', 'adapt', 'transfer') then
      raise exception 'lr_practice_session: % has unknown target %', cid, it->>'target';
    end if;
  end loop;
  new.updated_at := now();
  if new.status in ('done', 'abandoned') and new.completed_at is null then
    new.completed_at := now();
  end if;
  return new;
end $$;

drop trigger if exists lr_practice_session_check on lr_practice_session;
create trigger lr_practice_session_check
  before insert or update on lr_practice_session
  for each row execute function lr_practice_session_check();

-- Same posture as the rest of the lr_ family (user_id 'default', anon role):
-- the dojo's tools hold only the public anon key. Learning data only.
alter table lr_practice_course  enable row level security;
alter table lr_practice_session enable row level security;
do $$ begin
  if not exists (select 1 from pg_policies where tablename = 'lr_practice_course' and policyname = 'anon_read') then
    create policy anon_read on lr_practice_course for select to public using (true);
  end if;
  if not exists (select 1 from pg_policies where tablename = 'lr_practice_session' and policyname = 'anon_all') then
    create policy anon_all on lr_practice_session for all to public using (true) with check (true);
  end if;
end $$;

-- ── The brief ────────────────────────────────────────────────────────────────
-- One round trip, facts only — the agent does the judging. Per concept:
--   state     unknown  no evidence at all (absent is NOT weak)
--             holding  newest evidence is a full success (score 1)
--             shaky    newest evidence partial (superficial = 0.5)
--             missed   newest evidence a failure (score 0)
--   The NEWEST evidence decides, never the count: one old success must not
--   outvote a later miss (the code-practice verdict_log rule).
--   blocked_by  prerequisites whose state is shaky or missed
--   days_since  since the last evidence or the last plan that included it
-- current_week is counted from term_start (week 1 = the first 7 days).
create or replace function lr_practice_brief(p_course text, p_user text default 'default')
returns jsonb
language sql stable
as $$
with c as (
  select * from lr_practice_course where course_key = p_course
),
topics as (
  select t.t_id, nullif(substring(t.title from 'W(\d+)'), '')::int as week
  from lr_topic t join c on t.c_id = c.pensum_c_id
),
con as (
  select k.concept_id as id, k.title, coalesce(k.item_type, k.kind) as kind,
         tp.week, k.description, k.source_ref
  from lr_concept k join topics tp on tp.t_id = k.t_id
),
ev as (
  select e.concept_id,
         count(*)                                         as n,
         count(*) filter (where e.score < 1)              as n_short,
         (array_agg(e.verdict order by e.at desc))[1]     as verdict,
         (array_agg(e.score   order by e.at desc))[1]     as score,
         (array_agg(e.source  order by e.at desc))[1]     as source,
         max(e.at)                                        as at
  from lr_concept_evidence e join con on con.id = e.concept_id
  where e.user_id = p_user
  group by e.concept_id
),
mem as (
  select m.concept_id,
         round((m.value_alpha / nullif(m.value_alpha + m.value_beta, 0))::numeric, 2) as p,
         m.stability_days, m.last_reviewed
  from lr_memory_state m join con on con.id = m.concept_id
  where m.user_id = p_user
),
pre as (
  select p.concept_id, array_agg(p.prereq_id order by p.prereq_id) as prereqs
  from lr_concept_prereq p join con on con.id = p.concept_id
  group by p.concept_id
),
dep as (
  select p.prereq_id as id, count(*) as n
  from lr_concept_prereq p join con on con.id = p.prereq_id
  group by p.prereq_id
),
sess as (
  select s.* from lr_practice_session s
  where s.user_id = p_user and s.course_key = p_course
),
planned as (
  select it->>'concept_id' as id, max(s.created_at) as at, count(*) as n
  from sess s, jsonb_array_elements(s.plan->'items') it
  where s.status <> 'abandoned'
  group by 1
),
state as (
  select con.id,
         case when ev.n is null then 'unknown'
              when ev.score >= 1 then 'holding'
              when ev.score > 0  then 'shaky'
              else 'missed' end as state
  from con left join ev on ev.concept_id = con.id
),
blocked as (
  select p.concept_id as id, array_agg(p.prereq_id order by p.prereq_id) as by
  from lr_concept_prereq p join state s on s.id = p.prereq_id
  where s.state in ('shaky', 'missed')
  group by p.concept_id
),
rows as (
  select con.week, con.id, jsonb_strip_nulls(jsonb_build_object(
    'id', con.id, 'week', con.week, 'title', con.title, 'kind', con.kind,
    'description', con.description, 'source', con.source_ref,
    'prereqs', to_jsonb(pre.prereqs), 'dependents', coalesce(dep.n, 0),
    'state', st.state,
    'evidence', case when ev.n is null then null else jsonb_build_object(
        'n', ev.n, 'n_short', ev.n_short, 'newest', ev.verdict,
        'score', ev.score, 'source', ev.source, 'at', ev.at) end,
    'memory', case when mem.concept_id is null then null else jsonb_build_object(
        'p', mem.p, 'stability_days', mem.stability_days, 'last_reviewed', mem.last_reviewed) end,
    'planned', case when planned.id is null then null else jsonb_build_object(
        'times', planned.n, 'last', planned.at) end,
    'days_since', (current_date - greatest(ev.at, planned.at, mem.last_reviewed)::date),
    'blocked_by', to_jsonb(blocked.by)
  )) as j
  from con
  join state st on st.id = con.id
  left join ev      on ev.concept_id = con.id
  left join mem     on mem.concept_id = con.id
  left join pre     on pre.concept_id = con.id
  left join dep     on dep.id = con.id
  left join planned on planned.id = con.id
  left join blocked on blocked.id = con.id
)
select jsonb_strip_nulls(jsonb_build_object(
  'course', p_course,
  'generated_at', now(),
  'found', exists (select 1 from c),
  'label', (select label from c),
  'title', (select title from c),
  'medium', (select medium from c),
  'note', (select note from c),
  'has_graph', exists (select 1 from con),
  'term_start', (select term_start from c),
  'current_week', (select case when term_start is null then null
                          else greatest(1, (current_date - term_start) / 7 + 1) end from c),
  'weeks', (select coalesce(jsonb_agg(jsonb_build_object('week', w, 'concepts', n) order by w), '[]')
            from (select week as w, count(*) as n from con group by week) x),
  'counts', (select jsonb_object_agg(state, n)
             from (select state, count(*) as n from state group by state) x),
  'concepts', (select coalesce(jsonb_agg(j order by week, id), '[]') from rows),
  'edges', (select count(*) from lr_concept_prereq p join con on con.id = p.concept_id),
  'recent_sessions', (select coalesce(jsonb_agg(x.j order by x.created_at desc), '[]') from (
      select s.created_at, jsonb_strip_nulls(jsonb_build_object(
        'slug', s.slug, 'status', s.status, 'created_at', s.created_at,
        'focus', s.plan->>'focus', 'rung', s.plan->>'rung',
        'items', (select jsonb_agg(jsonb_build_object(
                    'id', it->>'concept_id', 'role', it->>'role', 'target', it->>'target'))
                  from jsonb_array_elements(s.plan->'items') it),
        'outcome', s.outcome)) as j
      from sess s order by s.created_at desc limit 6) x),
  'dojo_projects', (select coalesce(jsonb_agg(jsonb_build_object(
        'project', d.project, 'title', d.title, 'status', d.status, 'level', d.level,
        'updated_at', d.updated_at) order by d.updated_at desc), '[]')
      from dojo_projects d, c
      where d.user_id = p_user and d.track = c.medium->>'track')
));
$$;

comment on function lr_practice_brief(text, text) is
  'Facts for the /practice planner: the course pensum DAG with per-concept state (newest evidence decides; no evidence = unknown, never weak), blockers, recency, and recent sessions.';
