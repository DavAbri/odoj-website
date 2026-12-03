-- ODOJ Änderung 03.12.2026: Rechnungen händisch im Admin-Bereich erstellen.
-- Erst auf STAGING (mdpyqmaqjmqhaqtmdsnh) ausführen, testen, dann auf LIVE.
-- ========================================================================
-- Eine händische Rechnung geht immer an einen registrierten Arbeitgeber,
-- bekommt die nächste fortlaufende Rechnungsnummer und wird genauso als
-- PDF abgelegt und per Mail verschickt wie eine automatische.
--
-- Nur Ergänzungen, keine Daten werden verändert oder gelöscht:
-- - invoices: neue Spalten manuell, titel, empfaenger_* (Angaben, so wie
--   sie auf der Rechnung stehen); job_id darf leer sein
-- - invoice_items: bewerbung_id darf leer sein (freie Zeilen)
-- - neue Funktion rechnung_manuell_erstellen (nur Admin/Plattform)
-- ========================================================================
begin;

alter table public.invoices
  add column if not exists manuell boolean not null default false,
  add column if not exists titel text,
  add column if not exists empfaenger_firmenname text,
  add column if not exists empfaenger_adresse text,
  add column if not exists empfaenger_plz text,
  add column if not exists empfaenger_ort text;

alter table public.invoices      alter column job_id drop not null;
alter table public.invoice_items alter column bewerbung_id drop not null;

-- p_positionen: [{"beschreibung": "...", "datum": "2026-12-03" | null, "betrag": 15.00}, ...]
create or replace function public.rechnung_manuell_erstellen(
  p_arbeitgeber_id uuid,
  p_titel          text,
  p_issued_at      date,
  p_due_at         date,
  p_firmenname     text,
  p_adresse        text,
  p_plz            text,
  p_ort            text,
  p_positionen     jsonb
)
returns public.invoices
language plpgsql
as $function$
declare
  v_neu   public.invoices;
  v_summe numeric(10,2);
  v_n     integer;
begin
  if auth.role() <> 'service_role' and not is_admin() then
    raise exception 'Nur Admins dürfen Rechnungen händisch erstellen.';
  end if;

  if not exists (select 1 from public."Profile" where user_id = p_arbeitgeber_id and rolle = 'arbeitgeber') then
    raise exception 'Empfänger ist kein registrierter Arbeitgeber.';
  end if;

  if coalesce(trim(p_titel), '') = '' then
    raise exception 'Tätigkeit fehlt.';
  end if;
  if coalesce(trim(p_firmenname), '') = '' then
    raise exception 'Firmenname fehlt.';
  end if;
  if p_issued_at is null or p_due_at is null or p_due_at < p_issued_at then
    raise exception 'Rechnungsdatum/Fälligkeitsdatum ungültig.';
  end if;

  if jsonb_typeof(p_positionen) <> 'array' or jsonb_array_length(p_positionen) = 0 then
    raise exception 'Mindestens eine Position nötig.';
  end if;

  select count(*), sum(round((p->>'betrag')::numeric, 2))
    into v_n, v_summe
  from jsonb_array_elements(p_positionen) p;

  if exists (
    select 1 from jsonb_array_elements(p_positionen) p
    where coalesce(trim(p->>'beschreibung'), '') = ''
       or (p->>'betrag') is null
       or (p->>'betrag')::numeric <= 0
  ) then
    raise exception 'Jede Position braucht eine Leistung und einen Betrag über 0.';
  end if;

  insert into public.invoices (
    invoice_number, job_id, arbeitgeber_id, amount, issued_at, due_at,
    manuell, titel, empfaenger_firmenname, empfaenger_adresse, empfaenger_plz, empfaenger_ort
  )
  values (
    public.naechste_rechnungsnummer(), null, p_arbeitgeber_id, v_summe, p_issued_at, p_due_at,
    true, trim(p_titel), trim(p_firmenname), nullif(trim(p_adresse), ''), nullif(trim(p_plz), ''), nullif(trim(p_ort), '')
  )
  returning * into v_neu;

  insert into public.invoice_items (invoice_id, bewerbung_id, betrag, beschreibung, einsatzdatum)
  select v_neu.id, null, round((p->>'betrag')::numeric, 2), trim(p->>'beschreibung'),
         nullif(p->>'datum', '')::date
  from jsonb_array_elements(p_positionen) with ordinality as x(p, nr)
  order by nr;

  return v_neu;
end;
$function$;

revoke all on function public.rechnung_manuell_erstellen(uuid, text, date, date, text, text, text, text, jsonb) from public, anon;
grant execute on function public.rechnung_manuell_erstellen(uuid, text, date, date, text, text, text, text, jsonb) to authenticated, service_role;

commit;

notify pgrst, 'reload schema';
