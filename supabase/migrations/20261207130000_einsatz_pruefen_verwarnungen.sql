-- ODOJ Änderung 07.12.2026: "Einsatz prüfen" (Absolviert / Abgesagt / Nicht erschienen),
-- Rechnungs-Korrektur per Storno + neue Rechnung, Verwarnungen, Sperrliste.
-- Auf STAGING und LIVE ausführen (mehrfach ausführbar).
-- ========================================================================
-- Nur Ergänzungen: neue Spalten, neue Tabellen, neue Funktionen/Regeln.
-- Bestehende Daten werden nicht verändert.
--
-- Inhalt:
--  1) Einstellungen: Korrektur-Frist (14 Tage), Verwarnung gilt (12 Monate)
--  2) bewerbungen.einsatz_status ('abgesagt' / 'nicht_erschienen' / leer = absolviert)
--  3) Tabellen: einsatz_aenderungen (Protokoll), verwarnungen, sperrliste (nur Hash!),
--     app_geheimnisse (Schlüssel für die Hashes, nie lesbar)
--  4) einsatz_korrigieren(): speichert die Auswahl des Arbeitgebers, storniert die
--     alte Rechnung und legt (falls noch Personen übrig sind) eine neue an,
--     legt Verwarnungen an bzw. nimmt sie zurück
--  5) Admin: konto_sperren(), verwarnung_zuruecknehmen()
--  6) Gesperrte Nutzer können sich nicht bewerben (Datenbank-Regel)
--  7) Sperrliste + "eine SV-Nummer = ein Konto" bei Registrierung/Profil
-- ========================================================================
begin;

create extension if not exists pgcrypto with schema extensions;

-- 1) Einstellungen ---------------------------------------------------------
insert into public.einstellungen (schluessel, wert_text, beschreibung) values
  ('einsatz_korrektur_tage', '14', 'Bis zu wie vielen Tagen nach dem Einsatz der Arbeitgeber "Einsatz prüfen" noch ändern darf'),
  ('verwarnung_gueltig_monate', '12', 'Nach wie vielen Monaten eine Verwarnung nicht mehr für die Sperr-Empfehlung zählt')
on conflict (schluessel) do nothing;

create or replace function public.einstellung_zahl(p_schluessel text, p_standard numeric)
returns numeric
language sql stable security definer set search_path = public
as $$
  select coalesce((select nullif(trim(wert_text), '')::numeric from public.einstellungen where schluessel = p_schluessel), p_standard);
$$;
revoke all on function public.einstellung_zahl(text, numeric) from public, anon;
grant execute on function public.einstellung_zahl(text, numeric) to authenticated, service_role;

-- 2) Spalten ---------------------------------------------------------------
alter table public.bewerbungen add column if not exists einsatz_status text;
alter table public.bewerbungen add column if not exists einsatz_status_am timestamptz;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'bewerbungen_einsatz_status_check') then
    alter table public.bewerbungen add constraint bewerbungen_einsatz_status_check
      check (einsatz_status is null or einsatz_status in ('abgesagt', 'nicht_erschienen'));
  end if;
end $$;

alter table public.invoices add column if not exists ersetzt_invoice_id uuid references public.invoices(id);

-- Eindeutigkeit "eine Rechnung pro Inserat+Termin" gilt nur für nicht stornierte
drop index if exists public.invoices_job_termin_eindeutig;
create unique index invoices_job_termin_eindeutig
  on public.invoices (job_id, coalesce(termin_id, '00000000-0000-0000-0000-000000000000'::uuid))
  where not manuell and payment_status <> 'storniert';

-- 3) Tabellen --------------------------------------------------------------
create table if not exists public.einsatz_aenderungen (
  id              uuid primary key default gen_random_uuid(),
  bewerbung_id    uuid references public.bewerbungen(id) on delete set null,
  job_id          uuid,
  termin_id       uuid,
  arbeitgeber_id  uuid,
  jobber_id       uuid,
  alter_status    text not null,
  neuer_status    text not null,
  geaendert_von   uuid,
  geaendert_am    timestamptz not null default now()
);
alter table public.einsatz_aenderungen enable row level security;
drop policy if exists "einsatz_aenderungen lesen" on public.einsatz_aenderungen;
create policy "einsatz_aenderungen lesen" on public.einsatz_aenderungen
  for select to authenticated using (arbeitgeber_id = auth.uid() or public.is_admin());

create table if not exists public.verwarnungen (
  id                    uuid primary key default gen_random_uuid(),
  jobber_id             uuid not null references auth.users(id) on delete cascade,
  bewerbung_id          uuid unique references public.bewerbungen(id) on delete set null,
  job_id                uuid,
  termin_id             uuid,
  arbeitgeber_id        uuid,
  einsatz_datum         date,
  status                text not null default 'aktiv' check (status in ('aktiv', 'zurueckgenommen')),
  erstellt_am           timestamptz not null default now(),
  zurueckgenommen_am    timestamptz,
  zurueckgenommen_von   uuid,
  notiz                 text
);
create index if not exists idx_verwarnungen_jobber on public.verwarnungen(jobber_id);
alter table public.verwarnungen enable row level security;
drop policy if exists "verwarnungen lesen" on public.verwarnungen;
create policy "verwarnungen lesen" on public.verwarnungen
  for select to authenticated using (jobber_id = auth.uid() or public.is_admin());

-- Schlüssel für die Hashes: niemals über die API lesbar (keine Policy, keine Rechte)
create table if not exists public.app_geheimnisse (
  schluessel text primary key,
  wert       text not null
);
alter table public.app_geheimnisse enable row level security;
revoke all on public.app_geheimnisse from anon, authenticated;
insert into public.app_geheimnisse (schluessel, wert)
values ('sperrliste_schluessel', encode(extensions.gen_random_bytes(32), 'hex'))
on conflict (schluessel) do nothing;

-- Sperrliste: SV-Nummer und E-Mail nur als HMAC-SHA256-Hash, nie im Klartext
create table if not exists public.sperrliste (
  id          uuid primary key default gen_random_uuid(),
  sv_hash     text,
  email_hash  text,
  jobber_id   uuid,
  grund       text,
  erstellt_am timestamptz not null default now()
);
create index if not exists idx_sperrliste_sv on public.sperrliste(sv_hash);
create index if not exists idx_sperrliste_email on public.sperrliste(email_hash);
alter table public.sperrliste enable row level security;
revoke all on public.sperrliste from anon, authenticated;

create or replace function public.odoj_hash(p_text text)
returns text
language plpgsql stable security definer set search_path = public, extensions
as $$
declare v_key text;
begin
  select wert into v_key from public.app_geheimnisse where schluessel = 'sperrliste_schluessel';
  return encode(hmac(convert_to(p_text, 'UTF8'), convert_to(v_key, 'UTF8'), 'sha256'), 'hex');
end;
$$;
revoke all on function public.odoj_hash(text) from public, anon, authenticated;

create or replace function public.odoj_sv_norm(p text) returns text language sql immutable as $$
  select regexp_replace(coalesce(p, ''), '\D', '', 'g');
$$;
create or replace function public.odoj_email_norm(p text) returns text language sql immutable as $$
  select lower(trim(coalesce(p, '')));
$$;
create index if not exists idx_profile_svnummer_norm on public."Profile" ((regexp_replace(coalesce(svnummer, ''), '\D', '', 'g')));

-- Prüft nur gegen die Sperrliste (für die Registrierungs-Seite, auch ohne Login)
create or replace function public.registrierung_gesperrt(p_sv text, p_email text)
returns boolean
language plpgsql stable security definer set search_path = public
as $$
declare v_sv text := public.odoj_sv_norm(p_sv); v_mail text := public.odoj_email_norm(p_email);
begin
  if v_sv <> '' and exists (select 1 from public.sperrliste where sv_hash = public.odoj_hash(v_sv)) then
    return true;
  end if;
  if v_mail <> '' and exists (select 1 from public.sperrliste where email_hash = public.odoj_hash(v_mail)) then
    return true;
  end if;
  return false;
end;
$$;
revoke all on function public.registrierung_gesperrt(text, text) from public;
grant execute on function public.registrierung_gesperrt(text, text) to anon, authenticated, service_role;

-- 7) Profil: Sperrliste + eine SV-Nummer nur bei einem Konto ---------------
create or replace function public.pruefe_profil_sperrliste()
returns trigger
language plpgsql security definer set search_path = public
as $$
declare
  v_sv   text;
  v_mail text;
begin
  -- bewusst am Login (JWT) festgemacht, nicht an current_user: die Registrierungs-
  -- Funktion läuft als Datenbank-Besitzer und darf die Prüfung nicht umgehen
  if auth.role() = 'service_role' or public.is_admin() then
    return new;
  end if;

  v_sv := public.odoj_sv_norm(new.svnummer);
  if v_sv <> '' and (tg_op = 'INSERT' or new.svnummer is distinct from old.svnummer) then
    if exists (select 1 from public.sperrliste s
               where s.sv_hash = public.odoj_hash(v_sv) and s.jobber_id is distinct from new.user_id) then
      raise exception 'Mit diesen Daten ist eine Registrierung bei ODOJ leider nicht möglich. Bei Fragen melde dich bitte unter info@odoj.at.';
    end if;
    if exists (select 1 from public."Profile" p
               where p.user_id <> new.user_id and public.odoj_sv_norm(p.svnummer) = v_sv) then
      raise exception 'Diese Sozialversicherungsnummer ist bereits bei einem anderen Konto hinterlegt. Bei Fragen melde dich bitte unter info@odoj.at.';
    end if;
  end if;

  if tg_op = 'INSERT' then
    v_mail := public.odoj_email_norm(coalesce(to_jsonb(new)->>'email', (select u.email from auth.users u where u.id = new.user_id)));
    if v_mail <> '' and exists (select 1 from public.sperrliste s
                                where s.email_hash = public.odoj_hash(v_mail) and s.jobber_id is distinct from new.user_id) then
      raise exception 'Mit diesen Daten ist eine Registrierung bei ODOJ leider nicht möglich. Bei Fragen melde dich bitte unter info@odoj.at.';
    end if;
  end if;
  return new;
end;
$$;
drop trigger if exists trg_pruefe_profil_sperrliste on public."Profile";
create trigger trg_pruefe_profil_sperrliste
  before insert or update of svnummer on public."Profile"
  for each row execute function public.pruefe_profil_sperrliste();

-- 6) Gesperrte Nutzer können sich nicht bewerben ---------------------------
create or replace function public.pruefe_bewerbung_gesperrt()
returns trigger
language plpgsql security definer set search_path = public
as $$
begin
  if auth.role() = 'service_role' or public.is_admin() then
    return new;
  end if;
  if exists (select 1 from public."Profile" p where p.user_id = new.jobber_id and coalesce(p.gesperrt, false)) then
    raise exception 'Dein Konto ist gesperrt. Bei Fragen melde dich bei info@odoj.at.';
  end if;
  return new;
end;
$$;
drop trigger if exists trg_pruefe_bewerbung_gesperrt on public.bewerbungen;
create trigger trg_pruefe_bewerbung_gesperrt
  before insert on public.bewerbungen
  for each row execute function public.pruefe_bewerbung_gesperrt();

-- 4) Einsatz prüfen --------------------------------------------------------
-- Beginn/Ende eines Einsatztags (wie bei der automatischen Rechnung)
create or replace function public.einsatz_zeiten(p_job_id uuid, p_termin_id uuid)
returns table (beginn timestamptz, ende timestamptz)
language sql stable security definer set search_path = public
as $$
  select
    (coalesce(t.datum, j.datum)
       + coalesce(t.uhrzeit_von::text, j.uhrzeit_von::text, '00:00')::time) at time zone 'Europe/Vienna',
    (coalesce(t.datum, j.datum)
       + coalesce(t.uhrzeit_bis::text, t.uhrzeit_von::text, j.uhrzeit_bis::text, j.uhrzeit_von::text, '00:00')::time
       + case when coalesce(t.uhrzeit_von::text, j.uhrzeit_von::text) is not null
                   and coalesce(t.uhrzeit_bis::text, j.uhrzeit_bis::text) is not null
                   and coalesce(t.uhrzeit_bis::text, j.uhrzeit_bis::text)::time
                       <= coalesce(t.uhrzeit_von::text, j.uhrzeit_von::text)::time
              then interval '1 day' else interval '0' end
    ) at time zone 'Europe/Vienna'
  from public.jobs j
  left join public.job_termine t on t.id = p_termin_id and t.job_id = j.id
  where j.id = p_job_id;
$$;
revoke all on function public.einsatz_zeiten(uuid, uuid) from public, anon;
grant execute on function public.einsatz_zeiten(uuid, uuid) to authenticated, service_role;

create or replace function public.einsatz_korrigieren(p_job_id uuid, p_termin_id uuid, p_aenderungen jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $function$
declare
  v_job        public.jobs;
  v_beginn     timestamptz;
  v_ende       timestamptz;
  v_tage       numeric := public.einstellung_zahl('einsatz_korrektur_tage', 14);
  v_monate     numeric := public.einstellung_zahl('verwarnung_gueltig_monate', 12);
  v_darf_alles boolean := (auth.role() = 'service_role' or public.is_admin());
  v_datum      date;
  a            jsonb;
  b            public.bewerbungen;
  v_alt        text;
  v_neu        text;
  v_aenderungen jsonb := '[]'::jsonb;
  v_anzahl_akt integer;
  v_inv        public.invoices;
  v_inv_neu    public.invoices;
  v_n_alt      integer;
  v_n_neu      integer;
  v_summe      numeric(10,2);
  v_titel      text;
  v_rechnung   jsonb := jsonb_build_object('art', 'keine');
  v_v_id       uuid;
begin
  select * into v_job from public.jobs where id = p_job_id;
  if not found then
    raise exception 'Inserat nicht gefunden.';
  end if;
  if v_job.arbeitgeber_id is distinct from auth.uid() and not v_darf_alles then
    raise exception 'Nicht berechtigt.';
  end if;
  if p_termin_id is not null and not exists (select 1 from public.job_termine where id = p_termin_id and job_id = p_job_id) then
    raise exception 'Termin gehört nicht zu diesem Inserat.';
  end if;
  if jsonb_typeof(p_aenderungen) is distinct from 'array' then
    raise exception 'Ungültige Eingabe.';
  end if;

  select z.beginn, z.ende into v_beginn, v_ende from public.einsatz_zeiten(p_job_id, p_termin_id) z;
  if v_beginn is null then
    raise exception 'Einsatzzeit nicht gefunden.';
  end if;
  if now() < v_beginn then
    raise exception 'Der Einsatz hat noch nicht begonnen.';
  end if;
  if not v_darf_alles and now() > v_ende + (v_tage || ' days')::interval then
    raise exception 'Die Frist zum Ändern ist abgelaufen. Bitte melde dich bei uns: info@odoj.at';
  end if;

  select coalesce(t.datum, v_job.datum) into v_datum
  from (select 1) x left join public.job_termine t on t.id = p_termin_id;
  v_titel := coalesce(v_job.titel, 'Tagesjob');

  for a in select * from jsonb_array_elements(p_aenderungen) loop
    v_neu := a->>'status';
    if v_neu not in ('absolviert', 'abgesagt', 'nicht_erschienen') then
      raise exception 'Ungültiger Status.';
    end if;

    select * into b from public.bewerbungen
    where id = (a->>'bewerbung_id')::uuid
      and job_id = p_job_id
      and termin_id is not distinct from p_termin_id
      and (status in ('angenommen', 'abgeschlossen') or einsatz_status is not null)
    for update;
    if not found then
      raise exception 'Person gehört nicht zu diesem Einsatz.';
    end if;

    v_alt := coalesce(b.einsatz_status, case when coalesce(b.nicht_gekommen, false) then 'nicht_erschienen' else 'absolviert' end);
    if v_alt = v_neu then
      continue;
    end if;

    if v_neu = 'absolviert' then
      update public.bewerbungen set
        einsatz_status = null, einsatz_status_am = now(),
        nicht_gekommen = false, nicht_gekommen_am = null, nicht_gekommen_grund = null,
        status = case when now() >= v_ende then 'abgeschlossen' else 'angenommen' end,
        anwesenheit_bestaetigt = (now() >= v_ende),
        bestaetigt_am = case when now() >= v_ende then coalesce(bestaetigt_am, now()) else null end
      where id = b.id;
    else
      update public.bewerbungen set
        einsatz_status = v_neu, einsatz_status_am = now(),
        nicht_gekommen = true, nicht_gekommen_am = now(), nicht_gekommen_grund = v_neu,
        anwesenheit_bestaetigt = false,
        status = 'abgelehnt'
      where id = b.id;
    end if;

    insert into public.einsatz_aenderungen (bewerbung_id, job_id, termin_id, arbeitgeber_id, jobber_id, alter_status, neuer_status, geaendert_von)
    values (b.id, p_job_id, p_termin_id, v_job.arbeitgeber_id, b.jobber_id, v_alt, v_neu, auth.uid());

    v_anzahl_akt := null;
    -- Verwarnung: nur bei "nicht erschienen"
    if v_neu = 'nicht_erschienen' then
      insert into public.verwarnungen (jobber_id, bewerbung_id, job_id, termin_id, arbeitgeber_id, einsatz_datum, status)
      values (b.jobber_id, b.id, p_job_id, p_termin_id, v_job.arbeitgeber_id, v_datum, 'aktiv')
      on conflict (bewerbung_id) do update
        set status = 'aktiv', erstellt_am = now(), zurueckgenommen_am = null, zurueckgenommen_von = null
      returning id into v_v_id;
      select count(*) into v_anzahl_akt from public.verwarnungen
      where jobber_id = b.jobber_id and status = 'aktiv'
        and erstellt_am > now() - (v_monate || ' months')::interval;
    elsif v_alt = 'nicht_erschienen' then
      update public.verwarnungen
      set status = 'zurueckgenommen', zurueckgenommen_am = now(), zurueckgenommen_von = auth.uid(),
          notiz = coalesce(notiz || E'\n', '') || 'Automatisch zurückgenommen: Status wurde auf "' || v_neu || '" geändert.'
      where bewerbung_id = b.id and status = 'aktiv';
    end if;

    v_aenderungen := v_aenderungen || jsonb_build_array(jsonb_build_object(
      'bewerbung_id', b.id, 'jobber_id', b.jobber_id, 'alt', v_alt, 'neu', v_neu,
      'verwarnung_nr', v_anzahl_akt));
  end loop;

  -- Rechnung anpassen ----------------------------------------------------
  if jsonb_array_length(v_aenderungen) > 0 then
    select * into v_inv from public.invoices i
    where i.job_id = p_job_id and not i.manuell and i.payment_status <> 'storniert'
      and (i.termin_id is not distinct from p_termin_id or i.termin_id is null)
    order by i.created_at limit 1;

    if found then
      if (v_inv.termin_id is null and p_termin_id is not null)
         or exists (select 1 from public.invoice_items where invoice_id = v_inv.id and beschreibung ilike '%Mehrtages-Pauschale%') then
        -- alte Sammelrechnung: nicht automatisch änderbar
        v_rechnung := jsonb_build_object('art', 'manuell_pruefen', 'alt_id', v_inv.id, 'alt_nummer', v_inv.invoice_number);
      else
        select count(*) into v_n_alt from public.invoice_items where invoice_id = v_inv.id;
        select count(*) into v_n_neu from public.bewerbungen x
        where x.job_id = p_job_id and x.termin_id is not distinct from p_termin_id
          and x.status in ('angenommen', 'abgeschlossen') and coalesce(x.nicht_gekommen, false) = false;

        if v_n_neu <> v_n_alt then
          update public.invoices set payment_status = 'storniert', payment_received_at = null where id = v_inv.id;
          -- jede Bewerbung darf nur in EINER Rechnungsposition stehen: die Verknüpfung der
          -- stornierten Rechnung lösen (die Positionen selbst bleiben unverändert sichtbar)
          update public.invoice_items set bewerbung_id = null where invoice_id = v_inv.id;
          if v_n_neu = 0 then
            v_rechnung := jsonb_build_object('art', 'storno', 'alt_id', v_inv.id, 'alt_nummer', v_inv.invoice_number);
          else
            v_summe := case when v_n_neu >= 4 then 50.00 else v_n_neu * 15.00 end;
            insert into public.invoices (invoice_number, job_id, termin_id, einsatzdatum, arbeitgeber_id, amount, ersetzt_invoice_id)
            values (public.naechste_rechnungsnummer(), p_job_id, v_inv.termin_id, v_inv.einsatzdatum, v_inv.arbeitgeber_id, v_summe, v_inv.id)
            returning * into v_inv_neu;

            insert into public.invoice_items (invoice_id, bewerbung_id, betrag, beschreibung, einsatzdatum)
            select v_inv_neu.id, x.id,
                   case when v_n_neu >= 4
                        then (5000 / v_n_neu)::numeric / 100
                             + case when x.rn = 1 then (5000 - (5000 / v_n_neu) * v_n_neu)::numeric / 100 else 0 end
                        else 15.00 end,
                   'Vermittlung - ' || v_titel ||
                     case when v_n_neu >= 4 then ' (Pauschale ab 4 Arbeitskräften)' else '' end,
                   v_inv.einsatzdatum
            from (
              select b2.id, row_number() over (order by b2.id) as rn
              from public.bewerbungen b2
              where b2.job_id = p_job_id and b2.termin_id is not distinct from p_termin_id
                and b2.status in ('angenommen', 'abgeschlossen') and coalesce(b2.nicht_gekommen, false) = false
            ) x;

            v_rechnung := jsonb_build_object('art', 'neu', 'alt_id', v_inv.id, 'alt_nummer', v_inv.invoice_number,
                                             'neu_id', v_inv_neu.id, 'neu_nummer', v_inv_neu.invoice_number,
                                             'neu_betrag', v_inv_neu.amount, 'alt_bezahlt', (v_inv.payment_status = 'bezahlt'));
          end if;
        end if;
      end if;
    end if;
  end if;

  return jsonb_build_object('aenderungen', v_aenderungen, 'rechnung', v_rechnung,
                            'job_id', p_job_id, 'termin_id', p_termin_id, 'arbeitgeber_id', v_job.arbeitgeber_id,
                            'titel', v_titel, 'datum', v_datum);
end;
$function$;

revoke all on function public.einsatz_korrigieren(uuid, uuid, jsonb) from public, anon;
grant execute on function public.einsatz_korrigieren(uuid, uuid, jsonb) to authenticated, service_role;

-- 5) Admin ------------------------------------------------------------------
create or replace function public.konto_sperren(p_user_id uuid, p_sperren boolean, p_notiz text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $function$
declare
  v_p        public."Profile";
  v_mail     text;
  v_betroffen jsonb := '[]'::jsonb;
  r          record;
begin
  if not (auth.role() = 'service_role' or public.is_admin()) then
    raise exception 'Nur Admins.';
  end if;
  select * into v_p from public."Profile" where user_id = p_user_id;
  if not found then
    raise exception 'Nutzer nicht gefunden.';
  end if;
  select u.email into v_mail from auth.users u where u.id = p_user_id;

  if p_sperren then
    update public."Profile" set gesperrt = true where user_id = p_user_id;
    if public.odoj_sv_norm(v_p.svnummer) <> '' or coalesce(v_mail, '') <> '' then
      delete from public.sperrliste where jobber_id = p_user_id;
      insert into public.sperrliste (sv_hash, email_hash, jobber_id, grund)
      values (case when public.odoj_sv_norm(v_p.svnummer) <> '' then public.odoj_hash(public.odoj_sv_norm(v_p.svnummer)) end,
              case when coalesce(v_mail, '') <> '' then public.odoj_hash(public.odoj_email_norm(v_mail)) end,
              p_user_id, nullif(trim(coalesce(p_notiz, '')), ''));
    end if;

    -- offene und noch nicht begonnene zugesagte Bewerbungen zurückziehen
    for r in
      select b.id, b.arbeitgeber_id, b.job_id, b.status as alt_status, j.titel, coalesce(t.datum, j.datum) as datum
      from public.bewerbungen b
      join public.jobs j on j.id = b.job_id
      left join public.job_termine t on t.id = b.termin_id
      where b.jobber_id = p_user_id and b.status in ('ausstehend', 'angenommen')
        and (select z.ende from public.einsatz_zeiten(b.job_id, b.termin_id) z) > now()
    loop
      update public.bewerbungen set status = 'abgelehnt', zurueckgezogen = true where id = r.id;
      v_betroffen := v_betroffen || jsonb_build_array(jsonb_build_object(
        'bewerbung_id', r.id, 'arbeitgeber_id', r.arbeitgeber_id, 'job_id', r.job_id,
        'titel', r.titel, 'datum', r.datum, 'war_angenommen', r.alt_status = 'angenommen'));
    end loop;
  else
    update public."Profile" set gesperrt = false where user_id = p_user_id;
    delete from public.sperrliste where jobber_id = p_user_id;
  end if;

  return jsonb_build_object('jobber_id', p_user_id, 'gesperrt', p_sperren, 'zurueckgezogen', v_betroffen);
end;
$function$;
revoke all on function public.konto_sperren(uuid, boolean, text) from public, anon;
grant execute on function public.konto_sperren(uuid, boolean, text) to authenticated, service_role;

create or replace function public.verwarnung_zuruecknehmen(p_verwarnung_id uuid, p_notiz text default null)
returns void
language plpgsql
security definer
set search_path = public
as $function$
begin
  if not (auth.role() = 'service_role' or public.is_admin()) then
    raise exception 'Nur Admins.';
  end if;
  update public.verwarnungen
  set status = 'zurueckgenommen', zurueckgenommen_am = now(), zurueckgenommen_von = auth.uid(),
      notiz = nullif(trim(coalesce(p_notiz, '')), '')
  where id = p_verwarnung_id and status = 'aktiv';
end;
$function$;
revoke all on function public.verwarnung_zuruecknehmen(uuid, text) from public, anon;
grant execute on function public.verwarnung_zuruecknehmen(uuid, text) to authenticated, service_role;

commit;

notify pgrst, 'reload schema';
