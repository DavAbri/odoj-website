-- ODOJ 60: Konto in der App/Webseite selbst löschen (Pflicht für Apple + Google)
-- Das Konto wird ANONYMISIERT (nicht hart gelöscht), weil Rechnungen auf das Konto verweisen
-- und aufbewahrt werden müssen. Persönliche Daten, Dateien und Geräte-Tokens werden entfernt.
-- Reihenfolge: dieses Skript -> danach Edge Function konto-loeschen deployen.
begin;

alter table public."Profile" add column if not exists geloescht_am timestamptz;

-- Prüft, ob das Konto gelöscht werden darf. Liefert eine Liste von Hinderungsgründen (leer = ok).
create or replace function public.konto_loeschen_hindernisse(p_user_id uuid)
returns text[]
language plpgsql
security definer
set search_path = public
as $function$
declare
  v_h text[] := '{}';
begin
  if not (auth.role() = 'service_role' or auth.uid() = p_user_id) then
    raise exception 'Nicht erlaubt.';
  end if;

  -- Arbeitgeber: Inserate mit Terminen in der Zukunft
  if exists (
    select 1 from public.jobs j
    where j.arbeitgeber_id = p_user_id
      and (
        exists (select 1 from public.job_termine t where t.job_id = j.id and t.datum >= current_date)
        or (not exists (select 1 from public.job_termine t where t.job_id = j.id) and j.datum >= current_date)
      )
  ) then
    v_h := v_h || 'Du hast noch aktuelle Inserate mit Terminen in der Zukunft. Bitte lösche zuerst diese Inserate (unter „Meine Inserate“).';
  end if;

  -- Arbeitgeber: offene Rechnungen
  if exists (select 1 from public.invoices i where i.arbeitgeber_id = p_user_id and i.payment_status = 'offen') then
    v_h := v_h || 'Du hast noch offene Rechnungen. Bitte bezahle diese zuerst oder melde dich bei info@odoj.at.';
  end if;

  return v_h;
end;
$function$;
revoke all on function public.konto_loeschen_hindernisse(uuid) from public, anon;
grant execute on function public.konto_loeschen_hindernisse(uuid) to authenticated, service_role;

-- Führt die Anonymisierung durch. NUR für die Edge Function (service_role).
create or replace function public.konto_anonymisieren(p_user_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $function$
declare
  v_p        public."Profile";
  v_pfade    text[] := '{}';
  v_zurueck  int := 0;
  c          record;
  v_set      text := '';
begin
  if auth.role() <> 'service_role' then
    raise exception 'Nur serverseitig erlaubt.';
  end if;
  select * into v_p from public."Profile" where user_id = p_user_id;
  if not found then raise exception 'Profil nicht gefunden.'; end if;

  -- Dateien merken (Lebenslauf + Qualifikationen), werden von der Edge Function aus dem Storage gelöscht
  if v_p.lebenslauf_pfad is not null then v_pfade := v_pfade || v_p.lebenslauf_pfad; end if;
  v_pfade := v_pfade || coalesce((select array_agg(pfad) from public.profil_dokumente where user_id = p_user_id), '{}');

  -- Noch nicht begonnene Bewerbungen zurückziehen (Arbeitnehmer)
  update public.bewerbungen b
     set status = 'abgelehnt', zurueckgezogen = true
   where b.jobber_id = p_user_id and b.status in ('ausstehend', 'angenommen')
     and (select z.ende from public.einsatz_zeiten(b.job_id, b.termin_id) z) > now();
  get diagnostics v_zurueck = row_count;

  -- Profil: alle persönlichen Spalten leeren (schemaunabhängig; Schlüssel, Rolle, Sperre bleiben)
  for c in
    select column_name, is_nullable, data_type
    from information_schema.columns
    where table_schema = 'public' and table_name = 'Profile'
      and column_name not in ('id', 'user_id', 'rolle', 'created_at', 'updated_at', 'gesperrt', 'geloescht_am')
  loop
    if c.is_nullable = 'YES' then
      v_set := v_set || format('%I = null, ', c.column_name);
    elsif c.data_type in ('text', 'character varying') then
      v_set := v_set || format('%I = %L, ', c.column_name, '');
    end if;
  end loop;
  execute 'update public."Profile" set ' || v_set || 'geloescht_am = now() where user_id = $1' using p_user_id;

  -- Anzeigename für andere (z. B. in alten Chats/Bewertungen)
  if exists (select 1 from information_schema.columns where table_schema='public' and table_name='Profile' and column_name='vorname') then
    execute 'update public."Profile" set vorname = $2 where user_id = $1' using p_user_id, 'Gelöschter';
  end if;
  if exists (select 1 from information_schema.columns where table_schema='public' and table_name='Profile' and column_name='nachname') then
    execute 'update public."Profile" set nachname = $2 where user_id = $1' using p_user_id, 'Nutzer';
  end if;

  -- Eigene Dokumente, Benachrichtigungen, Geräte-Tokens, Chat-Texte
  delete from public.profil_dokumente where user_id = p_user_id;
  delete from public.notifications where user_id = p_user_id;
  if to_regclass('public.push_geraete') is not null then
    execute 'delete from public.push_geraete where user_id = $1' using p_user_id;
  end if;
  if to_regclass('public.push_einstellungen') is not null then
    execute 'delete from public.push_einstellungen where user_id = $1' using p_user_id;
  end if;
  update public.nachrichten set nachricht = '[Nachricht gelöscht]' where sender_id = p_user_id;

  return jsonb_build_object('pfade', to_jsonb(v_pfade), 'zurueckgezogen', v_zurueck);
end;
$function$;
revoke all on function public.konto_anonymisieren(uuid) from public, anon, authenticated;
grant execute on function public.konto_anonymisieren(uuid) to service_role;

commit;
