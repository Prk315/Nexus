-- Code libraries and LaTeX papers have no pages, so their size was invisible in
-- the material structure. Additive: one nullable column on lr_source, two on
-- lr_source_section, lr_material_apply writes them, and the scale view gains a
-- trailing `lines` column. Safe in any order; nothing reads these yet.

alter table lr_source add column if not exists lines int;
alter table lr_source_section add column if not exists line_from int;
alter table lr_source_section add column if not exists line_to int;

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

  insert into lr_source (c_id, sha1, paths, title, kind, role, pages, lines, authors, year, note)
  values (st.c_id, st.sha1, array(select jsonb_array_elements_text(p->'paths')), p->>'title', p->>'kind',
          p->>'role', (p->>'pages')::int, (p->>'lines')::int, p->>'authors', (p->>'year')::int, p->>'note')
  on conflict (c_id, sha1) do update set
    paths = excluded.paths, title = excluded.title, kind = excluded.kind, role = excluded.role,
    pages = excluded.pages, lines = excluded.lines, authors = excluded.authors, year = excluded.year, note = excluded.note
  returning source_id into sid;

  delete from lr_source_week where source_id = sid;
  insert into lr_source_week (source_id, week, page_from, page_to, note)
  select sid, (w->>'week')::int, (w->>'page_from')::int, (w->>'page_to')::int, w->>'note'
  from jsonb_array_elements(coalesce(p->'weeks', '[]')) w;

  delete from lr_exercise where source_id = sid;
  delete from lr_source_section where source_id = sid;

  insert into lr_source_section (source_id, ord, level, number, title, kind, page_from, page_to, week,
                                 line_from, line_to)
  select sid, (x->>'ord')::int, coalesce((x->>'level')::int, 1), x->>'number', x->>'title',
         coalesce(x->>'kind', 'section'), (x->>'page_from')::int, (x->>'page_to')::int, (x->>'week')::int,
         (x->>'line_from')::int, (x->>'line_to')::int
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
       and w.role in ('reference', 'excluded')) as pages_reference,
  -- code and LaTeX have no pages: their size is lines (distinct sources, teaching roles only)
  (select coalesce(sum(s.lines), 0) from lr_source s
     where s.c_id = c.c_id and s.role not in ('reference', 'excluded')
       and exists (select 1 from lr_source_week sw where sw.source_id = s.source_id
                   and sw.week is not distinct from x.week)) as lines
from (select distinct c_id from lr_source) c
cross join lateral (
  select week from lr_source_week sw join lr_source s using (source_id) where s.c_id = c.c_id
  union select week from concepts k where k.c_id = c.c_id
) x;
