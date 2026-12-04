-- ODOJ Änderung 04.12.2026: Einzelne Termine eines Inserats löschen.
-- Erst auf STAGING (mdpyqmaqjmqhaqtmdsnh), dann auf LIVE ausführen.
-- ========================================================================
-- Bei Inseraten mit mehreren Terminen löscht "Löschen" auf einer Termin-Karte
-- nur noch DIESEN Termin. Soll das ganze Inserat weg, löscht der Arbeitgeber
-- alle Termine einzeln (der letzte Termin löscht wie bisher das Inserat -
-- das macht die Seite selbst, nicht diese Funktion).
--
-- Regeln (wie beim Löschen eines ganzen Inserats):
--   - nur der Arbeitgeber selbst (oder Admin)
--   - Grund ist Pflicht (wird in job_loeschungen protokolliert)
--   - Termin hat noch nicht begonnen
--   - keine offenen und keine zugesagten Bewerbungen für diesen Termin
--   - nicht der letzte Termin des Inserats
-- Übrige (abgelehnte/zurückgezogene) Bewerbungen dieses Termins werden samt
-- Nachrichten/Verträgen entfernt - wie beim Löschen eines ganzen Inserats.
-- Startdatum und Mindestanzahl Termine des Inserats werden angepasst.
--
-- Nur eine neue Funktion, keine bestehenden Daten werden verändert.
-- ========================================================================
begin;

create or replace function public.termin_loeschen(p_termin_id uuid, p_grund text)
returns void
language plpgsql
security definer
set search_path = public
as $function$
declare
  v_job     public.jobs;
  v_termin  public.job_termine;
  v_start   timestamptz;
  v_anzahl  integer;
  v_bew_ids uuid[];
begin
  select * into v_termin from public.job_termine where id = p_termin_id;
  if not found then
    raise exception 'Termin nicht gefunden.';
  end if;
  select * into v_job from public.jobs where id = v_termin.job_id;

  if v_job.arbeitgeber_id is distinct from auth.uid() and not is_admin() then
    raise exception 'Nicht berechtigt, diesen Termin zu löschen.';
  end if;

  if coalesce(trim(p_grund), '') = '' then
    raise exception 'Bitte einen Grund angeben.';
  end if;

  v_start := (v_termin.datum + coalesce(v_termin.uhrzeit_von::text, v_job.uhrzeit_von::text, '00:00')::time)
             at time zone 'Europe/Vienna';
  if v_start <= now() then
    raise exception 'Dieser Termin hat schon begonnen und kann nicht mehr gelöscht werden.';
  end if;

  if exists (select 1 from public.bewerbungen where termin_id = p_termin_id and status = 'angenommen') then
    raise exception 'Für diesen Termin gibt es bereits zugesagte Personen. Bitte melde dich bei Fragen bei uns.';
  end if;
  if exists (select 1 from public.bewerbungen where termin_id = p_termin_id and status = 'ausstehend') then
    raise exception 'Dieser Termin kann noch nicht gelöscht werden. Bitte lehne zuerst alle offenen Bewerbungen für diesen Termin ab.';
  end if;

  select count(*) into v_anzahl from public.job_termine where job_id = v_job.id;
  if v_anzahl <= 1 then
    raise exception 'Das ist der letzte Termin - bitte das ganze Inserat löschen.';
  end if;

  insert into public.job_loeschungen (job_id, arbeitgeber_id, titel, grund)
  values (v_job.id, v_job.arbeitgeber_id,
          coalesce(v_job.titel, '') || ' – nur Termin am ' || to_char(v_termin.datum, 'DD.MM.YYYY'),
          trim(p_grund));

  -- Übrige Bewerbungen dieses Termins (abgelehnt/zurückgezogen) entfernen
  select array_agg(id) into v_bew_ids from public.bewerbungen where termin_id = p_termin_id;
  if v_bew_ids is not null then
    delete from public.nachrichten        where bewerbung_id = any(v_bew_ids);
    delete from public.nachrichten_raeume where bewerbung_id = any(v_bew_ids);
    delete from public.vertraege          where bewerbung_id = any(v_bew_ids);
    delete from public.bewerbungen        where id = any(v_bew_ids);
  end if;

  delete from public.job_termine where id = p_termin_id;

  -- Startdatum = frühester verbleibender Termin; Mindestanzahl nie größer
  -- als die verbleibenden Termine
  update public.jobs j
  set datum = (select min(t.datum) from public.job_termine t where t.job_id = j.id),
      mindest_termine = case when j.mindest_termine is null then null
                             else least(j.mindest_termine, v_anzahl - 1) end
  where j.id = v_job.id;
end;
$function$;

revoke all on function public.termin_loeschen(uuid, text) from public, anon;
grant execute on function public.termin_loeschen(uuid, text) to authenticated;

commit;

notify pgrst, 'reload schema';
