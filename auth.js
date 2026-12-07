// ── ODOJ Auth – Supabase v2 ──────────────────────────
// Supabase CDN muss VOR diesem Script geladen sein.
//
// Umgebungs-Erkennung (Testumgebung/Staging): odoj.at bzw. www.odoj.at nutzt
// das Live-Projekt, JEDE andere Adresse (Staging-Branch-URL, aber z.B. auch
// localhost beim lokalen Testen) nutzt automatisch das getrennte
// Staging-Projekt - gleicher Code, nie versehentlich echte Daten beim Testen.
const ODOJ_IS_LIVE = ['odoj.at', 'www.odoj.at'].includes(location.hostname);
const ODOJ_SUPABASE_URL = ODOJ_IS_LIVE
  ? 'https://vixarulzbsfwnbfucbih.supabase.co'
  : 'https://mdpyqmaqjmqhaqtmdsnh.supabase.co';
const ODOJ_SUPABASE_KEY = ODOJ_IS_LIVE
  ? 'sb_publishable_uSI5RFn7x4OSdbZa2qt7Cg_8bhguUE9'
  : 'sb_publishable_BfNPgPXP8WmwrkcwruL4_A_IvZcwTVj';

window.odojSb = supabase.createClient(ODOJ_SUPABASE_URL, ODOJ_SUPABASE_KEY);

// ── Lohn: Stundensatz x Stunden ────────────────────────────────────────────
// Neue Inserate speichern einen Stundensatz (jobs.stundensatz, optional pro
// Termin job_termine.stundensatz). Der Tageslohn wird immer berechnet:
// Satz x Stunden aus Beginn/Ende (über Mitternacht korrekt). Alte Inserate
// ohne Stundensatz behalten ihr bisheriges jobs.tagesgehalt.
// Gleiche Logik serverseitig in supabase/functions/_shared/lohn.ts.
function odojStundenAus(von, bis) {
  if (!von || !bis) return null;
  const [h1, m1] = String(von).slice(0, 5).split(':').map(Number);
  const [h2, m2] = String(bis).slice(0, 5).split(':').map(Number);
  if ([h1, m1, h2, m2].some(Number.isNaN)) return null;
  let min = (h2 * 60 + m2) - (h1 * 60 + m1);
  if (min <= 0) min += 24 * 60;
  return Math.round(min / 60 * 100) / 100;
}

// termin = job_termine-Zeile (oder null bei Einzeltag-Inseraten)
// -> { satz, stunden, betrag }; satz = null bei alten Tagesgehalt-Inseraten
function odojLohn(job, termin) {
  const satz = Number(termin?.stundensatz ?? job?.stundensatz) || null;
  if (satz) {
    const stunden = odojStundenAus(termin?.uhrzeit_von || job?.uhrzeit_von, termin?.uhrzeit_bis || job?.uhrzeit_bis);
    if (stunden) return { satz, stunden, betrag: Math.round(satz * stunden * 100) / 100 };
  }
  return { satz: null, stunden: Number(job?.stundenanzahl) || null, betrag: Number(job?.tagesgehalt) || 0 };
}

function odojEuro(n, nachkomma = 2) {
  return Number(n || 0).toLocaleString('de-AT', { minimumFractionDigits: nachkomma, maximumFractionDigits: 2 });
}

// Stundensätze eines Inserats über die übergebenen Termine (leer = Inserat-Satz)
// -> Text für Kurzansichten: "15 €/Std.", "ab 15 €/Std." oder bei alten
// Inseraten null (dann bisherige Tagesgehalt-Anzeige verwenden).
function odojSatzKurz(job, termine) {
  if (!job?.stundensatz) return null;
  const saetze = (termine && termine.length ? termine : [null]).map(t => Number(t?.stundensatz ?? job.stundensatz));
  const min = Math.min(...saetze);
  return (saetze.some(s => s !== min) ? 'ab ' : '') + odojEuro(min, 0) + ' €/Std.';
}

// ── Block E1: zentrale Anzeige-Texte für bewerbungen.status ──────────────
// Der gespeicherte DB-Wert bleibt "abgelehnt" (keine Migration nötig, siehe
// Prompt-Antwort 1) - für Menschen sichtbar heißt es überall "Nicht
// berücksichtigt" (Plattform, Admin, Mails, Chat). Eine einzige Stelle statt
// den Text an vielen Dateien einzeln zu pflegen.
const ODOJ_BEWERBUNG_STATUS_LABEL = {
  ausstehend:   'Ausstehend',
  angenommen:   'Angenommen',
  abgelehnt:    'Nicht berücksichtigt',
  abgeschlossen:'Abgeschlossen'
};
// bew kann der volle Bewerbungs-Datensatz sein (unterscheidet dann bei
// status='abgelehnt' zwischen "vom Arbeitgeber abgelehnt" und "vom Jobber
// selbst zurückgezogen", siehe bewerbungen.zurueckgezogen) oder einfach nur
// der status-String (dann gilt immer "Nicht berücksichtigt" für abgelehnt).
function odojStatusLabel(bew) {
  if (bew && typeof bew === 'object') {
    if (bew.status === 'abgelehnt' && bew.storniert_am) return 'Storniert';
    if (bew.status === 'abgelehnt' && bew.einsatz_status === 'abgesagt') return 'Als abgesagt eingetragen';
    if (bew.status === 'abgelehnt' && bew.einsatz_status === 'nicht_erschienen') return 'Als nicht erschienen eingetragen';
    if (bew.status === 'abgelehnt' && bew.zurueckgezogen) return 'Zurückgezogen';
    return ODOJ_BEWERBUNG_STATUS_LABEL[bew.status] || bew.status || '';
  }
  return ODOJ_BEWERBUNG_STATUS_LABEL[bew] || bew || '';
}

// Öffentliche Kontaktdaten von Arbeitgebern (Firmenname, Name, Adresse,
// Telefon, Website) - nur über die Server-Funktion, die keine sensiblen
// Felder liefert und nur Arbeitgeber mit sichtbarem Inserat kennt.
// Fallback auf die direkte Abfrage, falls die Funktion (noch) fehlt.
async function odojArbeitgeberOeffentlich(ids) {
  const r = await odojSb.rpc('arbeitgeber_oeffentlich', { p_ids: ids });
  if (!r.error) return r;
  return odojSb.from('Profile').select('user_id, firmenname, vorname, nachname, adresse, plz, ort, telefon, website').in('user_id', ids);
}

// Namen anderer Nutzer (Vorname, Nachname, Firmenname) - nur von Personen,
// mit denen man über eine Bewerbung/einen Vertrag verbunden ist.
// Fallback auf die direkte Abfrage, falls die Server-Funktion (noch) fehlt.
async function odojKontaktNamen(ids) {
  ids = [...new Set((ids || []).filter(Boolean))];
  if (!ids.length) return { data: [] };
  const r = await odojSb.rpc('kontakt_namen', { p_ids: ids });
  if (!r.error) return r;
  return odojSb.from('Profile').select('user_id, vorname, nachname, firmenname').in('user_id', ids);
}

// Bewerber-Daten für den Arbeitgeber: vor der Annahme nur Name, Alter,
// Kurzbeschreibung, Lebenslauf; nach der Annahme zusätzlich die Daten für
// Anmeldung und Lohn (Adresse, Telefon, Geburtsdatum, SV-Nummer, IBAN).
async function odojBewerberProfile(ids) {
  ids = [...new Set((ids || []).filter(Boolean))];
  if (!ids.length) return { data: [] };
  const r = await odojSb.rpc('bewerber_profile', { p_ids: ids });
  if (!r.error) return r;
  return odojSb.from('Profile').select('user_id, vorname, nachname, bio, lebenslauf_pfad, lebenslauf_dateiname, geburtsdatum, adresse, adresse_plz, adresse_ort, telefon, staatsangehoerigkeit, svnummer, iban').in('user_id', ids);
}

// Vergebene Plätze je Inserat/Termin (nur Anzahlen, keine Personendaten).
// Liefert { proTermin: {termin_id: n}, proJob: {job_id: n} } - proJob zählt
// nur Einzeltag-Bewerbungen (ohne Termin). Fallback: direkte Zählung (sieht
// ohne Server-Funktion nur eigene Bewerbungen).
async function odojBelegtePlaetze(jobIds) {
  const proTermin = {}, proJob = {};
  jobIds = [...new Set((jobIds || []).filter(Boolean))];
  if (!jobIds.length) return { proTermin, proJob };
  const r = await odojSb.rpc('belegte_plaetze', { p_job_ids: jobIds });
  if (!r.error) {
    (r.data || []).forEach(z => {
      if (z.termin_id) proTermin[z.termin_id] = (proTermin[z.termin_id] || 0) + z.angenommen;
      else proJob[z.job_id] = (proJob[z.job_id] || 0) + z.angenommen;
    });
    return { proTermin, proJob };
  }
  const { data } = await odojSb.from('bewerbungen').select('job_id, termin_id').eq('status', 'angenommen').in('job_id', jobIds);
  (data || []).forEach(b => {
    if (b.termin_id) proTermin[b.termin_id] = (proTermin[b.termin_id] || 0) + 1;
    else proJob[b.job_id] = (proJob[b.job_id] || 0) + 1;
  });
  return { proTermin, proJob };
}

// ── Block E9: zentrale Zurückziehen/Stornieren-Logik ─────────────────────
// Wiederverwendet von meine-bewerbungen.html, job-detail.html und chat.html,
// damit das Verhalten (insbesondere: KEINE Chat-Nachricht, nur eine direkte
// Mail an den Arbeitgeber) an genau einer Stelle gepflegt wird.
async function odojZurueckziehenBewerbung({ bewId, wasAngenommen, jobTitel, jobDatum, agId, reason }) {
  // Vorab job_id/termin_id laden - für die Platz-Freigabe unten gebraucht,
  // unabhängig davon, was der Aufrufer sonst noch an Infos übergibt.
  const { data: bewRow } = await odojSb.from('bewerbungen').select('job_id, termin_id').eq('id', bewId).maybeSingle();

  // 1. Bewerbung auf abgelehnt setzen - zurueckgezogen=true unterscheidet das
  // von einer Ablehnung durch den Arbeitgeber (gleicher status-Wert,
  // unterschiedliche Anzeige/Behandlung, siehe odojStatusLabel oben).
  const { error: updErr } = await odojSb
    .from('bewerbungen')
    .update({ status: 'abgelehnt', zurueckgezogen: true })
    .eq('id', bewId);
  if (updErr) return { error: updErr };

  // 2. Wenn 'angenommen' war → Jobvertrag ggf. auch auf abgelehnt setzen,
  // und den Platz für andere Jobber wieder freigeben (nur Einzeltag-Jobs:
  // bei Mehrtages-Jobs wird "ausgebucht" immer live pro Termin berechnet,
  // braucht also keine Reaktivierung hier).
  if (wasAngenommen) {
    await odojSb
      .from('vertraege')
      .update({ status: 'abgelehnt_jobber' })
      .eq('bewerbung_id', bewId)
      .neq('status', 'beide_zugestimmt');

    if (bewRow?.job_id && !bewRow.termin_id) {
      const { data: job } = await odojSb.from('jobs').select('plaetze, status').eq('id', bewRow.job_id).maybeSingle();
      if (job?.status === 'inaktiv') {
        const { count } = await odojSb.from('bewerbungen')
          .select('id', { count: 'exact', head: true })
          .eq('job_id', bewRow.job_id).eq('status', 'angenommen');
        if ((count || 0) < (job.plaetze || 0)) {
          await odojSb.from('jobs').update({ status: 'aktiv' }).eq('id', bewRow.job_id);
        }
      }
    }
  }

  // 3. Mail an den Arbeitgeber - bewusst KEINE Chat-Nachricht - NUR wenn er
  // die Bewerbung schon angenommen hatte (sonst verliert er ja nichts, was
  // er extra wissen müsste).
  const datumStr = jobDatum
    ? new Date(jobDatum + 'T00:00:00').toLocaleDateString('de-AT', { day: '2-digit', month: '2-digit', year: 'numeric' })
    : '';
  const session = await odojGetSession();
  const { data: meinProfil } = session
    ? await odojSb.from('Profile').select('vorname, nachname').eq('user_id', session.user.id).maybeSingle()
    : { data: null };
  const jobberName = [meinProfil?.vorname, meinProfil?.nachname].filter(Boolean).join(' ') || 'Ein Jobber';

  if (agId && wasAngenommen) {
    odojSb.functions.invoke('send-email', {
      body: { type: 'bewerbung_storniert', recipientId: agId, jobberName, jobTitel: jobTitel || 'dem Job', datum: datumStr, grund: reason, warAngenommen: wasAngenommen }
    }).catch(err => console.error('[E-Mail] Storno-Benachrichtigung an Arbeitgeber fehlgeschlagen:', err));
  }

  // 4. Bestätigungs-Mail an den Jobber selbst ("Zurückziehen war erfolgreich").
  if (session) {
    odojSb.functions.invoke('send-email', {
      body: { type: 'bewerbung_zurueckgezogen_bestaetigung', recipientId: session.user.id, jobTitel: jobTitel || 'dem Job', datum: datumStr }
    }).catch(err => console.error('[E-Mail] Zurückziehen-Bestätigung fehlgeschlagen:', err));
  }

  return { error: null };
}

// ── Vorschau-Modus: zentrale app_settings einmal pro Seitenaufruf laden ──
// Bei Fehlern wird bewusst in den Vorschau-Modus "fail-closed" gegangen
// (Jobs lieber einmal fälschlich verstecken als vor dem Launch versehentlich
// zeigen) - die eigentliche Absicherung läuft ohnehin über RLS, das hier ist
// nur fürs Anzeigen/Ausblenden im Frontend.
// Zentrale Stelle für den Zeitrahmen-Text im Vorschau-Modus, damit er sich
// später mit einer Änderung überall anpassen lässt (oder gegen einen
// Countdown aus app_settings.launch_datum getauscht werden kann).
const ODOJ_LAUNCH_ZEITRAHMEN = '< 10 Tagen';

let _odojAppSettingsPromise = null;
function odojGetAppSettings() {
  if (!_odojAppSettingsPromise) {
    _odojAppSettingsPromise = odojSb.from('app_settings').select('jobs_sichtbar, launch_kw, launch_datum').eq('id', 1).single()
      .then(({ data }) => data || { jobs_sichtbar: false, launch_kw: null, launch_datum: null })
      .catch(() => ({ jobs_sichtbar: false, launch_kw: null, launch_datum: null }));
  }
  return _odojAppSettingsPromise;
}

function odojShowTestBanner() {
  if (document.getElementById('odoj-test-banner')) return;
  const b = document.createElement('div');
  b.id = 'odoj-test-banner';
  b.textContent = '⚠ TESTUMGEBUNG – nicht die echte Plattform';
  b.style.cssText = 'position:fixed;top:0;left:0;width:50%;box-sizing:border-box;border-bottom-right-radius:8px;z-index:99999;background:#E8A020;color:#0B1F3A;text-align:center;font-family:"Plus Jakarta Sans",sans-serif;font-weight:700;font-size:13px;padding:6px 10px;box-shadow:0 2px 8px rgba(0,0,0,.15)';
  document.body.prepend(b);
}
if (!ODOJ_IS_LIVE) {
  if (document.body) odojShowTestBanner();
  else document.addEventListener('DOMContentLoaded', odojShowTestBanner);
}

async function odojGetSession() {
  const { data } = await odojSb.auth.getSession();
  return data.session;
}

function odojSaveRolle(rolle) {
  if (rolle) localStorage.setItem('odoj_rolle', rolle);
}

async function odojGetProfile(userId) {
  try {
    const { data } = await odojSb
      .from('Profile')
      .select('vorname, nachname, firmenname, rolle, gesperrt')
      .eq('user_id', userId)
      .single();
    return data;
  } catch (_) { return null; }
}

// Holt bei der Registrierung erfasste Profildaten nach, falls der Insert
// damals an RLS scheiterte (kein Session vor E-Mail-Bestätigung). Läuft auf
// jeder Seite mit Session, nicht nur im Login-Formular - deckt damit auch
// den Fall ab, dass der Nutzer über den Bestätigungslink direkt eingeloggt
// auf der Seite landet, ohne das Login-Formular je zu durchlaufen.
//
// Nutzt UPSERT statt INSERT: Der DB-Trigger handle_new_user() legt bei jeder
// Registrierung bereits eine leere Profile-Zeile an (nur user_id/email/rolle).
// Ein reines "nur einfügen wenn nicht vorhanden" würde die vollständigen
// Registrierungsdaten dadurch nie mehr schreiben, da ja schon eine (leere)
// Zeile existiert.
async function odojRecoverPendingProfile(userId) {
  const pendingRaw = localStorage.getItem('odoj_pending_profile');
  if (!pendingRaw || !userId) return;
  try {
    const { data: existing } = await odojSb
      .from('Profile').select('profil_vollstaendig').eq('user_id', userId).maybeSingle();
    if (existing?.profil_vollstaendig) {
      // Profil wurde vom Nutzer bereits selbst vervollständigt - alte
      // Registrierungsdaten nicht mehr drüberschreiben.
      localStorage.removeItem('odoj_pending_profile');
      return;
    }
    const pendingInsert = JSON.parse(pendingRaw);
    const { error } = await odojSb
      .from('Profile')
      .upsert({ ...pendingInsert, user_id: userId }, { onConflict: 'user_id' });
    if (error) {
      console.error('Nachholen der Registrierungsdaten fehlgeschlagen:', error.message, error);
      return;
    }
    localStorage.removeItem('odoj_pending_profile');
  } catch (e) {
    console.error('Fehler beim Nachholen der Registrierungsdaten:', e);
  }
}

async function odojLogout() {
  await odojSb.auth.signOut();
  localStorage.removeItem('odoj_rolle');
  window.location.href = 'index.html';
}

// Ungelesene Nachrichten zählen
async function odojCountUnread(userId) {
  try {
    const { count } = await odojSb
      .from('nachrichten')
      .select('id', { count: 'exact', head: true })
      .eq('empfaenger_id', userId)
      .eq('gelesen', false)
      .not('bewerbung_id', 'is', null);
    return count || 0;
  } catch (_) { return 0; }
}

// Prüft, ob ein eingeloggter Nutzer die Vorschau-Ausnahme hat (einzelne
// freigeschaltete Konten dürfen Jobs schon vor dem offiziellen Start sehen,
// Profile.vorschau_zugriff). Eigene, von odojGetProfile() getrennte
// Abfrage, damit eine Umgebung ohne diese Spalte (Migration noch nicht
// gelaufen) nicht die normale Profil-Abfrage für die ganze Seite mitreißt.
async function odojHatVorschauZugriff(userId) {
  if (!userId) return false;
  try {
    const { data } = await odojSb.from('Profile').select('vorschau_zugriff').eq('user_id', userId).maybeSingle();
    return !!data?.vorschau_zugriff;
  } catch (_) { return false; }
}

// Ausstehende Bewerbungen für Arbeitgeber zählen
async function odojCountPendingBewerbungen(userId) {
  try {
    const { count } = await odojSb
      .from('bewerbungen')
      .select('id', { count: 'exact', head: true })
      .eq('arbeitgeber_id', userId)
      .eq('status', 'ausstehend');
    return count || 0;
  } catch (_) { return 0; }
}

// Badge (Zahl) in der Desktop-Nav – funktioniert für <li> und direkte Elemente
function _setNavBadge(elId, count) {
  const el = document.getElementById(elId);
  if (!el) return;
  const target = el.tagName === 'LI' ? (el.querySelector('a') || el) : el;
  let badge = target.querySelector('.odoj-nav-badge');
  if (count > 0) {
    if (!badge) {
      badge = document.createElement('span');
      badge.className = 'odoj-nav-badge';
      target.appendChild(badge);
    }
    badge.textContent = count > 99 ? '99+' : String(count);
  } else if (badge) {
    badge.remove();
  }
}

// Badge in der Mobile-Nav aktualisieren
function _setMobileNavBadge(elId, count) {
  const el = document.getElementById(elId);
  if (!el) return;
  let badge = el.querySelector('.odoj-nav-badge-mobile');
  if (count > 0) {
    if (!badge) {
      badge = document.createElement('span');
      badge.className = 'odoj-nav-badge-mobile';
      el.appendChild(badge);
    }
    badge.textContent = count > 99 ? '99+' : String(count);
  } else if (badge) {
    badge.remove();
  }
}

// Nachrichten-Badge aktualisieren (wird auch vom Polling gerufen)
// Erscheint sowohl beim Nachrichten-Link als auch am Profil-Zugang,
// da man auch über "Profil" zu den Nachrichten gelangt.
function odojUpdateUnreadDot(count) {
  _setNavBadge('nav-dd-nachrichten', count);
  _setNavBadge('nav-profil-trigger', count);
  _setMobileNavBadge('nav-mobile-nachrichten', count);
  _setMobileNavBadge('nav-mobile-profil', count);
}

// Badge-CSS einmalig injizieren
(function injectBadgeCss() {
  if (document.getElementById('odoj-badge-css')) return;
  const s = document.createElement('style');
  s.id = 'odoj-badge-css';
  s.textContent = `
    .odoj-nav-badge {
      display: inline-flex; align-items: center; justify-content: center;
      background: #e74c3c; color: #fff;
      font-size: 10px; font-weight: 700; line-height: 1;
      min-width: 17px; height: 17px; border-radius: 100px;
      padding: 0 4px; margin-left: 5px; vertical-align: middle;
      font-family: 'Plus Jakarta Sans', sans-serif;
      position: relative; top: -1px;
    }
    .odoj-nav-badge-mobile {
      display: inline-flex; align-items: center; justify-content: center;
      background: #e74c3c; color: #fff;
      font-size: 10px; font-weight: 700; line-height: 1;
      min-width: 17px; height: 17px; border-radius: 100px;
      padding: 0 4px; margin-left: 7px; vertical-align: middle;
      font-family: 'Plus Jakarta Sans', sans-serif;
    }
  `;
  document.head.appendChild(s);
})();

// ── LOGOUT BESTÄTIGUNG ──────────────────────────────────
function _ensureLogoutModal() {
  if (document.getElementById('odoj-logout-modal')) return;
  const m = document.createElement('div');
  m.id = 'odoj-logout-modal';
  m.innerHTML = `
    <div class="odoj-logout-box">
      <h3>Ausloggen</h3>
      <p>Möchtest du dich wirklich ausloggen?</p>
      <div class="odoj-logout-btns">
        <button class="odoj-logout-cancel" onclick="odojCloseLogoutConfirm()">Abbrechen</button>
        <button class="odoj-logout-confirm-btn" onclick="odojLogout()">Ausloggen</button>
      </div>
    </div>`;
  m.addEventListener('click', e => { if (e.target === m) odojCloseLogoutConfirm(); });
  document.body.appendChild(m);
}
function odojLogoutConfirm() {
  _ensureLogoutModal();
  document.getElementById('odoj-logout-modal').classList.add('open');
  document.body.style.overflow = 'hidden';
}
function odojCloseLogoutConfirm() {
  const m = document.getElementById('odoj-logout-modal');
  if (m) m.classList.remove('open');
  document.body.style.overflow = '';
}

// ── Rollen-Umschalter (nur diese Admin-Konten) ─────────────────────────────
// Diese Konten haben Arbeitgeber- UND Arbeitnehmer-Sicht: im Profil-Menü
// (und beim Anmelden über die gewählte Rolle) lässt sich umschalten.
// Abgesichert in der Datenbank: Profile.rolle darf nur ein Admin ändern
// (Trigger profil_rolle_schuetzen, Datei 36).
const ODOJ_ROLLEN_WECHSEL_EMAILS = ['david.aberer@odoj.at', 'sebastian.wimmer@odoj.at'];
function odojDarfRolleWechseln(user) {
  return ODOJ_ROLLEN_WECHSEL_EMAILS.includes(String(user?.email || '').toLowerCase());
}
// ziel: Seite nach dem Umschalten (Standard: Meine Inserate bzw. Jobbörse), false = nicht weiterleiten
async function odojRolleWechseln(neueRolle, ziel) {
  const { data: { session } } = await odojSb.auth.getSession();
  if (!session || !odojDarfRolleWechseln(session.user)) return false;
  const { error } = await odojSb.from('Profile').update({ rolle: neueRolle }).eq('user_id', session.user.id);
  if (error) { alert('Umschalten nicht möglich: ' + error.message); return false; }
  await odojSb.auth.updateUser({ data: { rolle: neueRolle } });
  odojSaveRolle(neueRolle);
  if (ziel !== false) window.location.href = ziel || (neueRolle === 'arbeitgeber' ? 'meine-inserate.html' : 'jobs.html');
  return true;
}

async function odojInitNav() {
  const session = await odojGetSession();
  const authEl   = document.getElementById('nav-auth');
  const mobileEl = document.getElementById('nav-mobile-auth');

  if (session) {
    await odojRecoverPendingProfile(session.user.id);
    const profile = await odojGetProfile(session.user.id);
    if (profile?.gesperrt) {
      // Vom Admin gesperrt: sofort abmelden (Login verweigert gesperrte Konten ohnehin)
      await odojSb.auth.signOut();
      localStorage.removeItem('odoj_rolle');
      window.location.href = 'login.html?msg=gesperrt';
      return;
    }
    const rolle   = profile?.rolle
                    || session.user.user_metadata?.rolle
                    || localStorage.getItem('odoj_rolle')
                    || 'jobber';
    odojSaveRolle(rolle);

    const emailPrefix = session.user.email ? session.user.email.split('@')[0] : 'Mein Konto';
    let displayName = emailPrefix;
    if (profile) {
      displayName = (rolle === 'arbeitgeber' && profile.firmenname)
        ? profile.firmenname
        : (profile.vorname || emailPrefix);
    }
    if (displayName.length > 18) displayName = displayName.substring(0, 16) + '…';

    const unreadCount    = await odojCountUnread(session.user.id);
    const pendingBewCount = rolle === 'arbeitgeber'
      ? await odojCountPendingBewerbungen(session.user.id) : 0;

    // Rollenspezifischer Dropdown-Eintrag
    const roleItem = rolle === 'arbeitgeber'
      ? `<a href="meine-inserate.html" class="nav-dd-item" id="nav-dd-role"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="7" width="20" height="14" rx="2"/><path d="M16 7V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v2"/></svg>Meine Inserate</a>`
      : `<a href="meine-bewerbungen.html" class="nav-dd-item" id="nav-dd-role"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>Meine Bewerbungen</a>`;

    const andereRolle = rolle === 'arbeitgeber' ? 'jobber' : 'arbeitgeber';
    const wechselText = rolle === 'arbeitgeber' ? 'Zur Arbeitnehmer-Ansicht wechseln' : 'Zur Arbeitgeber-Ansicht wechseln';
    const wechselItem = odojDarfRolleWechseln(session.user)
      ? `<button class="nav-dd-item" id="nav-dd-rollenwechsel" onclick="odojRolleWechseln('${andereRolle}')"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/></svg>${wechselText}</button>`
      : '';

    // ── Desktop: Profil-Dropdown ──
    if (authEl) {
      authEl.innerHTML = `
        <button class="nav-profil-trigger" id="nav-profil-trigger">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" style="flex-shrink:0"><circle cx="12" cy="8" r="4"/><path d="M4 20c0-4 3.6-7 8-7s8 3 8 7"/></svg>
          <span>${displayName}</span>
          <svg class="chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><polyline points="6 9 12 15 18 9"/></svg>
        </button>
        <div class="nav-profil-dropdown" id="nav-profil-dropdown">
          <a href="chat.html" class="nav-dd-item" id="nav-dd-nachrichten">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
            Nachrichten
          </a>
          ${roleItem}
          ${wechselItem}
          <a href="profil.html" class="nav-dd-item">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="4"/><path d="M4 20c0-4 3.6-7 8-7s8 3 8 7"/></svg>
            Profileinstellungen
          </a>
          <div class="nav-dd-divider"></div>
          <button class="nav-dd-item nav-dd-logout" onclick="odojLogoutConfirm()">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>
            Logout
          </button>
        </div>`;

      const trigger  = document.getElementById('nav-profil-trigger');
      const dropdown = document.getElementById('nav-profil-dropdown');
      trigger.addEventListener('click', e => {
        e.stopPropagation();
        const open = dropdown.classList.toggle('open');
        trigger.classList.toggle('open', open);
      });
    }

    // ── Mobile: Profil-Bereich (wie ursprünglich) ──
    if (mobileEl) mobileEl.innerHTML =
      '<a href="profil.html" class="nav-user-name-mobile" id="nav-mobile-profil">✓ ' + displayName + '</a>' +
      (odojDarfRolleWechseln(session.user) ? `<a href="#" onclick="odojRolleWechseln('${andereRolle}');return false;" class="nav-logout-mobile" id="nav-mobile-rollenwechsel">⇄ ${wechselText}</a>` : '') +
      '<a href="#" onclick="odojLogout();return false;" class="nav-logout-mobile">Ausloggen →</a>';

    // Seitenname eines Links ohne ".html" - live schreibt Netlify die Links
    // um ("arbeitgeber.html" -> "/arbeitgeber"), beides muss erkannt werden.
    const _navSeite = a => (a.getAttribute('href') || '').split(/[?#]/)[0].replace(/^\.?\//, '').replace(/\.html$/, '');

    // ── Desktop: angemeldete Arbeitgeber sehen statt "Für Arbeitgeber" ihre "Meine Inserate" ──
    if (rolle === 'arbeitgeber') {
      document.querySelectorAll('.nav-links a').forEach(a => {
        if (_navSeite(a) !== 'arbeitgeber') return;
        a.setAttribute('href', 'meine-inserate.html');
        a.textContent = 'Meine Inserate';
        if (location.pathname.includes('meine-inserate')) a.style.color = 'var(--accent)';
      });
    }

    // ── Mobile: Statische Links je nach Rolle ausblenden ──
    const navMobile = document.getElementById('navMobile');
    if (navMobile) {
      navMobile.querySelectorAll('a').forEach(a => {
        const seite = _navSeite(a);
        if (rolle === 'jobber') {
          if (seite === 'ueber-uns') a.style.display = 'none';
        } else if (rolle === 'arbeitgeber') {
          if (seite === 'arbeitgeber' || seite === 'ueber-uns') a.style.display = 'none';
        }
      });
    }

    // ── Mobile: Rollenspezifische Links einfügen ──
    if (navMobile && mobileEl && !document.getElementById('nav-mobile-nachrichten')) {
      const msgA = document.createElement('a');
      msgA.href        = 'chat.html';
      msgA.id          = 'nav-mobile-nachrichten';
      msgA.textContent = 'Nachrichten';
      navMobile.insertBefore(msgA, mobileEl);
      if (unreadCount > 0) {
        _setMobileNavBadge('nav-mobile-nachrichten', unreadCount);
        _setMobileNavBadge('nav-mobile-profil', unreadCount);
      }

      if (rolle === 'jobber' && !document.getElementById('nav-mobile-meine-bew')) {
        const mjA = document.createElement('a');
        mjA.href = 'meine-bewerbungen.html';
        mjA.id   = 'nav-mobile-meine-bew';
        mjA.textContent = 'Meine Bewerbungen';
        navMobile.insertBefore(mjA, msgA);
      }
      if (rolle === 'arbeitgeber' && !document.getElementById('nav-mobile-meine-inserate')) {
        const miA = document.createElement('a');
        miA.href = 'meine-inserate.html';
        miA.id   = 'nav-mobile-meine-inserate';
        miA.textContent = 'Meine Inserate';
        if (location.pathname.includes('meine-inserate')) miA.style.color = 'var(--accent)';
        navMobile.insertBefore(miA, msgA);
        if (pendingBewCount > 0) _setMobileNavBadge('nav-mobile-meine-inserate', pendingBewCount);
      }
    }

    // Nachrichten-Badges setzen (Nachrichten-Link + Profil-Zugang, Desktop & Mobile)
    odojUpdateUnreadDot(unreadCount);

    // Badges aktualisieren - alle 3 Minuten UND sofort wenn der Tab wieder
    // sichtbar wird, aber NIE während der Tab im Hintergrund ist. War
    // vorher alle 30s ohne Rücksicht auf Sichtbarkeit und lief auf JEDER
    // Seite für JEDEN eingeloggten Nutzer dauerhaft weiter - das war laut
    // Supabase-Abfrage-Auswertung mit ~300.000 Aufrufen die Hauptursache
    // der Disk-IO-Warnung (Server: kleinste Instanzgröße, t4g.nano).
    const _refreshNavBadges = async () => {
      const cnt = await odojCountUnread(session.user.id);
      odojUpdateUnreadDot(cnt);
      if (rolle === 'arbeitgeber') {
        const pc = await odojCountPendingBewerbungen(session.user.id);
        _setNavBadge('nav-dd-role', pc);
        _setMobileNavBadge('nav-mobile-meine-inserate', pc);
      }
    };
    setInterval(() => {
      if (document.visibilityState === 'visible') _refreshNavBadges();
    }, 180000);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') _refreshNavBadges();
    });

  } else {
    if (authEl) authEl.innerHTML = '<a href="login.html" class="nav-cta">Anmelden</a>';
    if (mobileEl) mobileEl.innerHTML = '<a href="login.html" style="color:var(--accent);font-weight:600">Anmelden →</a>';
  }
}

// Auto-Initialisierung Nav auf allen Seiten
odojInitNav();

// Klick außerhalb schließt mobiles Menü und Profil-Dropdown
document.addEventListener('click', function(e) {
  // Mobiles Menü
  const menu   = document.getElementById('navMobile');
  const burger = document.querySelector('.nav-burger');
  if (menu && menu.classList.contains('open')) {
    if (!menu.contains(e.target) && (!burger || !burger.contains(e.target))) {
      menu.classList.remove('open');
    }
  }
  // Profil-Dropdown
  const dropdown = document.getElementById('nav-profil-dropdown');
  const trigger  = document.getElementById('nav-profil-trigger');
  if (dropdown && dropdown.classList.contains('open')) {
    if (!dropdown.contains(e.target) && (!trigger || !trigger.contains(e.target))) {
      dropdown.classList.remove('open');
      if (trigger) trigger.classList.remove('open');
    }
  }
});
