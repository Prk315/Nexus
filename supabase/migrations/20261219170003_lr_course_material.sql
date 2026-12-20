-- Course material as a linked structure (LearnAndRetain pipeline/course_week, 2026-12-19).
--
-- The pensum graph (lr_concept + lr_concept_prereq under c16 AADS / c17 HQP)
-- said WHAT a course teaches; nothing said WHERE, or how much material there
-- is. These tables register the course folder itself:
--
--   lr_source            one row per distinct document (deduplicated by sha1 —
--                        the same PDF in two week folders is ONE source)
--   lr_source_week       which pages of a source belong to which course week
--                        (M&R pp.1–8 → W02, pp.9–19 → W03); week NULL = course-wide
--   lr_source_section    the document's own outline (chapter → section → …),
--                        page ranges; parent_id + ord give the topology
--   lr_section_concept   where each concept is taught (introduces/develops/applies)
--   lr_exercise          every exercise, problem, exam question and graded task
--                        in the material, located by section and page
--   lr_exercise_concept  which concepts an exercise trains or requires
--   lr_exercise_prereq   exercise → exercise ("uses the result of 2.3")
--
-- Graded work is registered (so its concept needs are visible) but never
-- solved: summaries say what is asked at topic level only. Solution files that
-- ship next to problems are recorded as solution_in_folder, never read.
--
-- Curriculum data, not personal data: readable by everyone, writable only by
-- the service role (no write policy) — the 13 world-writable tables are the
-- mistake not to repeat. Additive only; safe in any order.

create table if not exists lr_source (
  source_id  bigint generated always as identity primary key,
  c_id       bigint not null references lr_course(c_id) on delete cascade,
  sha1       text   not null,
  paths      text[] not null,          -- every path (relative to the course folder) holding these bytes
  title      text   not null,
  kind       text   not null,          -- lecture_notes | slides | handout | book | book_excerpt | paper | talk
                                       -- | exam | assignment | code_problems | code_exercises | reading_list
                                       -- | project_ideas | video | other
  role       text   not null,          -- primary | supporting | reference | exam | graded | excluded
  pages      int,
  authors    text,
  year       int,
  note       text,
  unique (c_id, sha1)
);

create table if not exists lr_source_week (
  id         bigint generated always as identity primary key,
  source_id  bigint not null references lr_source(source_id) on delete cascade,
  week       int,                      -- NULL = course-wide (exams, library, project ideas)
  page_from  int,
  page_to    int,
  note       text
);
create unique index if not exists lr_source_week_uq
  on lr_source_week (source_id, coalesce(week, 0), coalesce(page_from, 0));

create table if not exists lr_source_section (
  section_id bigint generated always as identity primary key,
  source_id  bigint not null references lr_source(source_id) on delete cascade,
  parent_id  bigint references lr_source_section(section_id) on delete cascade,
  ord        int    not null,          -- document order within the source
  level      int    not null default 1,
  number     text,                     -- '6.3.1', 'Slide 12–18', NULL
  title      text   not null,
  kind       text   not null default 'section',  -- part | chapter | section | subsection | slide_group
                                                 -- | exercises | appendix | frontmatter | references | file
  page_from  int,
  page_to    int,
  week       int,                      -- denormalised from lr_source_week for fast per-week reads
  unique (source_id, ord)
);
create index if not exists lr_source_section_parent_idx on lr_source_section (parent_id);

create table if not exists lr_section_concept (
  section_id bigint not null references lr_source_section(section_id) on delete cascade,
  concept_id text   not null references lr_concept(concept_id) on delete cascade,
  relation   text   not null default 'introduces',  -- introduces | develops | applies | cites
  primary key (section_id, concept_id)
);
create index if not exists lr_section_concept_concept_idx on lr_section_concept (concept_id);

create table if not exists lr_exercise (
  exercise_id        bigint generated always as identity primary key,
  source_id          bigint not null references lr_source(source_id) on delete cascade,
  section_id         bigint references lr_source_section(section_id) on delete set null,
  label              text   not null,  -- 'Exercise 2.11', 'Problem 7.2', 'Q3', 'MeasurementProblem.hs'
  kind               text   not null,  -- exercise | problem | code_problem | exam_question | assignment_task
  week               int,
  page_from          int,
  page_to            int,
  parts              int,              -- number of sub-questions (a, b, c …)
  summary            text,             -- what is asked, paraphrased; topic level only for graded work
  difficulty         smallint,         -- 1–4 when the source or the author can tell; NULL = unknown
  weight_pct         real,             -- exam weight when the paper states it
  graded             boolean not null default false,
  solution_in_folder boolean not null default false,
  unique (source_id, label)
);

create table if not exists lr_exercise_concept (
  exercise_id bigint not null references lr_exercise(exercise_id) on delete cascade,
  concept_id  text   not null references lr_concept(concept_id) on delete cascade,
  relation    text   not null default 'trains',  -- trains | requires
  primary key (exercise_id, concept_id)
);
create index if not exists lr_exercise_concept_concept_idx on lr_exercise_concept (concept_id);

create table if not exists lr_exercise_prereq (
  prereq_id   bigint not null references lr_exercise(exercise_id) on delete cascade,
  exercise_id bigint not null references lr_exercise(exercise_id) on delete cascade,
  primary key (prereq_id, exercise_id)
);

-- The true scale of a course, per week: documents, pages, outline, exercises,
-- concepts, and how much of each is linked. week NULL = course-wide material.
create or replace view lr_course_material_scale with (security_invoker = true) as
with w as (
  select s.c_id, sw.week, s.source_id, s.role,
         coalesce(sw.page_to - sw.page_from + 1, s.pages) as pages
  from lr_source s join lr_source_week sw using (source_id)
), concepts as (
  select t.c_id, nullif(substring(t.title from 'W(\d+)'), '')::int as week, c.concept_id
  from lr_concept c join lr_topic t using (t_id)
  where t.c_id in (select distinct c_id from lr_source)
)
select c.c_id, x.week,
  (select count(distinct source_id) from w where w.c_id = c.c_id and w.week is not distinct from x.week) as sources,
  -- teaching pages only: an overlay slide deck duplicating its handout is role 'reference'
  (select coalesce(sum(pages), 0) from w where w.c_id = c.c_id and w.week is not distinct from x.week
       and w.role not in ('reference', 'excluded')) as pages,
  (select count(*) from lr_source_section ss join lr_source s using (source_id)
     where s.c_id = c.c_id and ss.week is not distinct from x.week) as sections,
  (select count(*) from lr_exercise e join lr_source s using (source_id)
     where s.c_id = c.c_id and e.week is not distinct from x.week) as exercises,
  (select count(*) from lr_exercise e join lr_source s using (source_id)
     where s.c_id = c.c_id and e.week is not distinct from x.week
       and exists (select 1 from lr_exercise_concept ec where ec.exercise_id = e.exercise_id)) as exercises_linked,
  (select count(*) from concepts k where k.c_id = c.c_id and k.week is not distinct from x.week) as concepts,
  (select count(*) from concepts k where k.c_id = c.c_id and k.week is not distinct from x.week
       and exists (select 1 from lr_section_concept sc where sc.concept_id = k.concept_id)) as concepts_located,
  (select coalesce(sum(pages), 0) from w where w.c_id = c.c_id and w.week is not distinct from x.week
       and w.role in ('reference', 'excluded')) as pages_reference
from (select distinct c_id from lr_source) c
cross join lateral (
  select week from lr_source_week sw join lr_source s using (source_id) where s.c_id = c.c_id
  union select week from concepts k where k.c_id = c.c_id
) x;

do $$
declare t text;
begin
  foreach t in array array['lr_source','lr_source_week','lr_source_section','lr_section_concept',
                           'lr_exercise','lr_exercise_concept','lr_exercise_prereq'] loop
    execute format('alter table %I enable row level security', t);
    if not exists (select 1 from pg_policies where tablename = t and policyname = 'read_all') then
      execute format('create policy read_all on %I for select to anon, authenticated using (true)', t);
    end if;
  end loop;
end $$;

grant select on lr_course_material_scale to anon, authenticated;
