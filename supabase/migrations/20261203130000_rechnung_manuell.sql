-- ODOJ Änderung 03.12.2026 (2. Fassung): Rechnung händisch im Admin-Bereich.
-- Auf STAGING und LIVE ausführen (mehrfach ausführbar, ersetzt die erste
-- Fassung dieser Datei).
-- ========================================================================
-- Im Admin-Bereich: Arbeitgeber + Inserat + Datum + Anzahl Personen wählen.
-- Betrag wie bei der automatischen Rechnung: 1-3 Personen je 15 €, ab 4
-- Personen pauschal 50 €. Nächste fortlaufende Rechnungsnummer, gleiches
-- PDF, gleiche Mail wie eine automatische Rechnung.
--
-- Die automatischen Rechnungen bleiben unverändert. Eine händische Rechnung
-- (manuell = true) blockiert NIE eine automatische Rechnung für dasselbe
-- Inserat und zählt nicht als alte Sammelrechnung.
--
-- Nur Ergänzungen, keine Daten werden verändert oder gelöscht.
-- ========================================================================
begin;

alter table public.invoices add column if not exists manuell boolean not null default false;
alter table public.invoice_items alter column bewerbung_id drop not null;

-- Erste Fassung dieser Datei (nur auf Staging gelaufen) aufräumen
drop function if exists public.rechnung_manuell_erstellen(uuid, text, date, date, text, text, text, text, jsonb);

-- Eindeutigkeit "eine Rechnung pro Inserat+Termin" gilt nur für automatische
drop index if exists public.invoices_job_termin_eindeutig;
create unique index invoices_job_termin_eindeutig
  on public.invoices (job_id, coalesce(termin_id, '00000000-0000-0000-0000-000000000000'::uuid))
  where not manuell;

-- Automatische Rechnung: händische Rechnungen nicht mitzählen ---------------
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

  select * into v_bestehend from public.invoices i
  where i.job_id = p_job_id
    and not i.manuell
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

create or replace function public.faellige_rechnung_jobs()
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
        and not i.manuell
        and (i.termin_id is not distinct from e.termin_id or i.termin_id is null)
    );
$function$;

-- Händische Rechnung ------------------------------------------------------
create or replace function public.rechnung_manuell_erstellen(
  p_arbeitgeber_id uuid,
  p_job_id         uuid,
  p_datum          date,
  p_anzahl         integer
)
returns public.invoices
language plpgsql
as $function$
declare
  v_titel text;
  v_neu   public.invoices;
  v_summe numeric(10,2);
begin
  if auth.role() <> 'service_role' and not is_admin() then
    raise exception 'Nur Admins dürfen Rechnungen händisch erstellen.';
  end if;

  if not exists (select 1 from public."Profile" where user_id = p_arbeitgeber_id and rolle = 'arbeitgeber') then
    raise exception 'Empfänger ist kein registrierter Arbeitgeber.';
  end if;

  select coalesce(titel, 'Tagesjob') into v_titel
  from public.jobs where id = p_job_id and arbeitgeber_id = p_arbeitgeber_id;
  if not found then
    raise exception 'Das Inserat gehört nicht zu diesem Arbeitgeber.';
  end if;

  if p_datum is null then
    raise exception 'Datum fehlt.';
  end if;
  if p_anzahl is null or p_anzahl < 1 or p_anzahl > 500 then
    raise exception 'Anzahl Personen ungültig.';
  end if;

  v_summe := case when p_anzahl >= 4 then 50.00 else p_anzahl * 15.00 end;

  insert into public.invoices (invoice_number, job_id, termin_id, einsatzdatum, arbeitgeber_id, amount, manuell)
  values (public.naechste_rechnungsnummer(), p_job_id, null, p_datum, p_arbeitgeber_id, v_summe, true)
  returning * into v_neu;

  -- Eine Position pro Person, genau wie bei der automatischen Rechnung
  -- (50-€-Pauschale aufgeteilt, Cent-Rest auf die erste Zeile).
  insert into public.invoice_items (invoice_id, bewerbung_id, betrag, beschreibung, einsatzdatum)
  select v_neu.id, null,
         case when p_anzahl >= 4
              then (5000 / p_anzahl)::numeric / 100
                   + case when g = 1 then (5000 - (5000 / p_anzahl) * p_anzahl)::numeric / 100 else 0 end
              else 15.00 end,
         'Vermittlung - ' || v_titel ||
           case when p_anzahl >= 4 then ' (Pauschale ab 4 Arbeitskräften)' else '' end,
         p_datum
  from generate_series(1, p_anzahl) g;

  return v_neu;
end;
$function$;

revoke all on function public.rechnung_manuell_erstellen(uuid, uuid, date, integer) from public, anon;
grant execute on function public.rechnung_manuell_erstellen(uuid, uuid, date, integer) to authenticated, service_role;

commit;

notify pgrst, 'reload schema';
