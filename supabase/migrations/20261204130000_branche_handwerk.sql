-- ODOJ Änderung 04.12.2026: Neue Branche "Handwerk" (Wert: handwerk).
-- Auf STAGING und LIVE ausführen (mehrfach ausführbar, ungefährlich).
-- ========================================================================
-- Falls die Datenbank die erlaubten Branchen bei Inseraten/Profilen
-- einschränkt (Prüfregel oder Aufzählungstyp), wird "handwerk" ergänzt.
-- Gibt es keine Einschränkung, macht die Datei nichts.
-- Keine Daten werden verändert.
-- ========================================================================
do $$
declare
  r record;
  v_typ text;
begin
  -- 1) Prüfregeln (CHECK) auf der Spalte branche ersetzen
  for r in
    select c.conname, c.conrelid::regclass as tab
    from pg_constraint c
    where c.contype = 'c'
      and c.conrelid in ('public.jobs'::regclass, 'public."Profile"'::regclass)
      and pg_get_constraintdef(c.oid) ilike '%branche%'
      and pg_get_constraintdef(c.oid) not ilike '%handwerk%'
  loop
    execute format('alter table %s drop constraint %I', r.tab, r.conname);
    execute format(
      'alter table %s add constraint %I check (branche is null or branche in (''gastro'',''events'',''hotel'',''einzelhandel'',''handwerk'',''sonstige''))',
      r.tab, r.conname);
    raise notice 'Prüfregel % auf % um handwerk ergänzt', r.conname, r.tab;
  end loop;

  -- 2) Aufzählungstyp (ENUM) ergänzen, falls branche so einer ist
  for v_typ in
    select distinct format_type(a.atttypid, null)
    from pg_attribute a
    join pg_type t on t.oid = a.atttypid and t.typtype = 'e'
    where a.attrelid in ('public.jobs'::regclass, 'public."Profile"'::regclass)
      and a.attname = 'branche'
  loop
    execute format('alter type %s add value if not exists ''handwerk''', v_typ);
    raise notice 'Aufzählungstyp % um handwerk ergänzt', v_typ;
  end loop;
end $$;
