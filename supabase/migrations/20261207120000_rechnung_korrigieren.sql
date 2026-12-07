-- ODOJ Änderung 07.12.2026: Bestehende Rechnung im Admin-Bereich korrigieren.
-- Auf STAGING und LIVE ausführen (mehrfach ausführbar).
-- ========================================================================
-- Beispiel: jemand ist spontan doch nicht gekommen -> Anzahl Personen
-- ändern. Die Rechnungsnummer bleibt gleich, der Betrag wird nach der
-- üblichen Regel neu berechnet (je 15 EUR, ab 4 Personen pauschal 50 EUR),
-- die Positionen werden angepasst, das PDF neu erstellt und auf Wunsch
-- erneut an den Arbeitgeber gesendet.
-- Nur Ergänzungen: neue Spalte invoices.korrigiert_am + neue Funktion.
-- Bestehende Daten werden nicht verändert.
-- ========================================================================
begin;

alter table public.invoices add column if not exists korrigiert_am timestamptz;

create or replace function public.rechnung_korrigieren(
  p_invoice_id uuid,
  p_datum      date,
  p_anzahl     integer,
  p_titel      text default null
)
returns public.invoices
language plpgsql
as $function$
declare
  v_inv        public.invoices;
  v_titel      text;
  v_summe      numeric(10,2);
  v_vorhanden  integer;
begin
  if auth.role() <> 'service_role' and not is_admin() then
    raise exception 'Nur Admins dürfen Rechnungen korrigieren.';
  end if;

  select * into v_inv from public.invoices where id = p_invoice_id for update;
  if not found then
    raise exception 'Rechnung nicht gefunden.';
  end if;
  if v_inv.payment_status = 'storniert' then
    raise exception 'Eine stornierte Rechnung kann nicht geändert werden.';
  end if;
  if p_datum is null then
    raise exception 'Datum fehlt.';
  end if;
  if p_anzahl is null or p_anzahl < 1 or p_anzahl > 500 then
    raise exception 'Anzahl Personen ungültig (mindestens 1 - sonst Rechnung stornieren).';
  end if;
  if exists (select 1 from public.invoice_items where invoice_id = p_invoice_id and beschreibung ilike '%Mehrtages-Pauschale%') then
    raise exception 'Diese alte Mehrtages-Rechnung kann nicht geändert werden.';
  end if;

  if v_inv.job_id is not null then
    select coalesce(titel, 'Tagesjob') into v_titel from public.jobs where id = v_inv.job_id;
  else
    v_titel := nullif(trim(coalesce(p_titel, v_inv.titel, '')), '');
    if v_titel is null then
      raise exception 'Bitte einen Text eintragen.';
    end if;
  end if;

  v_summe := case when p_anzahl >= 4 then 50.00 else p_anzahl * 15.00 end;

  -- überzählige Positionen entfernen (zuerst die ohne Bewerbung)
  delete from public.invoice_items
  where id in (
    select id from (
      select id, row_number() over (order by (bewerbung_id is null), id) as rn
      from public.invoice_items where invoice_id = p_invoice_id
    ) x where x.rn > p_anzahl
  );

  select count(*) into v_vorhanden from public.invoice_items where invoice_id = p_invoice_id;

  -- fehlende Positionen ergänzen
  insert into public.invoice_items (invoice_id, bewerbung_id, betrag, beschreibung, einsatzdatum)
  select p_invoice_id, null, 0, '', p_datum
  from generate_series(1, p_anzahl - v_vorhanden);

  -- alle Positionen neu beschriften und berechnen (Cent-Rest auf die erste)
  update public.invoice_items i
  set betrag = case when p_anzahl >= 4
                    then (5000 / p_anzahl)::numeric / 100
                         + case when r.rn = 1 then (5000 - (5000 / p_anzahl) * p_anzahl)::numeric / 100 else 0 end
                    else 15.00 end,
      beschreibung = 'Vermittlung - ' || v_titel ||
                     case when p_anzahl >= 4 then ' (Pauschale ab 4 Arbeitskräften)' else '' end,
      einsatzdatum = p_datum
  from (
    select id, row_number() over (order by (bewerbung_id is null), id) as rn
    from public.invoice_items where invoice_id = p_invoice_id
  ) r
  where i.id = r.id;

  update public.invoices
  set amount = v_summe,
      einsatzdatum = p_datum,
      titel = case when job_id is null then v_titel else titel end,
      korrigiert_am = now()
  where id = p_invoice_id
  returning * into v_inv;

  return v_inv;
end;
$function$;

revoke all on function public.rechnung_korrigieren(uuid, date, integer, text) from public, anon;
grant execute on function public.rechnung_korrigieren(uuid, date, integer, text) to authenticated, service_role;

commit;

notify pgrst, 'reload schema';
