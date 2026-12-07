// Nutzer sperren / Sperre aufheben (07.12.2026) - nur für Admins.
// Die Datenbank-Funktion konto_sperren() sperrt das Konto, setzt SV-Nummer und
// E-Mail (nur als Hash) auf die Sperrliste und zieht offene/zugesagte künftige
// Bewerbungen zurück. Hier gehen danach die Mails raus:
//  - Arbeitnehmer: "Dein Konto wurde gesperrt"
//  - betroffene Arbeitgeber: "Bewerbung zurückgezogen"
import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { ADMIN_EMAILS, angemeldeterNutzer } from "../_shared/aufrufer.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
function json(body: unknown, status: number) {
  return new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    const nutzer = await angemeldeterNutzer(req, admin);
    if (!nutzer || !ADMIN_EMAILS.includes(nutzer.email)) return json({ error: "Nur für Admins." }, 403);

    const b = await req.json().catch(() => ({}));
    if (!b?.userId || typeof b?.sperren !== "boolean") return json({ error: "Eingabe unvollständig." }, 400);

    const { data: res, error } = await admin.rpc("konto_sperren", {
      p_user_id: b.userId, p_sperren: b.sperren, p_notiz: String(b?.notiz || "").trim() || null,
    });
    if (error || !res) return json({ error: error?.message || "Nicht möglich." }, 400);

    const mailFehler: string[] = [];
    const mail = async (body: Record<string, unknown>) => {
      try {
        const r = await fetch(`${SUPABASE_URL}/functions/v1/send-email`, {
          method: "POST",
          headers: { "Authorization": `Bearer ${SERVICE_ROLE_KEY}`, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        if (!r.ok) mailFehler.push((await r.text()).slice(0, 200));
      } catch (e) { mailFehler.push(String((e as any)?.message || e)); }
    };

    if (b.sperren) {
      await mail({ type: "einsatz_meldung", art: "sperre_jobber", recipientId: b.userId, daten: {} });
      for (const z of (res.zurueckgezogen || []) as any[]) {
        const datum = z.datum
          ? new Date(String(z.datum) + "T00:00:00").toLocaleDateString("de-AT", { day: "2-digit", month: "2-digit", year: "numeric" })
          : "";
        await mail({
          type: "einsatz_meldung", art: "bewerbung_zurueckgezogen_sperre", recipientId: z.arbeitgeber_id,
          daten: { jobTitel: z.titel, datum, warAngenommen: !!z.war_angenommen },
        });
      }
    }
    return json({ ok: true, gesperrt: b.sperren, zurueckgezogen: (res.zurueckgezogen || []).length, mailFehler }, 200);
  } catch (e) {
    console.error("nutzer-sperren error:", (e as any)?.message || String(e));
    return json({ error: "Interner Fehler." }, 500);
  }
});
