-- Weekly curriculum mechanism (LearnAndRetain pipeline/course_week, 2026-11-27).
--
-- One "pensum" course per university course, deliberately SEPARATE from the
-- overlapping book paths (c11 CLRS `ad-*`, c13 HQP-book `hqp-*`, c8 Modern C):
-- curriculum = what is in the course folder, and that material stays where it is.
-- Concepts use the id namespace `cw-<course>-wNN-<slug>`; one lr_topic per week.
--
-- Additive only: three course rows + one table. Safe in any order.

insert into lr_course (c_id, title, active) values
  (16, 'AADS — pensum', true),
  (17, 'HQP — pensum',  true),
  (18, 'HPPS — pensum', true)
on conflict (c_id) do nothing;

-- Performance evidence per concept, from every practice surface, so the
-- per-course graph can show where performance is good, lacking, or UNKNOWN.
-- A concept with no rows is unknown — never "weak" (absent is not zero).
--   source  dojo  — code-practice /review verdict  (exercised | superficial | missed)
--           gate  — Concept Module gate item, graded by the tutor (correct | incorrect)
--           test  — Concept Module test item                       (correct | incorrect)
--   ref     the item that produced it: '<lesson-key>#<item-id>' or 'dojo:<project>'
-- Idempotent re-sync: one row per (user, source, ref, concept); a re-run updates.
create table if not exists lr_concept_evidence (
  id          bigint generated always as identity primary key,
  user_id     text        not null default 'default',
  concept_id  text        not null references lr_concept(concept_id) on delete cascade,
  source      text        not null,
  ref         text        not null,
  verdict     text        not null,
  score       real        not null,
  at          timestamptz not null default now(),
  unique (user_id, source, ref, concept_id)
);

create index if not exists lr_concept_evidence_concept_idx
  on lr_concept_evidence (user_id, concept_id);

-- Same posture as the rest of the lr_ family (user_id 'default', anon role).
-- Learning evidence only — no personal or credential data.
alter table lr_concept_evidence enable row level security;
do $$ begin
  if not exists (select 1 from pg_policies where tablename = 'lr_concept_evidence' and policyname = 'anon_all') then
    create policy anon_all on lr_concept_evidence for all to public using (true) with check (true);
  end if;
end $$;
