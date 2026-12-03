-- ODOJ Änderung 03.12.2026: Rechnung pro Einsatztag statt pro Inserat.
-- Erst auf STAGING (mdpyqmaqjmqhaqtmdsnh) ausführen, testen, dann auf LIVE.
-- ========================================================================
-- Bisher: EINE Sammelrechnung pro Inserat, erst nach dem LETZTEN Termin.
-- Neu:    EINE Rechnung pro Einsatztag (Termin), gleich nach dem Ende
--         dieses Termins.
--           1-3 Personen an diesem Tag: 15 € pro Person
--           ab 4 Personen:              pauschal 50 €
--         Die Mehrtages-Pauschale (Datei 34) fällt weg.
--
-- Bestehende Rechnungen bleiben unverändert (sie haben termin_id = NULL und
-- gelten weiterhin für ihr ganzes Inserat - für ein Inserat mit einer alten
-- Sammelrechnung entsteht keine neue Rechnung mehr).
-- Inserate mit rechnung_uebersprungen_am bekommen weiterhin keine Rechnung.
--
-- Nur Ergänzungen/Funktions-Neufassungen, keine Daten werden gelöscht:
-- - invoices: neue Spalten termin_id + einsatzdatum
-- - invoices: "eine Rechnung pro Inserat" wird zu "eine pro Inserat+Termin"
-- - neue Funktion rechnung_erstellen_fuer_termin
-- - rechnung_erstellen_fuer_job (manueller Weg) erstellt jetzt alle
--   fälligen Tages-Rechnungen eines Inserats
-- - faellige_rechnung_jobs liefert jetzt Inserat+Termin
-- ========================================================================
begin;

-- 1) Spalten ---------------------------------------------------------------
alter table public.invoices
  add column if not exists termin_id uuid references public.job_termine(id) on delete set null,
  add column if not exists einsatzdatum date;

-- 2) Eindeutigkeit: bisher job_id eindeutig, jetzt job_id + termin_id ------
do $$
declare r record;
begin
  for r in
    select con.conname
    from pg_constraint con
    join pg_attribute a on a.attrelid = con.conrelid and a.attnum = any(con.conkey)
    where con.conrelid = 'public.invoices'::regclass
      and con.contype = 'u'
      and a.attname = 'job_id'
      and array_length(con.conkey, 1) = 1
  loop
    execute format('alter table public.invoices drop constraint %I', r.conname);
  end loop;
end $$;

create unique index if not exists invoices_job_termin_eindeutig
  on public.invoices (job_id, coalesce(termin_id, '00000000-0000-0000-0000-000000000000'::uuid));
create index if not exists idx_invoices_job_id on public.invoices(job_id);

-- 3) Rechnung für EINEN Einsatztag ------------------------------------------
-- p_termin_id = NULL heißt: Einzeltag-Inserat (ohne job_termine).
create or replace function public.rechnung_erstellen_fuer_termin(p_job_id uuid, p_termin_id uuid)
returns public.invoices
language plpgsql
as $function$
declare
  v_arbeitgeber_id uuid;
  v_titel          text;
  v_datum          date;
  v_bestehend      public.invoices;
  v_neu            public.invoices;
  v_anzahl         integer;
  v_summe          numeric(10,2);
begin
  select arbeitgeber_id, coalesce(titel, 'Tagesjob'), datum
    into v_arbeitgeber_id, v_titel, v_datum
  from public.jobs where id = p_job_id;
  if v_arbeitgeber_id is null then
    raise exception 'Job % nicht gefunden.', p_job_id;
  end if;

  if auth.role() <> 'service_role' and v_arbeitgeber_id <> auth.uid() and not is_admin() then
    raise exception 'Nicht berechtigt, für diesen Job eine Rechnung anzulegen.';
  end if;

  if p_termin_id is not null then
    select datum into v_datum from public.job_termine where id = p_termin_id and job_id = p_job_id;
    if not found then
      raise exception 'Termin % gehört nicht zu Job %.', p_termin_id, p_job_id;
    end if;
  end if;

  -- Schon vorhanden: Rechnung genau für diesen Tag, oder eine alte
  -- Sammelrechnung (termin_id NULL) für das ganze Inserat.
  select * into v_bestehend from public.invoices i
  where i.job_id = p_job_id
    and (i.termin_id is not distinct from p_termin_id or i.termin_id is null)
  order by i.created_at
  limit 1;
  if found then
    return v_bestehend;
  end if;

  select count(*) into v_anzahl
  from public.bewerbungen b
  where b.job_id = p_job_id
    and b.termin_id is not distinct from p_termin_id
    and b.status in ('angenommen', 'abgeschlossen')
    and coalesce(b.nicht_gekommen, false) = false;

  if v_anzahl = 0 then
    raise exception 'Keine abrechenbare Bewerbung für Job % / Termin % gefunden - keine Rechnung erstellt.', p_job_id, p_termin_id;
  end if;

  v_summe := case when v_anzahl >= 4 then 50.00 else v_anzahl * 15.00 end;

  insert into public.invoices (invoice_number, job_id, termin_id, einsatzdatum, arbeitgeber_id, amount)
  values (public.naechste_rechnungsnummer(), p_job_id, p_termin_id, v_datum, v_arbeitgeber_id, v_summe)
  returning * into v_neu;

  -- Eine Position pro Person (feste Verknüpfung zur Bewerbung). Die
  -- 50-€-Pauschale wird auf die Personen aufgeteilt, Cent-Rest auf die
  -- erste Zeile; das PDF fasst die Zeilen wieder zusammen.
  insert into public.invoice_items (invoice_id, bewerbung_id, betrag, beschreibung, einsatzdatum)
  select v_neu.id, x.id,
         case when v_anzahl >= 4
              then (5000 / v_anzahl)::numeric / 100
                   + case when x.rn = 1 then (5000 - (5000 / v_anzahl) * v_anzahl)::numeric / 100 else 0 end
              else 15.00 end,
         'Vermittlung - ' || v_titel ||
           case when v_anzahl >= 4 then ' (Pauschale ab 4 Arbeitskräften)' else '' end,
         v_datum
  from (
    select b.id, row_number() over (order by b.id) as rn
    from public.bewerbungen b
    where b.job_id = p_job_id
      and b.termin_id is not distinct from p_termin_id
      and b.status in ('angenommen', 'abgeschlossen')
      and coalesce(b.nicht_gekommen, false) = false
  ) x;

  return v_neu;
end;
$function$;

revoke all on function public.rechnung_erstellen_fuer_termin(uuid, uuid) from public, anon;
grant execute on function public.rechnung_erstellen_fuer_termin(uuid, uuid) to authenticated, service_role;

-- 4) Fällige Einsatztage (Ende erreicht, noch keine Rechnung) --------------
drop function if exists public.faellige_rechnung_jobs();
create function public.faellige_rechnung_jobs()
returns table (job_id uuid, termin_id uuid, arbeitgeber_id uuid)
language sql
stable
as $function$
  with einsaetze as (
    select distinct b.job_id, b.termin_id
    from public.bewerbungen b
    where b.status in ('angenommen', 'abgeschlossen')
      and coalesce(b.nicht_gekommen, false) = false
  )
  select e.job_id, e.termin_id, j.arbeitgeber_id
  from einsaetze e
  join public.jobs j on j.id = e.job_id
  left join public.job_termine t on t.id = e.termin_id
  where j.rechnung_uebersprungen_am is null
    and (e.termin_id is null or t.id is not null)
    and (
      coalesce(t.datum, j.datum)
      + coalesce(t.uhrzeit_bis::text, t.uhrzeit_von::text, j.uhrzeit_bis::text, j.uhrzeit_von::text, '00:00')::time
      + case when coalesce(t.uhrzeit_von::text, j.uhrzeit_von::text) is not null
                  and coalesce(t.uhrzeit_bis::text, j.uhrzeit_bis::text) is not null
                  and coalesce(t.uhrzeit_bis::text, j.uhrzeit_bis::text)::time
                      <= coalesce(t.uhrzeit_von::text, j.uhrzeit_von::text)::time
             then interval '1 day' else interval '0' end
    ) at time zone 'Europe/Vienna' <= now()
    and not exists (
      select 1 from public.invoices i
      where i.job_id = e.job_id
        and (i.termin_id is not distinct from e.termin_id or i.termin_id is null)
    );
$function$;

revoke all on function public.faellige_rechnung_jobs() from public, anon, authenticated;
grant execute on function public.faellige_rechnung_jobs() to service_role;

-- 5) Manueller Weg (Edge Function rechnung-erstellen): alle schon
--    beendeten, noch nicht abgerechneten Einsatztage eines Inserats.
drop function if exists public.rechnung_erstellen_fuer_job(uuid);
create function public.rechnung_erstellen_fuer_job(p_job_id uuid)
returns setof public.invoices
language plpgsql
as $function$
declare
  r record;
begin
  for r in
    select distinct b.termin_id, coalesce(t.datum, j.datum) as datum
    from public.bewerbungen b
    join public.jobs j on j.id = b.job_id
    left join public.job_termine t on t.id = b.termin_id
    where b.job_id = p_job_id
      and b.status in ('angenommen', 'abgeschlossen')
      and coalesce(b.nicht_gekommen, false) = false
      and coalesce(t.datum, j.datum) <= (now() at time zone 'Europe/Vienna')::date
    order by 2
  loop
    return next public.rechnung_erstellen_fuer_termin(p_job_id, r.termin_id);
  end loop;
end;
$function$;

revoke all on function public.rechnung_erstellen_fuer_job(uuid) from public, anon;
grant execute on function public.rechnung_erstellen_fuer_job(uuid) to authenticated, service_role;

commit;

notify pgrst, 'reload schema';
