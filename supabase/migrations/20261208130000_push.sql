-- ODOJ 61: Push-Benachrichtigungen (App) - Datenbank-Teil
-- Reihenfolge: dieses Skript -> Edge Function push-senden deployen (+ Secret FCM_SERVICE_ACCOUNT) -> App testen.
-- Die Push-Nachrichten sind ZUSÄTZLICH zu den bestehenden E-Mails.
begin;

create extension if not exists pg_net with schema extensions;

-- ── Geräte (mehrere pro Nutzer möglich) ──────────────────────────────────
create table if not exists public.push_geraete (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null references auth.users(id) on delete cascade,
  token         text not null unique,
  plattform     text not null default 'android',
  erstellt_am   timestamptz not null default now(),
  zuletzt_gesehen timestamptz not null default now()
);
create index if not exists idx_push_geraete_user on public.push_geraete(user_id);
alter table public.push_geraete enable row level security;
drop policy if exists "push_geraete eigene" on public.push_geraete;
create policy "push_geraete eigene" on public.push_geraete for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
revoke all on public.push_geraete from anon;

-- ── Einstellungen pro Nutzer (welche Arten von Push) ─────────────────────
create table if not exists public.push_einstellungen (
  user_id          uuid primary key references auth.users(id) on delete cascade,
  bewerbung_status boolean not null default true,   -- Arbeitnehmer: angenommen / abgelehnt
  erinnerung       boolean not null default true,   -- Arbeitnehmer: Erinnerung am Vortag
  neue_jobs        boolean not null default false,  -- Arbeitnehmer: neue Jobs (max. 1x pro Tag)
  neue_bewerbung   boolean not null default true,   -- Arbeitgeber: neue Bewerbung
  abmeldung        boolean not null default true,   -- Arbeitgeber: jemand hat sich abgemeldet
  verwarnung       boolean not null default true,   -- beide: Verwarnung / Sperre
  aktualisiert_am  timestamptz not null default now()
);
alter table public.push_einstellungen enable row level security;
drop policy if exists "push_einstellungen eigene" on public.push_einstellungen;
create policy "push_einstellungen eigene" on public.push_einstellungen for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
revoke all on public.push_einstellungen from anon;

-- Log, damit Erinnerungen nur einmal rausgehen
create table if not exists public.push_erinnerung_log (
  bewerbung_id uuid primary key,
  gesendet_am  timestamptz not null default now()
);
alter table public.push_erinnerung_log enable row level security;
revoke all on public.push_erinnerung_log from anon, authenticated;
create table if not exists public.push_jobs_log (
  tag date primary key
);
alter table public.push_jobs_log enable row level security;
revoke all on public.push_jobs_log from anon, authenticated;

-- ── Gerät anmelden / abmelden (ein Gerät gehört immer nur einem Nutzer) ───
create or replace function public.push_token_speichern(p_token text, p_plattform text default 'android')
returns void language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'Nicht angemeldet.'; end if;
  if coalesce(trim(p_token), '') = '' then raise exception 'Kein Token.'; end if;
  insert into public.push_geraete (user_id, token, plattform)
  values (auth.uid(), p_token, coalesce(p_plattform, 'android'))
  on conflict (token) do update set user_id = auth.uid(), plattform = excluded.plattform, zuletzt_gesehen = now();
  insert into public.push_einstellungen (user_id) values (auth.uid()) on conflict do nothing;
end; $$;
revoke all on function public.push_token_speichern(text, text) from public, anon;
grant execute on function public.push_token_speichern(text, text) to authenticated;

create or replace function public.push_token_entfernen(p_token text)
returns void language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'Nicht angemeldet.'; end if;
  delete from public.push_geraete where token = p_token and user_id = auth.uid();
end; $$;
revoke all on function public.push_token_entfernen(text) from public, anon;
grant execute on function public.push_token_entfernen(text) to authenticated;

-- ── Versand anstoßen (ruft die Edge Function push-senden auf) ────────────
insert into public.app_geheimnisse (schluessel, wert)
values ('push_funktion_url', 'https://vixarulzbsfwnbfucbih.supabase.co/functions/v1/push-senden')
on conflict (schluessel) do update set wert = excluded.wert;
insert into public.app_geheimnisse (schluessel, wert)
values ('push_webhook_secret', encode(extensions.gen_random_bytes(32), 'hex'))
on conflict (schluessel) do nothing;

create or replace function public.odoj_anzeigename(p_user uuid) returns text
language sql stable security definer set search_path = public as $$
  select coalesce(nullif(trim(p."firmenname"), ''), nullif(trim(coalesce(p."vorname",'') || ' ' || coalesce(p."nachname",'')), ''), 'ODOJ')
  from public."Profile" p where p.user_id = p_user;
$$;
revoke all on function public.odoj_anzeigename(uuid) from public, anon, authenticated;

create or replace function public.push_anstossen(p_users uuid[], p_art text, p_titel text, p_text text, p_url text)
returns void language plpgsql security definer set search_path = public as $$
declare v_url text; v_secret text;
begin
  if not exists (select 1 from public.push_geraete g where g.user_id = any(p_users)) then return; end if;
  select wert into v_url from public.app_geheimnisse where schluessel = 'push_funktion_url';
  select wert into v_secret from public.app_geheimnisse where schluessel = 'push_webhook_secret';
  if v_url is null or v_secret is null then return; end if;
  perform net.http_post(
    url := v_url,
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-odoj-push-secret', v_secret),
    body := jsonb_build_object('user_ids', to_jsonb(p_users), 'art', p_art, 'titel', p_titel, 'text', p_text, 'url', p_url),
    timeout_milliseconds := 8000
  );
exception when others then
  null; -- Push darf nie die eigentliche Aktion stören
end; $$;
revoke all on function public.push_anstossen(uuid[], text, text, text, text) from public, anon, authenticated;

-- ── Auslöser: Bewerbungen ────────────────────────────────────────────────
create or replace function public.trg_push_bewerbung() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_titel text; v_datum text; v_betrieb text; v_name text;
begin
  select j.titel, to_char(coalesce(t.datum, j.datum), 'DD.MM.YYYY')
    into v_titel, v_datum
  from public.jobs j left join public.job_termine t on t.id = new.termin_id
  where j.id = new.job_id;

  if tg_op = 'INSERT' then
    perform public.push_anstossen(array[new.arbeitgeber_id], 'neue_bewerbung', 'Neue Bewerbung',
      'Auf „' || coalesce(v_titel, 'dein Inserat') || '“ hat sich jemand beworben.', 'meine-inserate.html');
    return new;
  end if;

  if new.status is not distinct from old.status then return new; end if;

  if new.status = 'angenommen' then
    v_betrieb := public.odoj_anzeigename(new.arbeitgeber_id);
    perform public.push_anstossen(array[new.jobber_id], 'bewerbung_status', 'Bewerbung angenommen 🎉',
      v_betrieb || ' hat dich für „' || coalesce(v_titel, 'den Job') || '“ am ' || coalesce(v_datum, '') || ' angenommen.', 'meine-bewerbungen.html');
  elsif new.status = 'abgelehnt' and new.einsatz_status is null then
    if coalesce(new.zurueckgezogen, false) then
      -- Abmeldung (vom Arbeitnehmer selbst oder per Sperre/Konto-Löschung) -> Arbeitgeber informieren
      v_name := coalesce(nullif(trim((select p."vorname" from public."Profile" p where p.user_id = new.jobber_id)), ''), 'Jemand');
      perform public.push_anstossen(array[new.arbeitgeber_id], 'abmeldung', 'Abmeldung von einem Einsatz',
        v_name || ' hat sich von „' || coalesce(v_titel, 'deinem Inserat') || '“' || case when v_datum is not null then ' am ' || v_datum else '' end || ' abgemeldet.', 'meine-inserate.html');
    else
      v_betrieb := public.odoj_anzeigename(new.arbeitgeber_id);
      perform public.push_anstossen(array[new.jobber_id], 'bewerbung_status', 'Bewerbung abgelehnt',
        'Für „' || coalesce(v_titel, 'den Job') || '“ bei ' || v_betrieb || ' hat es diesmal leider nicht geklappt.', 'meine-bewerbungen.html');
    end if;
  end if;
  return new;
exception when others then
  return new;
end; $$;
drop trigger if exists push_bewerbung_neu on public.bewerbungen;
create trigger push_bewerbung_neu after insert on public.bewerbungen for each row execute function public.trg_push_bewerbung();
drop trigger if exists push_bewerbung_status on public.bewerbungen;
create trigger push_bewerbung_status after update of status on public.bewerbungen for each row execute function public.trg_push_bewerbung();

-- ── Auslöser: Verwarnung / Sperre ────────────────────────────────────────
create or replace function public.trg_push_verwarnung() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.status = 'aktiv' then
    perform public.push_anstossen(array[new.jobber_id], 'verwarnung', 'Verwarnung erhalten',
      'Du bist zu einem Einsatz nicht erschienen. Genaueres steht in deiner E-Mail.', 'profil.html');
  end if;
  return new;
exception when others then return new;
end; $$;
drop trigger if exists push_verwarnung_neu on public.verwarnungen;
create trigger push_verwarnung_neu after insert on public.verwarnungen for each row execute function public.trg_push_verwarnung();

create or replace function public.trg_push_sperre() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  perform public.push_anstossen(array[new.user_id], 'verwarnung', 'Dein Konto wurde gesperrt',
    'Bei Fragen melde dich bei info@odoj.at.', 'profil.html');
  return new;
exception when others then return new;
end; $$;
drop trigger if exists push_sperre on public."Profile";
create trigger push_sperre after update of gesperrt on public."Profile"
  for each row when (new.gesperrt is true and old.gesperrt is distinct from true) execute function public.trg_push_sperre();

-- ── Erinnerung am Vortag (18 Uhr österreichische Zeit) ───────────────────
create or replace function public.push_erinnerungen_senden() returns int
language plpgsql security definer set search_path = public as $$
declare r record; n int := 0; v_zeit text;
begin
  if extract(hour from (now() at time zone 'Europe/Vienna')) <> 18 then return 0; end if;
  for r in
    select b.id, b.jobber_id, b.arbeitgeber_id, b.job_id, b.termin_id
    from public.bewerbungen b
    where b.status = 'angenommen'
      and not exists (select 1 from public.push_erinnerung_log l where l.bewerbung_id = b.id)
      and (select (z.beginn at time zone 'Europe/Vienna')::date from public.einsatz_zeiten(b.job_id, b.termin_id) z)
          = ((now() at time zone 'Europe/Vienna')::date + 1)
  loop
    select to_char(z.beginn at time zone 'Europe/Vienna', 'HH24:MI') into v_zeit from public.einsatz_zeiten(r.job_id, r.termin_id) z;
    insert into public.push_erinnerung_log (bewerbung_id) values (r.id) on conflict do nothing;
    if coalesce((select e.erinnerung from public.push_einstellungen e where e.user_id = r.jobber_id), true) then
      perform public.push_anstossen(array[r.jobber_id], 'erinnerung', 'Morgen ist dein Einsatz',
        'Morgen um ' || v_zeit || ' Uhr bei ' || public.odoj_anzeigename(r.arbeitgeber_id) || ' – viel Erfolg!', 'meine-bewerbungen.html');
      n := n + 1;
    end if;
  end loop;
  return n;
end; $$;
revoke all on function public.push_erinnerungen_senden() from public, anon, authenticated;

-- ── Neue Jobs: höchstens 1x pro Tag, gesammelt (10 Uhr), nur wer es eingeschaltet hat ──
create or replace function public.push_neue_jobs_senden() returns int
language plpgsql security definer set search_path = public as $$
declare v_n int; v_users uuid[];
begin
  if extract(hour from (now() at time zone 'Europe/Vienna')) <> 10 then return 0; end if;
  if exists (select 1 from public.push_jobs_log where tag = (now() at time zone 'Europe/Vienna')::date) then return 0; end if;
  insert into public.push_jobs_log (tag) values ((now() at time zone 'Europe/Vienna')::date) on conflict do nothing;
  select count(*) into v_n from public.jobs j
   where j.status = 'aktiv' and nullif(to_jsonb(j)->>'created_at', '')::timestamptz > now() - interval '24 hours';
  if coalesce(v_n, 0) = 0 then return 0; end if;
  select array_agg(e.user_id) into v_users
  from public.push_einstellungen e
  join public."Profile" p on p.user_id = e.user_id
  where e.neue_jobs and p.rolle = 'jobber' and coalesce(p.gesperrt, false) = false;
  if v_users is null then return 0; end if;
  perform public.push_anstossen(v_users, 'neue_jobs', 'Neue Jobs verfügbar',
    case when v_n = 1 then '1 neuer Job wartet auf dich.' else v_n || ' neue Jobs warten auf dich.' end, 'jobs.html');
  return v_n;
end; $$;
revoke all on function public.push_neue_jobs_senden() from public, anon, authenticated;

-- Stündlicher Lauf (pg_cron). Falls pg_cron nicht aktiv ist, wird das übersprungen.
do $cron$
begin
  create extension if not exists pg_cron;
  perform cron.unschedule(jobid) from cron.job where jobname in ('odoj_push_erinnerung', 'odoj_push_neue_jobs');
  perform cron.schedule('odoj_push_erinnerung', '5 * * * *', 'select public.push_erinnerungen_senden()');
  perform cron.schedule('odoj_push_neue_jobs', '10 * * * *', 'select public.push_neue_jobs_senden()');
exception when others then
  raise notice 'pg_cron konnte nicht eingerichtet werden (%). Bitte unter Database -> Extensions aktivieren und Skript erneut ausführen.', sqlerrm;
end
$cron$;

commit;
