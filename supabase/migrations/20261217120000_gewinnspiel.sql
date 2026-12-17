-- ODOJ Gewinnspiel (17.12.2026): Lose = erledigte Einsätze.
-- NUR NEU: eine Abfrage-Funktion. Es werden keine Daten verändert.
--
-- Ein Los zählt pro Bewerbung (= eine Person bei einem Einsatz), wenn
--   * die Bewerbung angenommen/abgeschlossen ist,
--   * die Person nicht storniert hat und nicht als "nicht erschienen"
--     bzw. "abgesagt" gemeldet ist (auch das neue Feld einsatz_status),
--   * der Einsatz (Datum + Endzeit, Europe/Vienna, auch über Mitternacht)
--     vorbei ist und
--   * er vor Ende des Gewinnspiels (p_ende, inklusive) endete.
-- Rückgabe: nur Zahlen/Datum, keine Namen oder IDs.
--   lose_gesamt   Lose im Topf
--   erster_einsatz Datum des frühesten erledigten Einsatzes
--   meine_lose    Lose der angemeldeten Person (NULL, wenn nicht angemeldet)
-- to_jsonb(b)->>'einsatz_status' statt b.einsatz_status: funktioniert auch,
-- solange "Einsatz prüfen" (Spalte einsatz_status) noch nicht überall da ist.
--
-- Zurück: drop function if exists public.gewinnspiel_status(date);

create or replace function public.gewinnspiel_status(p_ende date)
returns table (lose_gesamt integer, erster_einsatz date, meine_lose integer)
language sql
stable
security definer
set search_path = public
as $$
  with e as (
    select
      b.jobber_id,
      coalesce(t.datum, j.datum) as tag,
      (coalesce(t.datum, j.datum)
         + coalesce(t.uhrzeit_bis::text, t.uhrzeit_von::text, j.uhrzeit_bis::text, j.uhrzeit_von::text, '00:00')::time
         + case when coalesce(t.uhrzeit_von::text, j.uhrzeit_von::text) is not null
                     and coalesce(t.uhrzeit_bis::text, j.uhrzeit_bis::text) is not null
                     and coalesce(t.uhrzeit_bis::text, j.uhrzeit_bis::text)::time
                         <= coalesce(t.uhrzeit_von::text, j.uhrzeit_von::text)::time
                then interval '1 day' else interval '0' end
      ) at time zone 'Europe/Vienna' as ende_at
    from public.bewerbungen b
    join public.jobs j on j.id = b.job_id
    left join public.job_termine t on t.id = b.termin_id
    where b.status in ('angenommen', 'abgeschlossen')
      and coalesce(b.nicht_gekommen, false) = false
      and b.storniert_am is null
      and to_jsonb(b)->>'einsatz_status' is null
  ), z as (
    select * from e
    where ende_at <= now()
      and ende_at < ((coalesce(p_ende, current_date) + 1)::timestamp at time zone 'Europe/Vienna')
  )
  select
    count(*)::integer,
    min(tag),
    case when auth.uid() is null then null
         else (count(*) filter (where jobber_id = auth.uid()))::integer end
  from z;
$$;

revoke all on function public.gewinnspiel_status(date) from public;
grant execute on function public.gewinnspiel_status(date) to anon, authenticated;
