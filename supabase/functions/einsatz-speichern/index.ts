// "Einsatz prüfen" (07.12.2026): Der Arbeitgeber legt pro angenommener Person fest:
// Absolviert / Abgesagt / Nicht erschienen. Die Regeln (nur eigenes Inserat, Frist,
// Rechnung stornieren + neu, Verwarnungen) stecken in der Datenbank-Funktion
// einsatz_korrigieren() - sie läuft mit der Anmeldung des Arbeitgebers.
// Diese Funktion verschickt danach die Mails:
//  - Abgesagt            -> Mail an den Arbeitnehmer (keine Verwarnung)
//  - Nicht erschienen    -> Verwarnungs-Mail an den Arbeitnehmer
//                           ab der 2. aktiven Verwarnung zusätzlich Info an info@odoj.at
//                           (Sperre erfolgt NICHT automatisch, nur durch das ODOJ-Team)
//  - Rechnung neu        -> angepasste Rechnung als PDF an den Arbeitgeber
//  - Rechnung storniert  -> kurze Info, dass nichts zu bezahlen ist
import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { persistRechnungPdf } from "../_shared/rechnung.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
function json(body: unknown, status: number) {
  return new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });
}

const STATUS = ["absolviert", "abgesagt", "nicht_erschienen"];

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });

  try {
    const authHeader = req.headers.get("Authorization") || "";
    if (!authHeader) return json({ error: "Nicht angemeldet." }, 401);

    const b = await req.json().catch(() => ({}));
    const liste = Array.isArray(b?.aenderungen) ? b.aenderungen : [];
    if (!b?.jobId || !liste.length) return json({ error: "Eingabe unvollständig." }, 400);
    for (const x of liste) {
      if (!x?.bewerbungId || !STATUS.includes(x?.status)) return json({ error: "Ungültige Eingabe." }, 400);
    }

    // 1) Speichern mit der Anmeldung des Arbeitgebers (die Datenbank prüft alles)
    const alsNutzer = createClient(SUPABASE_URL, ANON_KEY, {
      global: { headers: { Authorization: authHeader } },
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const { data: res, error } = await alsNutzer.rpc("einsatz_korrigieren", {
      p_job_id: b.jobId,
      p_termin_id: b.terminId || null,
      p_aenderungen: liste.map((x: any) => ({ bewerbung_id: x.bewerbungId, status: x.status })),
    });
    if (error || !res) return json({ error: error?.message || "Speichern nicht möglich." }, 400);

    // 2) Mails (Fehler hier machen das Speichern nicht rückgängig)
    const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    const mailFehler: string[] = [];
    const mail = async (body: Record<string, unknown>) => {
      try {
        const r = await fetch(`${SUPABASE_URL}/functions/v1/send-email`, {
          method: "POST",
          headers: { "Authorization": `Bearer ${SERVICE_ROLE_KEY}`, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        if (!r.ok) mailFehler.push(`${body.art || body.type}: ${(await r.text()).slice(0, 200)}`);
      } catch (e) {
        mailFehler.push(`${body.art || body.type}: ${(e as any)?.message || e}`);
      }
    };

    const { data: ag } = await admin.from("Profile").select("firmenname, vorname, nachname").eq("user_id", res.arbeitgeber_id).maybeSingle();
    const betrieb = ag?.firmenname || `${ag?.vorname || ""} ${ag?.nachname || ""}`.trim() || "Der Betrieb";
    const datum = res.datum
      ? new Date(String(res.datum) + "T00:00:00").toLocaleDateString("de-AT", { day: "2-digit", month: "2-digit", year: "numeric" })
      : "";
    const basis = { jobTitel: res.titel, betrieb, datum };

    for (const a of (res.aenderungen || []) as any[]) {
      if (a.neu === "abgesagt") {
        await mail({ type: "einsatz_meldung", art: "abgesagt_jobber", recipientId: a.jobber_id, daten: basis });
      } else if (a.neu === "nicht_erschienen") {
        await mail({ type: "einsatz_meldung", art: "verwarnung_jobber", recipientId: a.jobber_id, daten: { ...basis, nr: a.verwarnung_nr || 1 } });
        if ((a.verwarnung_nr || 0) >= 2) {
          const { data: jp } = await admin.from("Profile").select("vorname, nachname, email").eq("user_id", a.jobber_id).maybeSingle();
          const name = `${jp?.vorname || ""} ${jp?.nachname || ""}`.trim() || a.jobber_id;
          await mail({
            type: "intern_info",
            betreff: `Sperre prüfen: ${name} hat ${a.verwarnung_nr} aktive Verwarnungen`,
            text: `${name} (${jp?.email || "ohne E-Mail"}) hat jetzt ${a.verwarnung_nr} aktive Verwarnungen und sollte eigentlich gesperrt werden.\n\nLetzte Meldung: nicht erschienen bei "${res.titel}" (${betrieb}) am ${datum}.\n\nBitte im Admin-Bereich unter "Einsatzmeldungen" prüfen und bei Bedarf das Konto sperren. Es wird NICHT automatisch gesperrt.`,
          });
        }
      }
    }

    const r = res.rechnung || { art: "keine" };
    if (r.art === "neu") {
      await persistRechnungPdf(admin, r.neu_id).catch((e: any) => console.error("persistRechnungPdf:", e?.message || e));
      await mail({
        type: "einsatz_meldung", art: "rechnung_angepasst", recipientId: res.arbeitgeber_id,
        daten: { altNummer: r.alt_nummer, neuNummer: r.neu_nummer, betrag: r.neu_betrag, invoiceId: r.neu_id },
      });
      if (r.alt_bezahlt) {
        await mail({ type: "intern_info", betreff: `Rechnung ${r.alt_nummer} war bezahlt und wurde ersetzt`,
          text: `Die bereits bezahlte Rechnung ${r.alt_nummer} (${betrieb}) wurde nach "Einsatz prüfen" storniert und durch ${r.neu_nummer} über € ${r.neu_betrag} ersetzt. Bitte die Zahlung ausgleichen.` });
      }
    } else if (r.art === "storno") {
      await mail({ type: "einsatz_meldung", art: "rechnung_storniert", recipientId: res.arbeitgeber_id, daten: { altNummer: r.alt_nummer } });
      if (r.alt_bezahlt) {
        await mail({ type: "intern_info", betreff: `Rechnung ${r.alt_nummer} war bezahlt und wurde storniert`,
          text: `Die bereits bezahlte Rechnung ${r.alt_nummer} (${betrieb}) wurde nach "Einsatz prüfen" storniert. Bitte die Zahlung ausgleichen.` });
      }
    } else if (r.art === "manuell_pruefen") {
      await mail({ type: "intern_info", betreff: `Rechnung ${r.alt_nummer} bitte von Hand anpassen`,
        text: `${betrieb} hat bei "${res.titel}" am ${datum} den Einsatz geändert. Die Rechnung ${r.alt_nummer} ist eine ältere Sammelrechnung und konnte nicht automatisch angepasst werden. Bitte im Admin-Bereich unter Rechnungen bearbeiten.` });
    }

    return json({ ok: true, rechnung: r, geaendert: (res.aenderungen || []).length, mailFehler }, 200);
  } catch (e) {
    console.error("einsatz-speichern error:", (e as any)?.message || String(e));
    return json({ error: "Interner Fehler." }, 500);
  }
});
