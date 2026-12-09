import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { fetchDatenblattData, buildDatenblattPdf } from "../_shared/datenblatt.ts";
import { fetchRechnungData, buildRechnungPdf } from "../_shared/rechnung.ts";
import { berechneLohn, lohnRechnung } from "../_shared/lohn.ts";
import { istServiceAufruf, angemeldeterNutzer, ADMIN_EMAILS } from "../_shared/aufrufer.ts";

// Base64 in Blöcken - "String.fromCharCode(...bytes)" auf einmal stürzt ab
// ca. 100 KB ab ("Maximum call stack size exceeded"), z.B. bei Lebensläufen.
function bytesToBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}


const RESEND_API_KEY      = Deno.env.get("RESEND_API_KEY")!;
const SUPABASE_URL        = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const SITE_URL            = Deno.env.get("SITE_URL") || "https://odoj.at";
// Für Tests: "onboarding@resend.dev" verwenden (kein Domain-Verify nötig)
// Für Produktion: eigene verifizierte Domain eintragen, z.B. "noreply@odoj.at"
const FROM                = Deno.env.get("FROM_EMAIL") || "onboarding@resend.dev";
// Staging-Umgebung (siehe Testumgebungs-Setup): kennzeichnet jeden Betreff eindeutig
// als Test, statt E-Mails ganz zu unterdrücken - so bleiben echte und Test-Mails
// (inkl. der internen Benachrichtigung an info@odoj.at) klar unterscheidbar.
const IS_STAGING          = Deno.env.get("ODOJ_ENV") === "staging";
function withTestPrefix(subject: string): string {
  return IS_STAGING ? `[TEST] ${subject}` : subject;
}

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

// ── EMAIL TEMPLATES ──────────────────────────────────────────────

function baseTemplate(content: string): string {
  return `<!DOCTYPE html><html lang="de"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f0f2f5;font-family:'Helvetica Neue',Helvetica,Arial,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f0f2f5;padding:40px 16px">
<tr><td align="center">
<table width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#ffffff;border-radius:14px;overflow:hidden;box-shadow:0 6px 30px rgba(0,0,0,.10)">
  <!-- HEADER -->
  <tr><td style="background:#0f1f3d;padding:22px 32px;text-align:center">
    <span style="font-size:28px;font-weight:800;color:#ffffff;letter-spacing:-0.5px;font-family:'Helvetica Neue',Helvetica,Arial,sans-serif">
      O<span style="color:#E8A020">D</span>O<span style="color:#E8A020">J</span>
    </span>
  </td></tr>
  <!-- BODY -->
  ${content}
  <!-- FOOTER -->
  <tr><td style="background:#f8f9fb;border-top:1px solid #eaeaea;padding:20px 32px;text-align:center">
    <p style="margin:0;font-size:12px;color:#999;line-height:1.6">
      Diese E-Mail wurde automatisch von ODOJ gesendet.<br>
      <a href="${SITE_URL}" style="color:#E8A020;text-decoration:none;font-weight:600">odoj.at</a>
      &nbsp;·&nbsp; One Day One Job – Tagesjobs in Vorarlberg
    </p>
  </td></tr>
</table>
</td></tr>
</table>
</body></html>`;
}

function newMessageTemplate(recipientName: string, senderName: string, jobTitel: string, bewId: string): string {
  const chatUrl = `${SITE_URL}/chat.html?bew=${bewId}`;
  const greeting = recipientName ? `Hallo ${recipientName},` : "Hallo,";
  return baseTemplate(`
  <tr><td style="padding:36px 32px 28px">
    <p style="margin:0 0 6px;font-size:13px;font-weight:700;color:#E8A020;text-transform:uppercase;letter-spacing:.8px">Neue Nachricht</p>
    <h2 style="margin:0 0 20px;font-size:22px;font-weight:800;color:#0f1f3d;line-height:1.3">${greeting}</h2>
    <p style="margin:0 0 20px;font-size:15px;color:#444;line-height:1.7">
      Du hast eine neue Nachricht von <strong style="color:#0f1f3d">${esc(senderName)}</strong>
      zum Job <strong style="color:#0f1f3d">${esc(jobTitel)}</strong> erhalten.
    </p>
    <table cellpadding="0" cellspacing="0"><tr><td style="background:#0f1f3d;border-radius:8px">
      <a href="${chatUrl}" style="display:inline-block;padding:14px 28px;color:#ffffff;font-size:15px;font-weight:700;text-decoration:none;font-family:'Helvetica Neue',Helvetica,Arial,sans-serif">
        💬 Nachricht ansehen &rarr;
      </a>
    </td></tr></table>
    <p style="margin:24px 0 0;font-size:13px;color:#aaa">Du erhältst diese E-Mail, weil du auf ODOJ registriert bist.</p>
  </td></tr>`);
}

function workConfirmedTemplate(recipientName: string, firmenname: string, jobTitel: string, bewId: string): string {
  const greeting = recipientName ? `Hallo ${recipientName},` : "Hallo,";
  const firmaLabel = firmenname || "dem Betrieb";

  return baseTemplate(`
  <tr><td style="padding:36px 32px 28px">
    <p style="margin:0 0 6px;font-size:13px;font-weight:700;color:#1a7a50;text-transform:uppercase;letter-spacing:.8px">Einsatz abgeschlossen</p>
    <h2 style="margin:0 0 20px;font-size:22px;font-weight:800;color:#0f1f3d;line-height:1.3">${greeting}</h2>
    <p style="margin:0 0 8px;font-size:15px;color:#444;line-height:1.7">
      Dein Einsatz bei <strong style="color:#0f1f3d">${esc(firmenname)}</strong>
      als <strong style="color:#0f1f3d">${esc(jobTitel)}</strong> wurde offiziell bestätigt. Großartige Arbeit!
    </p>
    <div style="background:#e6f5ee;border:1.5px solid #a8d9be;border-radius:10px;padding:16px 20px;margin:20px 0;font-size:14px;color:#1a5c3a;line-height:1.6">
      ✅ Deine Anwesenheit wurde bestätigt.
    </div>

    <!-- BEWERTUNG: nur ein Link/Button, Sterne gibt es ausschließlich auf der Webseite -->
    <div style="background:#fffbf0;border:1.5px solid #f5be5a;border-radius:10px;padding:22px 24px;margin-top:8px;text-align:center">
      <p style="margin:0 0 4px;font-size:15px;font-weight:700;color:#0f1f3d">Wie war es mit ${esc(firmaLabel)}?</p>
      <p style="margin:0 0 18px;font-size:13px;color:#888;line-height:1.6">Wir würden uns sehr über dein Feedback freuen – es hilft uns, unseren Service zu verbessern.</p>
      <table cellpadding="0" cellspacing="0" style="margin:0 auto"><tr><td style="background:#0f1f3d;border-radius:8px">
        <a href="${SITE_URL}/chat.html?bew=${bewId}" style="display:inline-block;padding:14px 28px;color:#ffffff;font-size:15px;font-weight:700;text-decoration:none;font-family:'Helvetica Neue',Helvetica,Arial,sans-serif">
          Jetzt bewerten &rarr;
        </a>
      </td></tr></table>
    </div>

    <p style="margin:24px 0 0;font-size:13px;color:#aaa">Wir freuen uns, dich bald wieder bei einem Einsatz dabei zu haben!</p>
  </td></tr>`);
}

function bewerbungBestaetigtTemplate(recipientName: string, jobTitel: string, terminInfo?: string): string {
  const dashboardUrl = `${SITE_URL}/meine-bewerbungen.html`;
  const greeting = recipientName ? `Hallo ${recipientName},` : "Hallo,";
  return baseTemplate(`
  <tr><td style="padding:36px 32px 28px">
    <p style="margin:0 0 6px;font-size:13px;font-weight:700;color:#1a7a50;text-transform:uppercase;letter-spacing:.8px">Bewerbung erfolgreich</p>
    <h2 style="margin:0 0 20px;font-size:22px;font-weight:800;color:#0f1f3d;line-height:1.3">${greeting}</h2>
    <p style="margin:0 0 16px;font-size:15px;color:#444;line-height:1.7">
      Deine Bewerbung für den Job <strong style="color:#0f1f3d">${esc(jobTitel)}</strong> wurde erfolgreich übermittelt.
    </p>
    ${terminInfo ? `<p style="margin:0 0 16px;font-size:15px;color:#444;line-height:1.7">Termine: <strong style="color:#0f1f3d">${esc(terminInfo)}</strong></p>` : ""}
    <div style="background:#e6f5ee;border:1.5px solid #a8d9be;border-radius:10px;padding:16px 20px;margin:0 0 24px;font-size:14px;color:#1a5c3a;line-height:1.6">
      ✅ Der Arbeitgeber wurde benachrichtigt und wird deine Bewerbung so bald wie möglich prüfen.<br><br>
      Sobald es ein Update gibt – ob Zusage, Absage oder Rückfrage – wirst du sofort per E-Mail und auf der Plattform benachrichtigt.
    </div>
    <p style="margin:0 0 24px;font-size:15px;color:#444;line-height:1.7">
      Du kannst den Status deiner Bewerbung jederzeit in deinem Dashboard einsehen.
    </p>
    <table cellpadding="0" cellspacing="0"><tr><td style="background:#0f1f3d;border-radius:8px">
      <a href="${dashboardUrl}" style="display:inline-block;padding:14px 28px;color:#ffffff;font-size:15px;font-weight:700;text-decoration:none;font-family:'Helvetica Neue',Helvetica,Arial,sans-serif">
        Meine Bewerbungen ansehen &rarr;
      </a>
    </td></tr></table>
    <p style="margin:24px 0 0;font-size:13px;color:#aaa">Viel Erfolg bei deiner Bewerbung!</p>
  </td></tr>`);
}

function neueBewerbungArbeitgeberTemplate(
  recipientName: string, jobberName: string, jobTitel: string, terminInfo?: string,
  uebersicht?: { alter: number | null; sterneAvg: number | null; sterneAnzahl: number; branchenMap: Record<string, number>; lebenslaufPfad: string | null; lebenslaufDateiname: string | null } | null
): string {
  const inserateUrl = `${SITE_URL}/meine-inserate.html`;
  const greeting = recipientName ? `Hallo ${recipientName},` : "Hallo,";

  let uebersichtHtml = "";
  if (uebersicht) {
    const zeilen: string[] = [];
    if (uebersicht.alter !== null) zeilen.push(`<span style="display:inline-block;background:#eef1f7;border-radius:6px;padding:4px 10px;margin:0 6px 6px 0;font-size:13px;color:#0f1f3d">${uebersicht.alter} Jahre</span>`);
    if (uebersicht.sterneAnzahl > 0 && uebersicht.sterneAvg !== null) {
      const sterneGerundet = Math.round(uebersicht.sterneAvg);
      const sterneHtml = "★".repeat(sterneGerundet) + "☆".repeat(5 - sterneGerundet);
      zeilen.push(`<span style="display:inline-block;background:#eef1f7;border-radius:6px;padding:4px 10px;margin:0 6px 6px 0;font-size:13px;color:#0f1f3d">${sterneHtml} ${uebersicht.sterneAvg.toFixed(1)} (${uebersicht.sterneAnzahl} Bewertung${uebersicht.sterneAnzahl !== 1 ? "en" : ""})</span>`);
    }
    const branchenEintraege = Object.entries(uebersicht.branchenMap);
    branchenEintraege.forEach(([k, v]) => {
      zeilen.push(`<span style="display:inline-block;background:#eef1f7;border-radius:6px;padding:4px 10px;margin:0 6px 6px 0;font-size:13px;color:#0f1f3d">${esc(BRANCHEN_LABEL[k] || k)}: ${v} Einsatz${v !== 1 ? "e" : ""}</span>`);
    });
    if (zeilen.length) {
      uebersichtHtml = `
    <div style="margin:0 0 20px">
      <p style="margin:0 0 8px;font-size:12px;font-weight:700;color:#999;text-transform:uppercase;letter-spacing:.5px">Übersicht zum Bewerber</p>
      <div>${zeilen.join("")}</div>
    </div>`;
    }
  }

  return baseTemplate(`
  <tr><td style="padding:36px 32px 28px">
    <p style="margin:0 0 6px;font-size:13px;font-weight:700;color:#E8A020;text-transform:uppercase;letter-spacing:.8px">Neue Bewerbung</p>
    <h2 style="margin:0 0 20px;font-size:22px;font-weight:800;color:#0f1f3d;line-height:1.3">${greeting}</h2>
    <p style="margin:0 0 16px;font-size:15px;color:#444;line-height:1.7">
      <strong style="color:#0f1f3d">${esc(jobberName)}</strong> hat sich für deinen Job
      <strong style="color:#0f1f3d">${esc(jobTitel)}</strong> beworben.
    </p>
    ${terminInfo ? `<p style="margin:0 0 16px;font-size:15px;color:#444;line-height:1.7">Termine: <strong style="color:#0f1f3d">${esc(terminInfo)}</strong></p>` : ""}
    ${uebersichtHtml}
    ${uebersicht?.lebenslaufPfad ? `<p style="margin:0 0 16px;font-size:14px;color:#444;line-height:1.7">📎 Der Lebenslauf von ${esc(jobberName)} ist dieser E-Mail angehängt.</p>` : ""}
    <div style="background:#fffbf0;border:1.5px solid #f5be5a;border-radius:10px;padding:16px 20px;margin:0 0 24px;font-size:14px;color:#7a5500;line-height:1.6">
      📋 Melde dich in deinem ODOJ-Konto an, um die Bewerbung zu prüfen und zu antworten.
    </div>
    <table cellpadding="0" cellspacing="0"><tr><td style="background:#0f1f3d;border-radius:8px">
      <a href="${inserateUrl}" style="display:inline-block;padding:14px 28px;color:#ffffff;font-size:15px;font-weight:700;text-decoration:none;font-family:'Helvetica Neue',Helvetica,Arial,sans-serif">
        Bewerbung ansehen &rarr;
      </a>
    </td></tr></table>
    <p style="margin:24px 0 0;font-size:13px;color:#aaa">Du erhältst diese E-Mail, weil du auf ODOJ ein Inserat veröffentlicht hast.</p>
  </td></tr>`);
}

// E9: Stornierung/Zurückziehen durch den Jobber - geht NUR per Mail an den
// Arbeitgeber (Name, Inserat, Datum, Grund), bewusst NICHT als Chat-
// Nachricht (der Prompt verlangt explizit, dass im Chat dazu nichts
// erscheint - weder diese Info noch eine Selbstnotiz an den Jobber).
function bewerbungStorniertTemplate(recipientName: string, jobberName: string, jobTitel: string, datumStr: string, grund: string, warAngenommen: boolean): string {
  const greeting = recipientName ? `Hallo ${esc(recipientName)},` : "Hallo,";
  const aktionWort = warAngenommen ? "seine Zusage storniert" : "seine Bewerbung zurückgezogen";
  return baseTemplate(`
  <tr><td style="padding:36px 32px 28px">
    <p style="margin:0 0 6px;font-size:13px;font-weight:700;color:#C0392B;text-transform:uppercase;letter-spacing:.8px">${warAngenommen ? "Stornierung" : "Bewerbung zurückgezogen"}</p>
    <h2 style="margin:0 0 20px;font-size:22px;font-weight:800;color:#0f1f3d;line-height:1.3">${greeting}</h2>
    <p style="margin:0 0 16px;font-size:15px;color:#444;line-height:1.7">
      <strong style="color:#0f1f3d">${esc(jobberName)}</strong> hat ${aktionWort} für
      <strong style="color:#0f1f3d">${esc(jobTitel)}</strong>${datumStr ? ` am <strong style="color:#0f1f3d">${esc(datumStr)}</strong>` : ""}.
    </p>
    <div style="background:#FFF0F0;border:1.5px solid #F5C6C0;border-radius:10px;padding:16px 20px;margin:0 0 24px;font-size:14px;color:#7a2020;line-height:1.6">
      <strong>Grund:</strong> ${esc(grund)}
    </div>
    ${warAngenommen ? `<p style="margin:0 0 24px;font-size:14px;color:#444;line-height:1.7">Ihr Inserat ist dadurch automatisch wieder für andere Jobber verfügbar, falls noch ein Platz frei ist.</p>` : ""}
    <table cellpadding="0" cellspacing="0"><tr><td style="background:#0f1f3d;border-radius:8px">
      <a href="${SITE_URL}/meine-inserate.html" style="display:inline-block;padding:14px 28px;color:#ffffff;font-size:15px;font-weight:700;text-decoration:none;font-family:'Helvetica Neue',Helvetica,Arial,sans-serif">
        Bewerbungen ansehen &rarr;
      </a>
    </td></tr></table>
  </td></tr>`);
}

// Bestätigung an den Jobber selbst, dass sein Zurückziehen erfolgreich war.
function bewerbungZurueckgezogenBestaetigungTemplate(recipientName: string, jobTitel: string, datumStr: string): string {
  const greeting = recipientName ? `Hallo ${esc(recipientName)},` : "Hallo,";
  return baseTemplate(`
  <tr><td style="padding:36px 32px 28px">
    <p style="margin:0 0 6px;font-size:13px;font-weight:700;color:#1a7a50;text-transform:uppercase;letter-spacing:.8px">Zurückziehen erfolgreich</p>
    <h2 style="margin:0 0 20px;font-size:22px;font-weight:800;color:#0f1f3d;line-height:1.3">${greeting}</h2>
    <p style="margin:0 0 16px;font-size:15px;color:#444;line-height:1.7">
      deine Bewerbung für <strong style="color:#0f1f3d">${esc(jobTitel)}</strong>${datumStr ? ` am <strong style="color:#0f1f3d">${esc(datumStr)}</strong>` : ""}
      wurde erfolgreich zurückgezogen.
    </p>
    <table cellpadding="0" cellspacing="0"><tr><td style="background:#0f1f3d;border-radius:8px">
      <a href="${SITE_URL}/jobs.html" style="display:inline-block;padding:14px 28px;color:#ffffff;font-size:15px;font-weight:700;text-decoration:none;font-family:'Helvetica Neue',Helvetica,Arial,sans-serif">
        Zur Jobbörse &rarr;
      </a>
    </td></tr></table>
  </td></tr>`);
}

// Disk-IO-Aufräumung: beim Löschen eines Inserats wurde die Benachrichtigung
// an die Bewerber bisher per nachrichten-Insert geschickt und Sekunden
// später durch denselben Lösch-Ablauf wieder entfernt, bevor sie je
// sichtbar wurde - Bewerber erfuhren dadurch faktisch nie vom Löschen.
// Jetzt wie bei E9 (Storno): direkte Mail statt Chat-Nachricht.
function jobGeloeschtTemplate(recipientName: string, jobTitel: string, datumStr: string, grund: string): string {
  const greeting = recipientName ? `Hallo ${esc(recipientName)},` : "Hallo,";
  return baseTemplate(`
  <tr><td style="padding:36px 32px 28px">
    <p style="margin:0 0 6px;font-size:13px;font-weight:700;color:#C0392B;text-transform:uppercase;letter-spacing:.8px">Inserat gelöscht</p>
    <h2 style="margin:0 0 20px;font-size:22px;font-weight:800;color:#0f1f3d;line-height:1.3">${greeting}</h2>
    <p style="margin:0 0 16px;font-size:15px;color:#444;line-height:1.7">
      Das Inserat <strong style="color:#0f1f3d">${esc(jobTitel)}</strong>${datumStr ? ` am <strong style="color:#0f1f3d">${esc(datumStr)}</strong>` : ""}
      wurde vom Arbeitgeber gelöscht. Deine Bewerbung ist damit leider nicht mehr gültig.
    </p>
    <div style="background:#FFF0F0;border:1.5px solid #F5C6C0;border-radius:10px;padding:16px 20px;margin:0 0 24px;font-size:14px;color:#7a2020;line-height:1.6">
      <strong>Grund:</strong> ${esc(grund)}
    </div>
    <table cellpadding="0" cellspacing="0"><tr><td style="background:#0f1f3d;border-radius:8px">
      <a href="${SITE_URL}/jobs.html" style="display:inline-block;padding:14px 28px;color:#ffffff;font-size:15px;font-weight:700;text-decoration:none;font-family:'Helvetica Neue',Helvetica,Arial,sans-serif">
        Zur Jobbörse &rarr;
      </a>
    </td></tr></table>
  </td></tr>`);
}

function waitlistTemplate(email: string): string {
  return baseTemplate(`
  <tr><td style="padding:36px 32px 28px">
    <p style="margin:0 0 6px;font-size:13px;font-weight:700;color:#E8A020;text-transform:uppercase;letter-spacing:.8px">Warteliste bestätigt</p>
    <h2 style="margin:0 0 20px;font-size:22px;font-weight:800;color:#0f1f3d;line-height:1.3">Du bist dabei! 🎉</h2>
    <p style="margin:0 0 16px;font-size:15px;color:#444;line-height:1.7">
      Wir haben deine E-Mail-Adresse <strong style="color:#0f1f3d">${esc(email)}</strong> erfolgreich auf unserer Warteliste eingetragen.
      Sobald ODOJ live geht, melden wir uns bei dir.
    </p>
    <div style="background:#fffbf0;border:1.5px solid #f5be5a;border-radius:10px;padding:18px 20px;margin:0 0 24px;font-size:14px;color:#7a5500;line-height:1.7">
      🚀 <strong>Was ist ODOJ?</strong><br>
      ODOJ ist die neue Plattform für Tagesjobs in Vorarlberg. Jobber können sich schnell und einfach für Tagesjobs bewerben – Arbeitgeber finden kurzfristig flexible Verstärkung.
    </div>
    <p style="margin:0;font-size:13px;color:#aaa;line-height:1.6">Wir freuen uns, dich bald an Bord begrüßen zu dürfen!</p>
  </td></tr>`);
}

interface ZahlungshinweisJobber {
  name: string;
  betrag: number;
  rechnung: string; // "7 Std. × 15,00 € = 105,00 €" (leer bei alten Tagesgehalt-Inseraten)
  iban: string;
  bewId: string;
}

// Korrektur "Rechnung getrennt": EIN Zahlungshinweis pro Termin, mit allen
// angenommenen Jobbern dieses Termins untereinander - bewusst OHNE
// ODOJ-Rechnungsteil (die Rechnung ist jetzt eine eigene, spätere Mail).
function paymentRequestTemplate(
  recipientName: string, jobTitel: string, datum: string, jobber: ZahlungshinweisJobber[]
): string {
  const greeting = recipientName ? `Hallo ${esc(recipientName)},` : "Hallo,";
  const fmt = (n: number) => n.toLocaleString("de-AT", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const mehrere = jobber.length > 1;

  const jobberBoxen = jobber.map((j) => `
    <div style="background:#f4f7fb;border-radius:10px;padding:20px 22px;margin:0 0 16px">
      <p style="margin:0 0 4px;font-size:12px;font-weight:700;color:#7a8fa8;text-transform:uppercase;letter-spacing:.5px">Lohn an ${esc(j.name)}</p>
      <p style="margin:0 0 ${j.rechnung ? "2" : "10"}px;font-size:24px;font-weight:800;color:#0f1f3d">€ ${fmt(j.betrag)}</p>
      ${j.rechnung ? `<p style="margin:0 0 10px;font-size:13px;color:#7a8fa8">${esc(j.rechnung)}</p>` : ""}
      <p style="margin:0 0 4px;font-size:14px;color:#444"><strong>IBAN:</strong> ${esc(j.iban || "– noch nicht hinterlegt, bitte Jobber kontaktieren –")}</p>
      <p style="margin:0 0 10px;font-size:14px;color:#444"><strong>Empfänger:</strong> ${esc(j.name)}</p>
      <p style="margin:0;font-size:12px;color:#C0392B;line-height:1.6">
        Falls diese Person nicht erschienen ist, ist dieser Lohn hinfällig.
        <a href="${SITE_URL}/einsatz-pruefen.html?bew=${j.bewId}" style="color:#C0392B;text-decoration:underline">Einsatz prüfen</a>
      </p>
    </div>`).join("");

  return baseTemplate(`
  <tr><td style="padding:36px 32px 28px">
    <p style="margin:0 0 6px;font-size:13px;font-weight:700;color:#E8A020;text-transform:uppercase;letter-spacing:.8px">Zahlungshinweis</p>
    <h2 style="margin:0 0 20px;font-size:22px;font-weight:800;color:#0f1f3d;line-height:1.3">${greeting}</h2>
    <p style="margin:0 0 20px;font-size:15px;color:#444;line-height:1.7">
      der Einsatz <strong style="color:#0f1f3d">${esc(jobTitel)}</strong>${datum ? ` am <strong style="color:#0f1f3d">${esc(datum)}</strong>` : ""} hat begonnen.
      Bitte überweisen Sie ${mehrere ? "den jeweiligen Lohn direkt an die Jobber" : "den Lohn direkt an den Jobber"}.
    </p>
    ${jobberBoxen}
    <p style="margin:0 0 24px;font-size:14px;color:#7a5500;background:#fff8e8;border-radius:8px;padding:12px 16px;line-height:1.6">
      ⏱ Bitte überweisen Sie den Lohn zeitnah, idealerweise innerhalb von 3 Werktagen nach dem Einsatz.
    </p>
    <table cellpadding="0" cellspacing="0"><tr><td style="background:#0f1f3d;border-radius:8px">
      <a href="${SITE_URL}/meine-inserate.html" style="display:inline-block;padding:14px 28px;color:#ffffff;font-size:15px;font-weight:700;text-decoration:none">
        Zur Übersicht meiner Inserate &rarr;
      </a>
    </td></tr></table>
  </td></tr>`);
}

// Korrektur 4: fehlte bisher komplett im Dispatch - der Client rief diesen
// Typ zwar schon auf, die Funktion kannte ihn aber nicht (400 "Unbekannter
// type", nur durch den leeren catch() im Frontend unbemerkt).
function stammkraftBenachrichtigungTemplate(recipientName: string, firmenname: string, jobTitel: string): string {
  const greeting = recipientName ? `Hallo ${esc(recipientName)},` : "Hallo,";
  return baseTemplate(`
  <tr><td style="padding:36px 32px 28px">
    <p style="margin:0 0 6px;font-size:13px;font-weight:700;color:#E8A020;text-transform:uppercase;letter-spacing:.8px">Stammkraft</p>
    <h2 style="margin:0 0 20px;font-size:22px;font-weight:800;color:#0f1f3d;line-height:1.3">${greeting}</h2>
    <p style="margin:0 0 16px;font-size:15px;color:#444;line-height:1.7">
      <strong style="color:#0f1f3d">${esc(firmenname)}</strong> hat dich als Stammkraft ausgewählt und möchte dich
      bei neuen Inseraten direkt informieren, bevor sie für alle sichtbar sind.
    </p>
    <p style="margin:0 0 20px;font-size:15px;color:#444;line-height:1.7">
      Das bedeutet: Du bekommst von ${esc(firmenname)} eine Nachricht auf ODOJ, sobald ein neuer Job verfügbar ist,
      und kannst dich dann als einer der ersten darauf bewerben. Du bist dadurch zu nichts verpflichtet.
    </p>
    ${jobTitel ? `<p style="margin:0 0 20px;font-size:15px;color:#444;line-height:1.7">Aktuell gibt es schon ein neues Inserat: <strong style="color:#0f1f3d">${esc(jobTitel)}</strong>.</p>` : ""}
    <table cellpadding="0" cellspacing="0"><tr><td style="background:#0f1f3d;border-radius:8px">
      <a href="${SITE_URL}/chat.html" style="display:inline-block;padding:14px 28px;color:#ffffff;font-size:15px;font-weight:700;text-decoration:none;font-family:'Helvetica Neue',Helvetica,Arial,sans-serif">
        Zur Plattform &rarr;
      </a>
    </td></tr></table>
  </td></tr>`);
}

function einsatzErledigtArbeitgeberTemplate(
  recipientName: string, jobTitel: string, jobId: string, bewId: string, jobberNamen: string[]
): string {
  // Eine Mail pro Inserat: alle Jobber des Einsatzes stehen darin, der Link
  // öffnet ein Fenster, in dem alle bewertet werden können.
  const mehrere = jobberNamen.length > 1;
  const namen = mehrere
    ? jobberNamen.slice(0, -1).join(", ") + " und " + jobberNamen[jobberNamen.length - 1]
    : (jobberNamen[0] || "dem Jobber");
  const greeting = recipientName ? `Hallo ${esc(recipientName)},` : "Hallo,";
  const link = `${SITE_URL}/meine-inserate.html?job=${jobId}&bew=${bewId}&rate=1`;
  return baseTemplate(`
  <tr><td style="padding:36px 32px 28px">
    <p style="margin:0 0 6px;font-size:13px;font-weight:700;color:#1a7a50;text-transform:uppercase;letter-spacing:.8px">Einsatz beendet</p>
    <h2 style="margin:0 0 20px;font-size:22px;font-weight:800;color:#0f1f3d;line-height:1.3">${greeting}</h2>
    <p style="margin:0 0 20px;font-size:15px;color:#444;line-height:1.7">
      der Einsatz <strong style="color:#0f1f3d">${esc(jobTitel)}</strong> mit <strong style="color:#0f1f3d">${esc(namen)}</strong> ist beendet.
    </p>
    <div style="background:#fffbf0;border:1.5px solid #f5be5a;border-radius:10px;padding:22px 24px;margin-top:8px;text-align:center">
      <p style="margin:0 0 4px;font-size:15px;font-weight:700;color:#0f1f3d">${mehrere ? "Wie war die Zusammenarbeit mit Ihren Jobbern?" : "Wie war die Zusammenarbeit mit " + esc(namen) + "?"}</p>
      <p style="margin:0 0 18px;font-size:13px;color:#888;line-height:1.6">${mehrere ? "Sie können alle Jobber dieses Einsatzes in einem Schritt bewerten. " : ""}Ihre Bewertung hilft anderen Arbeitgebern auf der Plattform.</p>
      <table cellpadding="0" cellspacing="0" style="margin:0 auto"><tr><td style="background:#0f1f3d;border-radius:8px">
        <a href="${link}" style="display:inline-block;padding:14px 28px;color:#ffffff;font-size:15px;font-weight:700;text-decoration:none;font-family:'Helvetica Neue',Helvetica,Arial,sans-serif">
          Jetzt bewerten &rarr;
        </a>
      </td></tr></table>
    </div>
  </td></tr>`);
}

function rechnungErstelltTemplate(recipientName: string, invoiceNumber: string, jobTitel: string, amount: number, anzahl: number, einsatzdatum: string | null = null, korrektur = false, pruefLink: string | null = null): string {
  const greeting = recipientName ? `Hallo ${esc(recipientName)},` : "Hallo,";
  const fmt = (n: number) => n.toLocaleString("de-AT", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const leistungText = anzahl > 1 ? `${anzahl} durchgeführte Vermittlungen` : "die Vermittlung des Einsatzes";
  // Rechnung pro Einsatztag: den Tag nach dem Jobtitel nennen
  const tagText = einsatzdatum
    ? ` am <strong style="color:#0f1f3d">${esc(new Date(einsatzdatum + "T00:00:00").toLocaleDateString("de-AT", { day: "2-digit", month: "2-digit", year: "numeric" }))}</strong>`
    : "";
  return baseTemplate(`
  <tr><td style="padding:36px 32px 28px">
    <p style="margin:0 0 6px;font-size:13px;font-weight:700;color:#E8A020;text-transform:uppercase;letter-spacing:.8px">${korrektur ? "Korrigierte Rechnung" : "Neue Rechnung"}</p>
    <h2 style="margin:0 0 20px;font-size:22px;font-weight:800;color:#0f1f3d;line-height:1.3">${greeting}</h2>
    <p style="margin:0 0 20px;font-size:15px;color:#444;line-height:1.7">
      ${korrektur ? "anbei die korrigierte Rechnung" : "anbei die Rechnung"} <strong style="color:#0f1f3d">${esc(invoiceNumber)}</strong> für ${leistungText}
      <strong style="color:#0f1f3d">${esc(jobTitel)}</strong>${tagText} über <strong style="color:#0f1f3d">€ ${fmt(amount)}</strong>.
    </p>
    <p style="margin:0 0 24px;font-size:14px;color:#7a5500;background:#fff8e8;border-radius:8px;padding:12px 16px;line-height:1.6">
      Bitte gib bei der Überweisung als Verwendungszweck die Rechnungsnummer <strong>${esc(invoiceNumber)}</strong> an.
    </p>
    ${korrektur ? `<p style="margin:0 0 24px;font-size:14px;color:#444;line-height:1.6">Diese Rechnung ersetzt die bisherige Rechnung mit derselben Nummer. Bitte überweise nur den hier genannten Betrag.</p>` : ""}
    <table cellpadding="0" cellspacing="0"><tr><td style="background:#0f1f3d;border-radius:8px">
      <a href="${SITE_URL}/profil.html" style="display:inline-block;padding:14px 28px;color:#ffffff;font-size:15px;font-weight:700;text-decoration:none">
        Rechnung ansehen &rarr;
      </a>
    </td></tr></table>
    ${korrektur ? "" : pruefLink ? `<p style="margin:24px 0 0;font-size:13px;color:#7a8fa8;line-height:1.6">
      War jemand nicht anwesend oder hat abgesagt? Dann kannst du den Einsatz hier pr&uuml;fen und korrigieren &ndash; die Rechnung wird automatisch angepasst.
    </p>
    <table cellpadding="0" cellspacing="0" style="margin-top:12px"><tr><td style="background:#E8A020;border-radius:8px">
      <a href="${pruefLink}" style="display:inline-block;padding:12px 24px;color:#0f1f3d;font-size:14px;font-weight:700;text-decoration:none">
        Ist jemand nicht erschienen? Hier Einsatz pr&uuml;fen und korrigieren &rarr;
      </a>
    </td></tr></table>` : `<p style="margin:24px 0 0;font-size:13px;color:#7a8fa8;line-height:1.6">
      War jemand nicht anwesend, obwohl er zugesagt hatte? Dann
      <a href="mailto:info@odoj.at?subject=${encodeURIComponent("Rechnung " + invoiceNumber + " – Person nicht erschienen")}" style="color:#0f1f3d;font-weight:600">melde es uns kurz per Mail</a>
      &ndash; wir passen die Rechnung an und senden dir die korrigierte Fassung.
    </p>`}
  </td></tr>`);
}

// ── Einsatz prüfen / Verwarnung / Sperre (07.12.2026) ───────────────
// Texte bewusst an EINER Stelle, damit sie leicht geändert werden können.
function einsatzMeldungMail(art: string, name: string, d: Record<string, any>): { subject: string; html: string } {
  const gruss = name ? `Hallo ${esc(name)},` : "Hallo,";
  const fmt = (n: number) => Number(n).toLocaleString("de-AT", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const job = `<strong style="color:#0f1f3d">${esc(d.jobTitel || "Tagesjob")}</strong>`;
  const betrieb = `<strong style="color:#0f1f3d">${esc(d.betrieb || "dem Betrieb")}</strong>`;
  const datum = d.datum ? ` am <strong style="color:#0f1f3d">${esc(d.datum)}</strong>` : "";
  const p = (t: string) => `<p style="margin:0 0 18px;font-size:15px;color:#444;line-height:1.7">${t}</p>`;
  const kopf = (label: string, ueber: string) => `
  <tr><td style="padding:36px 32px 28px">
    <p style="margin:0 0 6px;font-size:13px;font-weight:700;color:#E8A020;text-transform:uppercase;letter-spacing:.8px">${esc(label)}</p>
    <h2 style="margin:0 0 20px;font-size:22px;font-weight:800;color:#0f1f3d;line-height:1.3">${ueber}</h2>`;
  const fuss = `</td></tr>`;
  const kontakt = `<a href="mailto:info@odoj.at" style="color:#0f1f3d;font-weight:600">info@odoj.at</a>`;

  if (art === "abgesagt_jobber") {
    return {
      subject: "Dein Einsatz wurde als abgesagt eingetragen",
      html: baseTemplate(kopf("Einsatz abgesagt", gruss)
        + p(`${betrieb} hat deinen Einsatz als ${job}${datum} als <strong>abgesagt</strong> eingetragen (entschuldigt nicht erschienen). Dieser Einsatz zählt daher nicht zu deinen absolvierten Jobs und wird nicht ausbezahlt bzw. nicht als verdient angezeigt. Du bekommst dafür keine Verwarnung.`)
        + p(`Falls das nicht stimmt, melde dich bitte bei uns unter ${kontakt}.`) + fuss),
    };
  }
  if (art === "verwarnung_jobber") {
    const nr = Number(d.nr || 1);
    const zusatz = nr >= 2
      ? `Das ist bereits deine <strong>${nr}. Verwarnung</strong>. Wir prüfen deshalb, ob wir dein Konto sperren müssen.`
      : `Beim nächsten Mal müssen wir dein Konto leider sperren.`;
    return {
      subject: "Verwarnung: Du bist nicht zum Einsatz erschienen",
      html: baseTemplate(kopf("Verwarnung", gruss)
        + p(`Du warst für den Job ${job} bei ${betrieb}${datum} eingeteilt, bist aber ohne Abmeldung nicht erschienen. Das ist für den Betrieb sehr ärgerlich. Bitte melde dich in Zukunft rechtzeitig über ODOJ ab, wenn du nicht kommen kannst. ${zusatz}`)
        + p(`Falls das nicht stimmt oder es einen wichtigen Grund gab, melde dich bitte bei uns unter ${kontakt}.`) + fuss),
    };
  }
  if (art === "sperre_jobber") {
    return {
      subject: "Dein ODOJ-Konto wurde gesperrt",
      html: baseTemplate(kopf("Konto gesperrt", gruss)
        + p(`dein ODOJ-Konto wurde gesperrt. Du kannst dich nicht mehr bewerben. Offene und noch nicht begonnene Bewerbungen wurden zurückgezogen.`)
        + p(`Bei Fragen melde dich bitte bei uns unter ${kontakt}.`) + fuss),
    };
  }
  if (art === "bewerbung_zurueckgezogen_sperre") {
    return {
      subject: `Bewerbung zurückgezogen: ${d.jobTitel || "Tagesjob"}`,
      html: baseTemplate(kopf("Bewerbung zurückgezogen", gruss)
        + p(`ein Bewerber für ${job}${datum} steht leider nicht mehr zur Verfügung.${d.warAngenommen ? " Die Zusage ist damit hinfällig, bitte plane mit anderen Bewerbern." : ""}`)
        + `<table cellpadding="0" cellspacing="0"><tr><td style="background:#0f1f3d;border-radius:8px"><a href="${SITE_URL}/meine-inserate.html" style="display:inline-block;padding:14px 28px;color:#ffffff;font-size:15px;font-weight:700;text-decoration:none">Meine Inserate &rarr;</a></td></tr></table>` + fuss),
    };
  }
  if (art === "rechnung_angepasst") {
    return {
      subject: `Angepasste Rechnung ${d.neuNummer} von ODOJ`,
      html: baseTemplate(kopf("Rechnung angepasst", gruss)
        + p(`wir haben die Rechnung <strong style="color:#0f1f3d">${esc(d.altNummer)}</strong> storniert und angepasst. Die neue Rechnung <strong style="color:#0f1f3d">${esc(d.neuNummer)}</strong> über <strong style="color:#0f1f3d">€ ${fmt(d.betrag)}</strong> findest du im Anhang.`)
        + p(`Bitte überweise nur den Betrag der neuen Rechnung und gib die neue Rechnungsnummer als Verwendungszweck an.`) + fuss),
    };
  }
  if (art === "rechnung_storniert") {
    return {
      subject: `Rechnung ${d.altNummer} wurde storniert`,
      html: baseTemplate(kopf("Rechnung storniert", gruss)
        + p(`wir haben die Rechnung <strong style="color:#0f1f3d">${esc(d.altNummer)}</strong> storniert, weil für diesen Einsatz keine Vermittlung mehr zu verrechnen ist. Es ist nichts zu bezahlen.`) + fuss),
    };
  }
  return { subject: "ODOJ", html: baseTemplate(kopf("ODOJ", gruss) + fuss) };
}

function internInfoTemplate(betreff: string, text: string): string {
  return baseTemplate(`
  <tr><td style="padding:36px 32px 28px">
    <p style="margin:0 0 6px;font-size:13px;font-weight:700;color:#E8A020;text-transform:uppercase;letter-spacing:.8px">Interne Benachrichtigung</p>
    <h2 style="margin:0 0 20px;font-size:20px;font-weight:800;color:#0f1f3d;line-height:1.3">${esc(betreff)}</h2>
    <p style="margin:0;font-size:15px;color:#444;line-height:1.7">${esc(text).split(String.fromCharCode(10)).join("<br>")}</p>
  </td></tr>`);
}

function neueRegistrierungInternTemplate(regType: string, regName: string, regEmail: string, regRefCode: string | null): string {
  const typLabel = regType === 'arbeitgeber' ? 'Arbeitgeber' : 'Jobber';
  const zeitpunkt = new Date().toLocaleString('de-AT', { timeZone: 'Europe/Vienna', dateStyle: 'medium', timeStyle: 'short' });
  return baseTemplate(`
  <tr><td style="padding:36px 32px 28px">
    <p style="margin:0 0 6px;font-size:13px;font-weight:700;color:#E8A020;text-transform:uppercase;letter-spacing:.8px">Interne Benachrichtigung</p>
    <h2 style="margin:0 0 20px;font-size:22px;font-weight:800;color:#0f1f3d;line-height:1.3">Neue Registrierung</h2>
    <ul style="margin:0;padding:0 0 0 18px;font-size:15px;color:#444;line-height:2">
      <li><strong style="color:#0f1f3d">Nutzertyp:</strong> ${esc(typLabel)}</li>
      <li><strong style="color:#0f1f3d">Name/Firma:</strong> ${esc(regName || '–')}</li>
      <li><strong style="color:#0f1f3d">E-Mail:</strong> ${esc(regEmail)}</li>
      <li><strong style="color:#0f1f3d">Registriert am:</strong> ${esc(zeitpunkt)}</li>
      <li><strong style="color:#0f1f3d">Herkunft (ref):</strong> ${esc(regRefCode || 'Direkt (kein Ref-Link)')}</li>
    </ul>
  </td></tr>`);
}

function bewerbungAngenommenDatenblattTemplate(recipientName: string, jobberName: string, jobTitel: string, datumStr: string): string {
  const greeting = recipientName ? `Hallo ${esc(recipientName)},` : "Hallo,";
  return baseTemplate(`
  <tr><td style="padding:36px 32px 28px">
    <p style="margin:0 0 6px;font-size:13px;font-weight:700;color:#E8A020;text-transform:uppercase;letter-spacing:.8px">Bewerbung angenommen</p>
    <h2 style="margin:0 0 20px;font-size:22px;font-weight:800;color:#0f1f3d;line-height:1.3">${greeting}</h2>
    <p style="margin:0 0 16px;font-size:15px;color:#444;line-height:1.7">
      die Bewerbung von <strong style="color:#0f1f3d">${esc(jobberName)}</strong> für
      <strong style="color:#0f1f3d">${esc(jobTitel)}</strong> am <strong style="color:#0f1f3d">${esc(datumStr)}</strong>
      wurde angenommen.
    </p>
    <p style="margin:0 0 16px;font-size:15px;color:#444;line-height:1.7">
      Im Anhang findest du ein PDF-Datenblatt mit allen Daten für Anmeldung, Lohnverrechnung und
      Bezahlung – du kannst es direkt an deinen Steuerberater bzw. deine Lohnverrechnung weiterleiten.
    </p>
    <div style="background:#fffbf0;border:1.5px solid #f5be5a;border-radius:10px;padding:14px 18px;margin:0 0 24px;font-size:14px;color:#7a5500;line-height:1.6">
      ⏱ Die Anmeldung muss vor Arbeitsantritt erfolgen.
    </div>
    <table cellpadding="0" cellspacing="0"><tr><td style="background:#0f1f3d;border-radius:8px">
      <a href="${SITE_URL}/meine-inserate.html" style="display:inline-block;padding:14px 28px;color:#ffffff;font-size:15px;font-weight:700;text-decoration:none">
        Zur Plattform &rarr;
      </a>
    </td></tr></table>
    <p style="margin:24px 0 0;font-size:13px;color:#aaa">Das Datenblatt kannst du jederzeit erneut unter „Meine Inserate" herunterladen.</p>
  </td></tr>`);
}

function esc(s: string): string {
  return (s || "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
}

const BRANCHEN_LABEL: Record<string, string> = { gastro: "Gastronomie", events: "Veranstaltungen & Events", hotel: "Hotellerie", einzelhandel: "Einzelhandel", handwerk: "Handwerk", sonstige: "Sonstige" };

function berechneAlter(geburtsdatum: string): number | null {
  if (!geburtsdatum) return null;
  const geb = new Date(geburtsdatum);
  if (isNaN(geb.getTime())) return null;
  const heute = new Date();
  let alter = heute.getFullYear() - geb.getFullYear();
  const nochNichtGehabt = heute.getMonth() < geb.getMonth() || (heute.getMonth() === geb.getMonth() && heute.getDate() < geb.getDate());
  if (nochNichtGehabt) alter--;
  return alter;
}

// Bewertungs-/Erfahrungs-Übersicht eines Jobbers für Arbeitgeber - bewusst
// OHNE sensible Felder (SV-Nummer, IBAN, Adresse): nur Alter + aggregierte
// Bewertungsdaten, die der Arbeitgeber auch sonst auf der Plattform sieht.
async function fetchJobberUebersicht(admin: any, jobberId: string) {
  const { data: profile } = await admin.from("Profile").select("geburtsdatum, lebenslauf_pfad, lebenslauf_dateiname").eq("user_id", jobberId).maybeSingle();
  const alter = profile?.geburtsdatum ? berechneAlter(profile.geburtsdatum) : null;

  const { data: bews } = await admin.from("bewertungen").select("sterne").eq("bewertet_id", jobberId).eq("rolle_bewerter", "arbeitgeber");
  const sterneAnzahl = bews?.length || 0;
  const sterneAvg = sterneAnzahl ? (bews!.reduce((s: number, b: any) => s + (b.sterne || 0), 0) / sterneAnzahl) : null;

  const { data: erledigt } = await admin.from("bewerbungen").select("job_id").eq("jobber_id", jobberId).eq("anwesenheit_bestaetigt", true);
  const branchenMap: Record<string, number> = {};
  const jobIds = [...new Set((erledigt || []).map((b: any) => b.job_id).filter(Boolean))];
  if (jobIds.length) {
    const { data: jobData } = await admin.from("jobs").select("branche").in("id", jobIds);
    jobData?.forEach((j: any) => { if (j.branche) branchenMap[j.branche] = (branchenMap[j.branche] || 0) + 1; });
  }

  return {
    alter, sterneAvg, sterneAnzahl, branchenMap,
    lebenslaufPfad: profile?.lebenslauf_pfad || null,
    lebenslaufDateiname: profile?.lebenslauf_dateiname || null,
  };
}

// Lädt den im Storage abgelegten Lebenslauf (falls vorhanden) und gibt ihn
// als E-Mail-Anhang zurück - damit der Arbeitgeber ihn direkt in der
// Bewerbungs-Mail sieht, ohne sich extra einloggen zu müssen.
async function fetchLebenslaufAttachment(
  admin: any, pfad: string | null, dateiname: string | null
): Promise<{ filename: string; content: string } | null> {
  if (!pfad) return null;
  const { data, error } = await admin.storage.from("lebenslaeufe").download(pfad);
  if (error || !data) return null;
  const bytes = new Uint8Array(await data.arrayBuffer());
  const filename = dateiname || pfad.split("/").pop() || "Lebenslauf";
  return { filename, content: bytesToBase64(bytes) };
}

// Lohn-/Zahlungsdaten für die automatische Zahlungshinweis-Mail (Block
// "automatische Mails zu Arbeitsbeginn/-ende") - lädt alles selbst anhand
// der bewId, der Aufrufer (anwesenheit-abwicklung) muss nur die ID kennen.
async function fetchZahlungshinweisData(admin: any, bewId: string) {
  const { data: bew } = await admin.from("bewerbungen").select("job_id, jobber_id, termin_id").eq("id", bewId).maybeSingle();
  if (!bew) return null;

  const [{ data: job }, { data: termin }, { data: jobberProfil }] = await Promise.all([
    admin.from("jobs").select("titel, tagesgehalt, stundensatz, stundenanzahl, uhrzeit_von, uhrzeit_bis, datum").eq("id", bew.job_id).maybeSingle(),
    bew.termin_id ? admin.from("job_termine").select("datum, uhrzeit_von, uhrzeit_bis, stundensatz").eq("id", bew.termin_id).maybeSingle() : Promise.resolve({ data: null }),
    admin.from("Profile").select("vorname, nachname, iban").eq("user_id", bew.jobber_id).maybeSingle(),
  ]);

  const effDatum = (termin as any)?.datum || (job as any)?.datum || "";
  // Lohn DIESES Termins: Stundensatz x Stunden (alte Inserate: Tagesgehalt)
  const lohn = berechneLohn(job as any, termin as any);

  return {
    jobTitel: (job as any)?.titel || "Tagesjob",
    datum: effDatum ? new Date(effDatum + "T00:00:00").toLocaleDateString("de-AT", { day: "2-digit", month: "2-digit", year: "numeric" }) : "",
    lohnBetrag: lohn.betrag,
    lohnRechnung: lohnRechnung(lohn),
    jobberIban: (jobberProfil as any)?.iban || "",
    jobberName: `${(jobberProfil as any)?.vorname || ""} ${(jobberProfil as any)?.nachname || ""}`.trim() || "der Jobber",
  };
}

// ── SICHERHEIT: darf dieser Aufrufer diese Mail auslösen? ────────
// Ohne diese Prüfung konnte jeder (auch ohne Anmeldung) Mails in ODOJs
// Namen an beliebige Nutzer bzw. Adressen auslösen. Jetzt gilt:
// - Plattform-Automatik (5-Minuten-Lauf): alles
// - Admins (auch im Support-Zugriff): alles außer den Automatik-Mails
// - sonst nur, wenn eine echte Beziehung zwischen Absender und Empfänger besteht.
const NUR_AUTOMATIK = new Set(["payment_request", "work_confirmed", "einsatz_erledigt_arbeitgeber", "rechnung_erstellt", "einsatz_meldung", "intern_info"]);

async function pruefeMailBerechtigung(req: Request, admin: any, b: any): Promise<string | null> {
  const NEIN = "Nicht erlaubt.";
  if (NUR_AUTOMATIK.has(b.type)) return NEIN;

  // Warteliste (ohne Anmeldung): nur direkt nach dem Eintrag dieser Adresse
  if (b.type === "waitlist") {
    if (!b.email) return "email fehlt";
    const seit = new Date(Date.now() - 15 * 60 * 1000).toISOString();
    const { data } = await admin.from("waitlist").select("id").ilike("email", String(b.email)).gte("created_at", seit).limit(1);
    return data?.length ? null : NEIN;
  }
  // Registrierungs-Info an info@odoj.at: nur für ein gerade angelegtes Konto
  if (b.type === "neue_registrierung_intern") {
    if (!b.regEmail) return "regEmail fehlt";
    const seit = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const { data } = await admin.from("Profile").select("id").ilike("email", String(b.regEmail)).gte("erstellt_am", seit).limit(1);
    return data?.length ? null : NEIN;
  }

  const nutzer = await angemeldeterNutzer(req, admin);
  if (!nutzer) return "Bitte anmelden.";
  if (ADMIN_EMAILS.includes(nutzer.email)) return null;
  const ich = nutzer.id;
  const an  = b.recipientId;
  const beziehung = async (jobber: string, ag: string, extra?: (q: any) => any) => {
    if (!jobber || !ag) return false;
    let q = admin.from("bewerbungen").select("id").eq("jobber_id", jobber).eq("arbeitgeber_id", ag);
    if (extra) q = extra(q);
    const { data } = await q.limit(1);
    return !!data?.length;
  };

  switch (b.type) {
    case "bewerbung_bestaetigt":
    case "bewerbung_zurueckgezogen_bestaetigung":
      return an === ich ? null : NEIN;
    case "neue_bewerbung_arbeitgeber":
      return (b.jobberId === ich && await beziehung(ich, an)) ? null : NEIN;
    case "bewerbung_angenommen_datenblatt": {
      if (an !== ich || !b.bewId) return NEIN;
      const { data } = await admin.from("bewerbungen").select("id").eq("id", b.bewId).eq("arbeitgeber_id", ich).maybeSingle();
      return data ? null : NEIN;
    }
    case "job_geloescht":
      return (b.jobId && await beziehung(an, ich, (q) => q.eq("job_id", b.jobId))) ? null : NEIN;
    case "stammkraft_benachrichtigung":
      return await beziehung(an, ich, (q) => q.or("anwesenheit_bestaetigt.eq.true,status.eq.abgeschlossen")) ? null : NEIN;
    case "bewerbung_storniert":
      return await beziehung(ich, an) ? null : NEIN;
    case "new_message":
      return (await beziehung(ich, an) || await beziehung(an, ich)) ? null : NEIN;
    default:
      return NEIN;
  }
}

// ── MAIN ─────────────────────────────────────────────────────────

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });

  try {
    const {
      type, recipientId, senderName, jobTitel, bewId, firmenname, jobberName, email,
      datum, lohnBetrag, jobberIban, gebuehr, odojIban, odojKontoinhaber, rechnungsnummer, betrag,
      terminInfo, regType, regName, regEmail, regRefCode, invoiceId, grund, warAngenommen, jobberId, jobberIds, jobId, bewIds, korrektur, art, daten, betreff, text
    } = await req.json();

    const admin = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    if (!(await istServiceAufruf(req))) {
      const fehler = await pruefeMailBerechtigung(req, admin, { type, recipientId, email, regEmail, jobberId, jobId, bewId });
      if (fehler) return new Response(JSON.stringify({ error: fehler }), { status: 403, headers: cors });
    }

    // Warteliste: kein recipientId nötig, E-Mail direkt
    if (type === 'waitlist') {
      if (!email) return new Response(JSON.stringify({ error: "email fehlt" }), { status: 400, headers: cors });
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { "Authorization": `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          from: FROM,
          to: email,
          subject: withTestPrefix("Du bist auf der ODOJ-Warteliste! 🎉"),
          html: waitlistTemplate(email),
        }),
      });
      const resBody = await res.json();
      if (!res.ok) throw new Error(resBody?.message || "Resend-Fehler");
      return new Response(JSON.stringify({ ok: true, id: resBody.id }), {
        headers: { ...cors, "Content-Type": "application/json" },
      });
    }

    // Interne Registrierungs-Benachrichtigung ans ODOJ-Team: fixe Zieladresse,
    // kein recipientId nötig (info@odoj.at ist kein Supabase-Auth-Nutzer).
    if (type === 'neue_registrierung_intern') {
      if (!regEmail) return new Response(JSON.stringify({ error: "regEmail fehlt" }), { status: 400, headers: cors });
      const typLabel = regType === 'arbeitgeber' ? 'Arbeitgeber' : 'Jobber';
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { "Authorization": `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          from: FROM,
          to: "info@odoj.at",
          subject: withTestPrefix(`Neue Registrierung: ${typLabel} – ${regName || regEmail}`),
          html: neueRegistrierungInternTemplate(regType, regName, regEmail, regRefCode),
        }),
      });
      const resBody = await res.json();
      if (!res.ok) throw new Error(resBody?.message || "Resend-Fehler");
      return new Response(JSON.stringify({ ok: true, id: resBody.id }), {
        headers: { ...cors, "Content-Type": "application/json" },
      });
    }

    // Interne Info an info@odoj.at (nur Plattform): z. B. "Nutzer sollte gesperrt werden"
    if (type === 'intern_info') {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { "Authorization": `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({ from: FROM, to: "info@odoj.at", subject: withTestPrefix(String(betreff || "Interne Info")), html: internInfoTemplate(String(betreff || ""), String(text || "")) }),
      });
      const resBody = await res.json();
      if (!res.ok) throw new Error(resBody?.message || "Resend-Fehler");
      return new Response(JSON.stringify({ ok: true, id: resBody.id }), { headers: { ...cors, "Content-Type": "application/json" } });
    }

    if (!recipientId) return new Response(JSON.stringify({ error: "recipientId fehlt" }), { status: 400, headers: cors });

    // Empfänger-E-Mail über Admin-API holen (sicher serverseitig)
    const { data: { user }, error: userErr } = await admin.auth.admin.getUserById(recipientId);
    if (userErr || !user?.email) return new Response(JSON.stringify({ error: "Benutzer nicht gefunden" }), { status: 404, headers: cors });

    // Empfänger-Name aus Profile holen
    const { data: profile } = await admin.from("Profile").select("vorname, nachname").eq("user_id", recipientId).single();
    const recipientName = profile ? `${profile.vorname || ""} ${profile.nachname || ""}`.trim() : "";

    let subject = "";
    let html = "";
    let attachments: Array<{ filename: string; content: string }> | undefined;
    let bcc: string[] | undefined;

    if (type === "bewerbung_angenommen_datenblatt") {
      if (!bewId) return new Response(JSON.stringify({ error: "bewId fehlt" }), { status: 400, headers: cors });
      const result = await fetchDatenblattData(admin, bewId);
      if (!result) return new Response(JSON.stringify({ error: "Bewerbung nicht gefunden" }), { status: 404, headers: cors });
      const jobberName = `${result.data.jobber.vorname || ""} ${result.data.jobber.nachname || ""}`.trim() || "Ein Jobber";
      const jobTitelStr = result.data.job.titel || "einen Einsatz";
      const datumStr = result.data.einsatzDatum
        ? new Date(result.data.einsatzDatum + "T00:00:00").toLocaleDateString("de-AT", { day: "2-digit", month: "2-digit", year: "numeric" })
        : "unbekanntes Datum";
      subject = `Bewerbung angenommen: ${jobberName} – ${jobTitelStr} am ${datumStr}`;
      html = bewerbungAngenommenDatenblattTemplate(recipientName, jobberName, jobTitelStr, datumStr);
      const { bytes, filename } = await buildDatenblattPdf(result.data);
      attachments = [{ filename, content: bytesToBase64(bytes) }];
    } else if (type === "rechnung_erstellt") {
      if (!invoiceId) return new Response(JSON.stringify({ error: "invoiceId fehlt" }), { status: 400, headers: cors });
      const result = await fetchRechnungData(admin, invoiceId);
      if (!result) return new Response(JSON.stringify({ error: "Rechnung nicht gefunden" }), { status: 404, headers: cors });
      subject = korrektur ? `Korrigierte Rechnung ${result.data.invoiceNumber} von ODOJ` : `Deine Rechnung ${result.data.invoiceNumber} von ODOJ`;
      html = rechnungErstelltTemplate(recipientName, result.data.invoiceNumber, result.data.job.titel || "", result.data.amount, result.data.anzahlPersonen, result.data.einsatzdatum, !!korrektur,
        result.jobId ? `${SITE_URL}/einsatz-pruefen.html?job=${result.jobId}${result.terminId ? "&termin=" + result.terminId : ""}` : null);
      const safeInvName = result.data.invoiceNumber.replace(/[^a-zA-Z0-9-]/g, "") || "Rechnung";
      const rechnungFilename = `Rechnung-${safeInvName}.pdf`;
      // B3: die im Storage abgelegte, unveränderliche Kopie als Anhang
      // verwenden statt unabhängig neu zu erzeugen (eine Quelle der Wahrheit).
      let rechnungBytes: Uint8Array | null = null;
      if (result.pdfPfad) {
        const { data: stored } = await admin.storage.from("rechnungen").download(result.pdfPfad);
        if (stored) rechnungBytes = new Uint8Array(await stored.arrayBuffer());
      }
      if (!rechnungBytes) rechnungBytes = (await buildRechnungPdf(result.data)).bytes;
      attachments = [{ filename: rechnungFilename, content: bytesToBase64(rechnungBytes) }];
      // B3: jede Rechnungsmail geht zusätzlich als BCC an info@odoj.at.
      bcc = ["info@odoj.at"];
    } else if (type === "einsatz_meldung") {
      const dd = (daten && typeof daten === "object") ? daten : {};
      const m = einsatzMeldungMail(String(art || ""), recipientName, dd);
      subject = m.subject;
      html = m.html;
      if (art === "rechnung_angepasst") {
        if (!dd.invoiceId) return new Response(JSON.stringify({ error: "invoiceId fehlt" }), { status: 400, headers: cors });
        const rr = await fetchRechnungData(admin, dd.invoiceId);
        if (!rr) return new Response(JSON.stringify({ error: "Rechnung nicht gefunden" }), { status: 404, headers: cors });
        let pdfBytes: Uint8Array | null = null;
        if (rr.pdfPfad) {
          const { data: stored } = await admin.storage.from("rechnungen").download(rr.pdfPfad);
          if (stored) pdfBytes = new Uint8Array(await stored.arrayBuffer());
        }
        if (!pdfBytes) pdfBytes = (await buildRechnungPdf(rr.data)).bytes;
        const nm = rr.data.invoiceNumber.replace(/[^a-zA-Z0-9-]/g, "") || "Rechnung";
        attachments = [{ filename: `Rechnung-${nm}.pdf`, content: bytesToBase64(pdfBytes) }];
      }
      if (art === "rechnung_angepasst" || art === "rechnung_storniert") bcc = ["info@odoj.at"];
    } else if (type === "new_message") {
      subject = `💬 Neue Nachricht von ${senderName} – ODOJ`;
      html = newMessageTemplate(recipientName, senderName || "", jobTitel || "", bewId || "");
    } else if (type === "work_confirmed") {
      subject = `✅ Einsatz abgeschlossen – Wie war es mit ${firmenname || "deinem Einsatz"}?`;
      html = workConfirmedTemplate(recipientName, firmenname || "", jobTitel || "", bewId || "");
    } else if (type === "bewerbung_bestaetigt") {
      subject = `Deine Bewerbung wurde erfolgreich übermittelt ✓`;
      html = bewerbungBestaetigtTemplate(recipientName, jobTitel || "", terminInfo || "");
    } else if (type === "neue_bewerbung_arbeitgeber") {
      subject = `Neue Bewerbung für deinen Job: ${jobTitel || ""}`;
      const uebersicht = jobberId ? await fetchJobberUebersicht(admin, jobberId) : null;
      html = neueBewerbungArbeitgeberTemplate(recipientName, jobberName || "Ein Jobber", jobTitel || "", terminInfo || "", uebersicht);
      if (uebersicht?.lebenslaufPfad) {
        // Anhang ist nur Zusatz - schlägt er fehl, geht die Mail trotzdem raus.
        const lebenslaufAnhang = await fetchLebenslaufAttachment(admin, uebersicht.lebenslaufPfad, uebersicht.lebenslaufDateiname)
          .catch((e: any) => { console.error("Lebenslauf-Anhang fehlgeschlagen:", e?.message || e); return null; });
        if (lebenslaufAnhang) attachments = [lebenslaufAnhang];
      }
    } else if (type === "payment_request") {
      // Korrektur "Rechnung getrennt": EIN Zahlungshinweis pro Termin, mit
      // allen angenommenen Jobbern dieses Termins - keine Rechnung mehr in
      // dieser Mail (läuft jetzt als eigene "rechnung_erstellt"-Mail).
      const idList: string[] = Array.isArray(bewIds) && bewIds.length ? bewIds : (bewId ? [bewId] : []);
      if (!idList.length) return new Response(JSON.stringify({ error: "bewIds fehlt" }), { status: 400, headers: cors });

      const alleDaten = await Promise.all(idList.map((id: string) => fetchZahlungshinweisData(admin, id)));
      const jobberListe = idList
        .map((id: string, i: number) => alleDaten[i] ? { name: alleDaten[i]!.jobberName, betrag: alleDaten[i]!.lohnBetrag, rechnung: alleDaten[i]!.lohnRechnung, iban: alleDaten[i]!.jobberIban, bewId: id } : null)
        .filter((j): j is ZahlungshinweisJobber => j !== null);
      if (!jobberListe.length) return new Response(JSON.stringify({ error: "Keine Bewerbung gefunden" }), { status: 404, headers: cors });

      const erste = alleDaten.find((d) => d !== null)!;
      subject = `Zahlungshinweis – ${erste.jobTitel}`;
      html = paymentRequestTemplate(recipientName, erste.jobTitel, erste.datum, jobberListe);
    } else if (type === "einsatz_erledigt_arbeitgeber") {
      const idListe: string[] = Array.isArray(jobberIds) && jobberIds.length ? jobberIds : (jobberId ? [jobberId] : []);
      const jobberNamen: string[] = [];
      for (const id of idListe) {
        const { data: jp } = await admin.from("Profile").select("vorname, nachname").eq("user_id", id).maybeSingle();
        const n = `${jp?.vorname || ""} ${jp?.nachname || ""}`.trim();
        if (n) jobberNamen.push(n);
      }
      if (!jobberNamen.length) jobberNamen.push("den Jobber");
      subject = jobberNamen.length > 1
        ? `Einsatz beendet – bitte Ihre Jobber bewerten (${jobTitel || "Tagesjob"})`
        : `Einsatz beendet – bitte ${jobberNamen[0]} bewerten`;
      html = einsatzErledigtArbeitgeberTemplate(recipientName, jobTitel || "Tagesjob", jobId || "", bewId || "", jobberNamen);
    } else if (type === "bewerbung_storniert") {
      subject = warAngenommen
        ? `Stornierung: ${jobberName || "Ein Jobber"} – ${jobTitel || ""}`
        : `Bewerbung zurückgezogen: ${jobberName || "Ein Jobber"} – ${jobTitel || ""}`;
      html = bewerbungStorniertTemplate(recipientName, jobberName || "Ein Jobber", jobTitel || "", datum || "", grund || "kein Grund angegeben", !!warAngenommen);
    } else if (type === "bewerbung_zurueckgezogen_bestaetigung") {
      subject = `Zurückziehen erfolgreich: ${jobTitel || ""}`;
      html = bewerbungZurueckgezogenBestaetigungTemplate(recipientName, jobTitel || "", datum || "");
    } else if (type === "job_geloescht") {
      subject = `Inserat gelöscht: ${jobTitel || "Tagesjob"}`;
      html = jobGeloeschtTemplate(recipientName, jobTitel || "", datum || "", grund || "kein Grund angegeben");
    } else if (type === "stammkraft_benachrichtigung") {
      subject = `${firmenname || "Ein Arbeitgeber"} hat dich als Stammkraft ausgewählt ⭐`;
      html = stammkraftBenachrichtigungTemplate(recipientName, firmenname || "Ein Arbeitgeber", jobTitel || "");
    } else {
      return new Response(JSON.stringify({ error: "Unbekannter type" }), { status: 400, headers: cors });
    }

    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { "Authorization": `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: FROM, to: user.email, subject: withTestPrefix(subject), html, ...(attachments ? { attachments } : {}), ...(bcc ? { bcc } : {}) }),
    });

    const resBody = await res.json();
    if (!res.ok) throw new Error(resBody?.message || "Resend-Fehler");

    return new Response(JSON.stringify({ ok: true, id: resBody.id }), {
      headers: { ...cors, "Content-Type": "application/json" },
    });

  } catch (err) {
    console.error("send-email error:", err);
    return new Response(JSON.stringify({ error: String(err) }), { status: 500, headers: cors });
  }
});
