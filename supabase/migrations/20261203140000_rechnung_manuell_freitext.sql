-- ODOJ Änderung 03.12.2026: Händische Rechnung auch mit eigenem Text statt Inserat.
-- Auf STAGING und LIVE ausführen. Vorher muss Datei 53 (2. Fassung) gelaufen sein.
-- ========================================================================
-- Statt ein Inserat zu wählen, kann im Admin-Bereich auch ein eigener Text
-- eingetragen werden (steht dann als Tätigkeit auf der Rechnung).
-- Nur Ergänzungen: Spalte invoices.titel, invoices.job_id darf leer sein,
-- neue Fassung von rechnung_manuell_erstellen. Keine Daten werden geändert.
-- Automatische Rechnungen: unverändert.
-- ========================================================================
begin;

alter table public.invoices add column if not exists titel text;
alter table public.invoices alter column job_id drop not null;

drop function if exists public.rechnung_manuell_erstellen(uuid, uuid, date, integer);

-- Entweder p_job_id (Inserat) ODER p_titel (eigener Text).
create or replace function public.rechnung_manuell_erstellen(
  p_arbeitgeber_id uuid,
  p_job_id         uuid,
  p_titel          text,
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

  if p_job_id is not null then
    select coalesce(titel, 'Tagesjob') into v_titel
    from public.jobs where id = p_job_id and arbeitgeber_id = p_arbeitgeber_id;
    if not found then
      raise exception 'Das Inserat gehört nicht zu diesem Arbeitgeber.';
    end if;
  else
    v_titel := nullif(trim(coalesce(p_titel, '')), '');
    if v_titel is null then
      raise exception 'Bitte ein Inserat wählen oder einen eigenen Text eintragen.';
    end if;
  end if;

  if p_datum is null then
    raise exception 'Datum fehlt.';
  end if;
  if p_anzahl is null or p_anzahl < 1 or p_anzahl > 500 then
    raise exception 'Anzahl Personen ungültig.';
  end if;

  v_summe := case when p_anzahl >= 4 then 50.00 else p_anzahl * 15.00 end;

  insert into public.invoices (invoice_number, job_id, termin_id, einsatzdatum, arbeitgeber_id, amount, manuell, titel)
  values (public.naechste_rechnungsnummer(), p_job_id, null, p_datum, p_arbeitgeber_id, v_summe, true,
          case when p_job_id is null then v_titel end)
  returning * into v_neu;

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

revoke all on function public.rechnung_manuell_erstellen(uuid, uuid, text, date, integer) from public, anon;
grant execute on function public.rechnung_manuell_erstellen(uuid, uuid, text, date, integer) to authenticated, service_role;

commit;

notify pgrst, 'reload schema';
