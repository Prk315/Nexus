-- Write path for the course-material tables (20261219170003_lr_course_material).
--
-- Those tables have no write policy: only the service role writes them. The
-- pipeline (LearnAndRetain ingest_course_material.py) holds only the anon key,
-- and a model must never re-type a 100 KB payload into SQL by hand (the
-- db_write lesson: re-typed text is not exact). So: propose, then apply.
--
--   1. the script INSERTs one payload per source into lr_material_stage (anon may insert);
--   2. a service-role session runs  select lr_material_apply(stage_id)  — which
--      replaces that source's weeks, outline, exercises and links in one transaction.
--
-- The stage table is a queue, read by nothing but the apply function; junk in
-- it changes nothing until a service-role session applies it.
-- Re-applying a source REPLACES its sections and exercises (ids change; links
-- from other sources' exercises INTO it are dropped and come back when those
-- sources are re-applied). Additive only; safe in any order.

create table if not exists lr_material_stage (
  stage_id   bigint generated always as identity primary key,
  c_id       bigint not null,
  sha1       text   not null,
  payload    jsonb  not null,
  staged_at  timestamptz not null default now(),
  applied_at timestamptz,
  result     jsonb
);
alter table lr_material_stage enable row level security;
do $$ begin
  if not exists (select 1 from pg_policies where tablename = 'lr_material_stage' and policyname = 'propose') then
    create policy propose on lr_material_stage for insert to anon, authenticated
      with check (applied_at is null and result is null);
  end if;
  if not exists (select 1 from pg_policies where tablename = 'lr_material_stage' and policyname = 'read_all') then
    create policy read_all on lr_material_stage for select to anon, authenticated using (true);
  end if;
end $$;

create or replace function lr_material_apply(p_stage_id bigint) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  st  lr_material_stage;
  p   jsonb;
  sid bigint;
  n_sec int; n_sc int; n_ex int; n_ec int; n_ep int;
begin
  select * into st from lr_material_stage where stage_id = p_stage_id for update;
  if not found then raise exception 'no stage row %', p_stage_id; end if;
  p := st.payload;

  insert into lr_source (c_id, sha1, paths, title, kind, role, pages, authors, year, note)
  values (st.c_id, st.sha1, array(select jsonb_array_elements_text(p->'paths')), p->>'title', p->>'kind',
          p->>'role', (p->>'pages')::int, p->>'authors', (p->>'year')::int, p->>'note')
  on conflict (c_id, sha1) do update set
    paths = excluded.paths, title = excluded.title, kind = excluded.kind, role = excluded.role,
    pages = excluded.pages, authors = excluded.authors, year = excluded.year, note = excluded.note
  returning source_id into sid;

  delete from lr_source_week where source_id = sid;
  insert into lr_source_week (source_id, week, page_from, page_to, note)
  select sid, (w->>'week')::int, (w->>'page_from')::int, (w->>'page_to')::int, w->>'note'
  from jsonb_array_elements(coalesce(p->'weeks', '[]')) w;

  delete from lr_exercise where source_id = sid;
  delete from lr_source_section where source_id = sid;

  insert into lr_source_section (source_id, ord, level, number, title, kind, page_from, page_to, week)
  select sid, (x->>'ord')::int, coalesce((x->>'level')::int, 1), x->>'number', x->>'title',
         coalesce(x->>'kind', 'section'), (x->>'page_from')::int, (x->>'page_to')::int, (x->>'week')::int
  from jsonb_array_elements(coalesce(p->'sections', '[]')) x;
  get diagnostics n_sec = row_count;

  update lr_source_section c set parent_id = par.section_id
  from jsonb_array_elements(coalesce(p->'sections', '[]')) x, lr_source_section par
  where c.source_id = sid and c.ord = (x->>'ord')::int
    and x->>'parent_ord' is not null and par.source_id = sid and par.ord = (x->>'parent_ord')::int;

  insert into lr_section_concept (section_id, concept_id, relation)
  select ss.section_id, k->>'id', coalesce(k->>'relation', 'introduces')
  from jsonb_array_elements(coalesce(p->'sections', '[]')) x
  cross join jsonb_array_elements(coalesce(x->'concepts', '[]')) k
  join lr_source_section ss on ss.source_id = sid and ss.ord = (x->>'ord')::int
  on conflict do nothing;
  get diagnostics n_sc = row_count;

  insert into lr_exercise (source_id, section_id, label, kind, week, page_from, page_to, parts, summary,
                           difficulty, weight_pct, graded, solution_in_folder)
  select sid, ss.section_id, x->>'label', x->>'kind', (x->>'week')::int, (x->>'page_from')::int,
         (x->>'page_to')::int, (x->>'parts')::int, x->>'summary', (x->>'difficulty')::smallint,
         (x->>'weight_pct')::real, coalesce((x->>'graded')::boolean, false),
         coalesce((x->>'solution_in_folder')::boolean, false)
  from jsonb_array_elements(coalesce(p->'exercises', '[]')) x
  left join lr_source_section ss on ss.source_id = sid and ss.ord = (x->>'section_ord')::int;
  get diagnostics n_ex = row_count;

  insert into lr_exercise_concept (exercise_id, concept_id, relation)
  select ex.exercise_id, k->>'id', coalesce(k->>'relation', 'trains')
  from jsonb_array_elements(coalesce(p->'exercises', '[]')) x
  cross join jsonb_array_elements(coalesce(x->'concepts', '[]')) k
  join lr_exercise ex on ex.source_id = sid and ex.label = x->>'label'
  on conflict do nothing;
  get diagnostics n_ec = row_count;

  -- prereqs: 'Exercise 2.3' (same source) or '<sha8>:Exercise 2.3' (another source of the course)
  insert into lr_exercise_prereq (prereq_id, exercise_id)
  select pe.exercise_id, ex.exercise_id
  from jsonb_array_elements(coalesce(p->'exercises', '[]')) x
  cross join jsonb_array_elements_text(coalesce(x->'prereqs', '[]')) r
  join lr_exercise ex on ex.source_id = sid and ex.label = x->>'label'
  join lr_exercise pe on
    case when r ~ '^[0-9a-f]{8}:'
      then pe.label = substr(r, 10)
           and pe.source_id = (select source_id from lr_source
                               where c_id = st.c_id and sha1 like split_part(r, ':', 1) || '%')
      else pe.source_id = sid and pe.label = r end
  on conflict do nothing;
  get diagnostics n_ep = row_count;

  update lr_material_stage
     set applied_at = now(),
         result = jsonb_build_object('source_id', sid, 'sections', n_sec, 'section_concepts', n_sc,
                                     'exercises', n_ex, 'exercise_concepts', n_ec, 'exercise_prereqs', n_ep)
   where stage_id = p_stage_id
  returning result into p;
  return p;
end $$;

revoke all on function lr_material_apply(bigint) from public, anon, authenticated;
