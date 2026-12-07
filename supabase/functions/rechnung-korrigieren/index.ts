// Bestehende Rechnung korrigieren (07.12.2026), z. B. wenn jemand spontan doch
// nicht gekommen ist: Anzahl Personen / Datum / Text ändern. Betrag und
// Positionen werden in rechnung_korrigieren() neu berechnet (Rechnungsnummer
// bleibt), das PDF im Storage wird überschrieben und auf Wunsch geht die
// korrigierte Rechnung erneut per Mail an den Arbeitgeber (BCC info@odoj.at).
// Nur für Admins.
import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { persistRechnungPdf } from "../_shared/rechnung.ts";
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
    const { data: invoice, error: rpcErr } = await admin.rpc("rechnung_korrigieren", {
      p_invoice_id: b?.invoiceId || null,
      p_datum: b?.datum || null,
      p_anzahl: Number.isInteger(Number(b?.anzahl)) ? Number(b.anzahl) : null,
      p_titel: String(b?.titel || "").trim() || null,
    }).single();

    if (rpcErr || !invoice) {
      return json({ error: rpcErr?.message || "Rechnung konnte nicht geändert werden." }, 400);
    }
    const inv = invoice as any;

    // PDF überschreiben (die Rechnung ist ja bewusst korrigiert worden)
    const pfad = await persistRechnungPdf(admin, inv.id, true)
      .catch((e: any) => { console.error("persistRechnungPdf fehlgeschlagen:", e?.message || e); return null; });

    let mailOk: boolean | null = null;
    if (b?.senden !== false) {
      const mailRes = await fetch(`${SUPABASE_URL}/functions/v1/send-email`, {
        method: "POST",
        headers: { "Authorization": `Bearer ${SERVICE_ROLE_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({ type: "rechnung_erstellt", recipientId: inv.arbeitgeber_id, invoiceId: inv.id, korrektur: true }),
      });
      mailOk = mailRes.ok;
      if (!mailOk) console.error("send-email fehlgeschlagen:", await mailRes.text());
    }

    return json({ invoiceId: inv.id, invoiceNumber: inv.invoice_number, amount: inv.amount, pdfErneuert: !!pfad, mailGesendet: mailOk }, 200);
  } catch (error) {
    console.error("rechnung-korrigieren error:", (error as any)?.message || String(error));
    return json({ error: "Interner Fehler." }, 500);
  }
});
