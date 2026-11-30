-- ODOJ Änderungen 30.11.2026: Inserat löschen nur ohne offene/zugesagte
-- Bewerbungen, "Lebenslauf erforderlich", weitere Qualifikationen.
-- Fügt NUR NEUES hinzu (eine Spalte, eine Tabelle, Prüfregeln). Keine
-- bestehenden Daten werden verändert oder gelöscht.

-- ───────────────────────────────────────────────────────────────────────
-- 1) Inserat löschen nur ohne offene bzw. zugesagte Bewerbungen
--    (gilt auch beim direkten Löschen einzelner Bewerbungen; Admins und die
--    Plattform-Automatik sind ausgenommen)
-- ───────────────────────────────────────────────────────────────────────
create or replace function public.pruefe_loeschen_offene_bewerbungen()
returns trigger
language plpgsql
as $$
declare
  v_job uuid;
begin
  if public.odoj_darf_vergangenes_aendern() then
    return old;
  end if;
  if tg_table_name = 'jobs' then
    v_job := old.id;
  else
    if old.status not in ('ausstehend', 'angenommen') then
      return old;
    end if;
    v_job := old.job_id;
  end if;
  if exists (select 1 from public.bewerbungen where job_id = v_job and status = 'angenommen') then
    raise exception 'Es gibt bereits zugesagte Personen für dieses Inserat. Bitte melde dich bei Fragen bei uns.';
  end if;
  if exists (select 1 from public.bewerbungen where job_id = v_job and status = 'ausstehend') then
    raise exception 'Dieses Inserat kann noch nicht gelöscht werden. Bitte lehne zuerst alle offenen Bewerbungen ab.';
  end if;
  return old;
end;
$$;

drop trigger if exists trg_loeschen_offene_bewerbungen on public.jobs;
create trigger trg_loeschen_offene_bewerbungen
  before delete on public.jobs
  for each row execute function public.pruefe_loeschen_offene_bewerbungen();

drop trigger if exists trg_loeschen_offene_bewerbungen on public.bewerbungen;
create trigger trg_loeschen_offene_bewerbungen
  before delete on public.bewerbungen
  for each row execute function public.pruefe_loeschen_offene_bewerbungen();

-- ───────────────────────────────────────────────────────────────────────
-- 2) Schalter "Lebenslauf für die Bewerbung erforderlich" (Standard: Nein)
--    + Bewerbung ohne Lebenslauf wird von der Datenbank abgelehnt
-- ───────────────────────────────────────────────────────────────────────
alter table public.jobs add column if not exists lebenslauf_erforderlich boolean not null default false;

create or replace function public.pruefe_lebenslauf_erforderlich()
returns trigger
language plpgsql
as $$
begin
  if public.odoj_darf_vergangenes_aendern() then
    return new;
  end if;
  if exists (select 1 from public.jobs j where j.id = new.job_id and j.lebenslauf_erforderlich)
     and not exists (select 1 from public."Profile" p where p.user_id = new.jobber_id and p.lebenslauf_pfad is not null) then
    raise exception 'Noch kein Lebenslauf hinterlegt. Für diesen Job wird ein Lebenslauf benötigt.';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_pruefe_lebenslauf_erforderlich on public.bewerbungen;
create trigger trg_pruefe_lebenslauf_erforderlich
  before insert on public.bewerbungen
  for each row execute function public.pruefe_lebenslauf_erforderlich();

-- ───────────────────────────────────────────────────────────────────────
-- 3) Weitere Qualifikationen (mehrere Dateien pro Arbeitnehmer)
--    Dateien liegen im bestehenden PRIVATEN Speicher "lebenslaeufe" unter
--    <user_id>/qualifikationen/... - dort gelten bereits die Regeln:
--    nur Besitzer + Arbeitgeber, bei denen er sich beworben hat.
-- ───────────────────────────────────────────────────────────────────────
create table if not exists public.profil_dokumente (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references auth.users(id) on delete cascade,
  pfad        text not null unique,
  dateiname   text,
  groesse     integer,
  erstellt_am timestamptz not null default now()
);
alter table public.profil_dokumente enable row level security;

drop policy if exists profil_dokumente_lesen on public.profil_dokumente;
create policy profil_dokumente_lesen on public.profil_dokumente
  for select to authenticated
  using (
    user_id = (select auth.uid())
    or public.is_admin()
    or exists (select 1 from public.bewerbungen b
               where b.jobber_id = profil_dokumente.user_id and b.arbeitgeber_id = (select auth.uid()))
  );

drop policy if exists profil_dokumente_anlegen on public.profil_dokumente;
create policy profil_dokumente_anlegen on public.profil_dokumente
  for insert to authenticated
  with check (
    user_id = (select auth.uid())
    and pfad like ((select auth.uid())::text || '/qualifikationen/%')
    and lower(pfad) ~ '\.(pdf|jpg|jpeg|png)$'
  );

-- höchstens 10 Dateien pro Person
create or replace function public.pruefe_profil_dokumente_anzahl()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if (select count(*) from public.profil_dokumente where user_id = new.user_id) >= 10 then
    raise exception 'Es sind höchstens 10 Dateien unter "Weitere Qualifikationen" möglich.';
  end if;
  return new;
end;
$$;
drop trigger if exists trg_profil_dokumente_anzahl on public.profil_dokumente;
create trigger trg_profil_dokumente_anzahl
  before insert on public.profil_dokumente
  for each row execute function public.pruefe_profil_dokumente_anzahl();

drop policy if exists profil_dokumente_loeschen on public.profil_dokumente;
create policy profil_dokumente_loeschen on public.profil_dokumente
  for delete to authenticated
  using (user_id = (select auth.uid()) or public.is_admin());

revoke all on public.profil_dokumente from anon;

-- Speicher: höchstens 5 MB; PDF, JPG, PNG - und Word (.doc/.docx) für den
-- Lebenslauf. Weitere Qualifikationen nur PDF/JPG/PNG (Regel oben).
-- Gilt für neue Uploads; bereits hochgeladene Dateien bleiben erhalten.
update storage.buckets
  set file_size_limit = 5242880,
      allowed_mime_types = array['application/pdf', 'image/jpeg', 'image/png',
        'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document']
  where id = 'lebenslaeufe';
