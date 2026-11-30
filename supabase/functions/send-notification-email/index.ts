import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2"
import { istServiceAufruf } from "../_shared/aufrufer.ts"
import { einsatzTerminLaden, icsErstellen, icsAlsAnhang, googleKalenderLink, datumLang } from "../_shared/kalender.ts"

const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY")!
// Korrektur 3: Das Secret FROM_EMAIL enthält bereits die komplette
// "Name <adresse>"-Form (so verwenden es send-email/check-geringfuegigkeit
// auch direkt als "from"). Diese Funktion hat zusätzlich noch einen eigenen
// Anzeigenamen davor gesetzt ("${FROM_NAME} <${FROM_EMAIL}>") - dadurch wurde
// die Adresse doppelt verschachtelt und von Resend mit "non-ASCII characters"
// abgelehnt (der verschachtelte Halbgeviertstrich landete im Adress-Teil).
// Das war die Ursache dafür, dass JEDE E-Mail über diese Funktion (u.a.
// "Bewerbung angenommen") fehlschlug, unbemerkt durch die leeren catch-
// Blöcke im Frontend. Fix: FROM_EMAIL direkt verwenden, nicht erneut wrappen.
const FROM_EMAIL = Deno.env.get("FROM_EMAIL") || "ODOJ - One Day One Job <info@odoj.at>"
const SITE_URL = Deno.env.get("SITE_URL") || "https://odoj.at"

serve(async (req) => {
  const corsHeaders = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  }

  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders })
  }

  // Sicherheit: nur der Datenbank-Trigger (Plattform-Schlüssel) darf diese
  // Funktion aufrufen - sonst könnte jeder beliebige "Neue Nachricht"-Mails
  // mit eigenem Text an beliebige Nutzer verschicken.
  if (!(await istServiceAufruf(req))) {
    return new Response(JSON.stringify({ error: "Nicht erlaubt." }), {
      status: 403,
      headers: { ...corsHeaders, "Content-Type": "application/json" }
    })
  }

  try {
    const body = await req.json()
    const record = body.record

    if (!record) {
      return new Response(JSON.stringify({ error: "No record found" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" }
      })
    }

    // Korrektur 5: Diese Funktion wird PRO Chat-Nachricht automatisch per
    // Datenbank-Trigger aufgerufen (webhook_trigger.sql, notify_new_nachricht)
    // und sendet eine generische "Du hast eine neue Nachricht!"-Mail - auch
    // für Systemnachrichten, für die es bereits eine eigene, hübschere Mail
    // gibt (z.B. "Neue Bewerbung" via send-email, oder die Bewertungs-
    // Aufforderung). Für genau diese Fälle bewusst KEINE zweite Mail senden.
    const text = record.nachricht || ""
    const SKIP_PREFIXES = ["📋 Neue Bewerbung", "Einsatz erfolgreich abgeschlossen!", "[BEW_REQ:"]
    if (SKIP_PREFIXES.some((p) => text.startsWith(p))) {
      return new Response(JSON.stringify({ skipped: true, reason: "Bereits per eigener Mail abgedeckt." }), {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" }
      })
    }

    const supabaseClient = createClient(
      Deno.env.get("SUPABASE_URL") ?? "",
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? ""
    )

    // Empfänger E-Mail laden
    const { data: userData, error: userError } = await supabaseClient.auth.admin.getUserById(record.empfaenger_id)
    if (userError || !userData?.user?.email) {
      return new Response(JSON.stringify({ error: "User not found" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" }
      })
    }

    const empfaengerEmail = userData.user.email

    // Sender Name aus Profile Tabelle laden
    const { data: senderProfile } = await supabaseClient
      .from("Profile")
      .select("vorname, nachname, firmenname, rolle")
      .eq("user_id", record.sender_id)
      .single()

    let senderName = "Jemand"
    if (senderProfile) {
      if (senderProfile.rolle === "arbeitgeber") {
        senderName = senderProfile.firmenname || "Ein Arbeitgeber"
      } else {
        senderName = `${senderProfile.vorname || ""} ${senderProfile.nachname || ""}`.trim() || "Ein Jobber"
      }
    }

    // Nachricht kürzen für Preview - Stornierungen komplett (inkl. Grund),
    // HTML-sicher und mit Zeilenumbrüchen.
    const istStorno = text.startsWith("❌ Einsatz storniert")
    const istPlatzFrei = text.startsWith("🔔 Wieder ein Platz frei")
    const istPlatzVergeben = text.startsWith("Vielen Dank für deine Bewerbung") && text.includes("alle Plätze vergeben")
    const escHtml = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    const nachrichtPreview = (istStorno || istPlatzFrei || istPlatzVergeben)
      ? escHtml(text).split("\n").join("<br>")
      : record.nachricht
        ? record.nachricht.substring(0, 200) + (record.nachricht.length > 200 ? "..." : "")
        : ""

    // Betreff: bevorzugt über den expliziten subjectHint vom Aufrufer (robust
    // gegen spätere Textänderungen der Chat-Nachricht), sonst Fallback auf
    // Text-Erkennung (gleiche Erkennung wie im Chat-Frontend, für ältere
    // Aufrufstellen ohne subjectHint).
    const SUBJECT_HINTS: Record<string, string> = {
      bewerbung_angenommen: "Deine Bewerbung wurde angenommen! 🎉",
      bewerbung_nicht_beruecksichtigt: "Update zu deiner Bewerbung",
      vertrag_bestaetigt: "Der Dienstvertrag wurde akzeptiert",
    }
    let subject = `Neue Nachricht von ${senderName} auf ODOJ`
    if (body.subjectHint && SUBJECT_HINTS[body.subjectHint]) {
      subject = SUBJECT_HINTS[body.subjectHint]
    } else if (text.startsWith("Herzlichen Glückwunsch! Deine Bewerbung")) {
      subject = "Deine Bewerbung wurde angenommen! 🎉"
    } else if (text.startsWith("Vielen Dank für deine Bewerbung")) {
      subject = "Update zu deiner Bewerbung"
    } else if (istStorno) {
      subject = "Dein Einsatz wurde storniert"
    } else if (istPlatzFrei) {
      subject = "Wieder ein Platz frei – deine Bewerbung ist wieder offen"
    } else if (text.startsWith("✅ Vertragsbestätigung")) {
      subject = "Der Dienstvertrag wurde akzeptiert"
    }

    // Deep-Link zur konkreten Bewerbung/Konversation statt nur zum
    // allgemeinen Nachrichtenbereich, falls bewerbung_id vorhanden ist.
    const chatLink = record.bewerbung_id
      ? `${SITE_URL}/chat.html?bew=${record.bewerbung_id}`
      : `${SITE_URL}/chat.html`

    // Kalender: bei "Bewerbung angenommen" Eintrag zum Hinzufügen (.ics +
    // Google-Link), bei "Einsatz storniert" eine .ics, die ihn wieder entfernt.
    const istAngenommen = body.subjectHint === "bewerbung_angenommen" || text.startsWith("Herzlichen Glückwunsch! Deine Bewerbung")
    let kalenderHtml = ""
    let attachments: Array<{ filename: string; content: string }> | undefined
    if (record.bewerbung_id && (istAngenommen || istStorno)) {
      try {
        const t = await einsatzTerminLaden(supabaseClient, record.bewerbung_id)
        if (t) {
          attachments = [icsAlsAnhang(icsErstellen(t, istStorno), istStorno)]
          const wann = `${datumLang(t.datum)}, ${t.von}–${t.bis} Uhr`
          kalenderHtml = istStorno
            ? `
            <div style="background:#FDE8E8;border-radius:10px;padding:18px 20px;margin-bottom:24px;">
              <p style="font-size:14px;font-weight:700;color:#c0392b;margin:0 0 6px 0;">📅 Termin aus dem Kalender entfernen</p>
              <p style="font-size:14px;color:#3A5070;margin:0;line-height:1.6;">${wann}<br>Hast du den Einsatz in deinem Kalender eingetragen? Öffne den Anhang <strong>„ODOJ-Einsatz-abgesagt.ics“</strong>, dann wird er dort als abgesagt markiert bzw. entfernt.</p>
            </div>`
            : `
            <div style="background:#E6F5EE;border-radius:10px;padding:18px 20px;margin-bottom:24px;">
              <p style="font-size:14px;font-weight:700;color:#1A7A50;margin:0 0 8px 0;">📅 Dein Einsatz</p>
              <p style="font-size:14px;color:#3A5070;margin:0 0 14px 0;line-height:1.6;">
                <strong style="color:#0B1F3A;">${t.titel}</strong>${t.firma ? " bei " + t.firma : ""}<br>
                ${wann}${t.ort ? "<br>" + t.ort : ""}${t.lohn ? "<br>Lohn für diesen Tag: " + t.lohn : ""}
              </p>
              <a href="${googleKalenderLink(t)}" style="display:inline-block;background:#1A7A50;color:#ffffff;font-size:14px;font-weight:700;padding:11px 20px;border-radius:8px;text-decoration:none;">Zu Google Kalender hinzufügen</a>
              <p style="font-size:12px;color:#5B6B80;margin:12px 0 0 0;line-height:1.5;">iPhone, Outlook &amp; andere Kalender: Öffne den Anhang <strong>„ODOJ-Einsatz.ics“</strong> – der Termin wird mit Erinnerung einen Tag vorher übernommen.</p>
            </div>`
        }
      } catch (e) {
        console.error("Kalender-Eintrag fehlgeschlagen:", e)
      }
    }

    // E-Mail HTML Template
    const htmlContent = `
<!DOCTYPE html>
<html lang="de">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Neue Nachricht auf ODOJ</title>
</head>
<body style="margin:0;padding:0;background:#F4F7FB;font-family:'Arial',sans-serif;">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#F4F7FB;padding:40px 20px;">
  <tr>
    <td align="center">
      <table width="600" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:16px;overflow:hidden;box-shadow:0 4px 24px rgba(11,31,58,0.10);">

        <!-- HEADER -->
        <tr>
          <td style="background:#0B1F3A;padding:32px 40px;text-align:center;">
            <div style="font-size:28px;font-weight:800;color:#ffffff;letter-spacing:-1px;">
              O<span style="color:#E8A020;">D</span>O<span style="color:#E8A020;">J</span>
            </div>
            <div style="font-size:13px;color:rgba(255,255,255,0.5);margin-top:4px;">One Day One Job</div>
          </td>
        </tr>

        <!-- BODY -->
        <tr>
          <td style="padding:40px;">
            <h1 style="font-size:22px;font-weight:700;color:#0B1F3A;margin:0 0 8px 0;">
              Du hast eine neue Nachricht! 💬
            </h1>
            <p style="font-size:15px;color:#7A8FA8;margin:0 0 28px 0;">
              <strong style="color:#0B1F3A;">${senderName}</strong> hat dir eine Nachricht geschickt.
            </p>

            <!-- Nachricht Preview Box -->
            <div style="background:#F4F7FB;border-left:4px solid #E8A020;border-radius:8px;padding:20px;margin-bottom:28px;">
              <p style="font-size:14px;color:#3A5070;margin:0;line-height:1.6;">
                ${nachrichtPreview}
              </p>
            </div>
${kalenderHtml}

            <!-- CTA Button -->
            <div style="text-align:center;margin-bottom:28px;">
              <a href="${chatLink}"
                 style="display:inline-block;background:#E8A020;color:#0B1F3A;font-size:15px;font-weight:700;padding:14px 32px;border-radius:8px;text-decoration:none;">
                Nachricht lesen →
              </a>
            </div>

            <p style="font-size:13px;color:#7A8FA8;text-align:center;margin:0;">
              Du erhältst diese E-Mail weil du auf ODOJ registriert bist.
            </p>
          </td>
        </tr>

        <!-- FOOTER -->
        <tr>
          <td style="background:#F4F7FB;padding:20px 40px;text-align:center;border-top:1px solid #E8EDF5;">
            <p style="font-size:12px;color:#8A9AB5;margin:0;">
              © 2026 ODOJ – One Day One Job |
              <a href="${SITE_URL}/datenschutz.html" style="color:#8A9AB5;">Datenschutz</a> |
              <a href="${SITE_URL}/impressum.html" style="color:#8A9AB5;">Impressum</a>
            </p>
          </td>
        </tr>

      </table>
    </td>
  </tr>
</table>
</body>
</html>`

    // E-Mail über Resend senden
    const resendResponse = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${RESEND_API_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        from: FROM_EMAIL,
        to: [empfaengerEmail],
        subject,
        html: htmlContent,
        ...(attachments ? { attachments } : {})
      })
    })

    const resendData = await resendResponse.json()

    if (!resendResponse.ok) {
      console.error("Resend error:", resendData)
      return new Response(JSON.stringify({ error: resendData }), {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" }
      })
    }

    return new Response(JSON.stringify({ success: true, data: resendData }), {
      status: 200,
      headers: { ...corsHeaders, "Content-Type": "application/json" }
    })

  } catch (error) {
    console.error("Error:", error)
    return new Response(JSON.stringify({ error: error.message }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" }
    })
  }
})
