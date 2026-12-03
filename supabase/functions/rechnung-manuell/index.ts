// Händische Rechnung aus dem Admin-Bereich (03.12.2026): legt die Rechnung
// mit der nächsten fortlaufenden Rechnungsnummer an (rechnung_manuell_
// erstellen() in der Migration), legt das PDF unveränderlich im Storage ab
// und verschickt sie per Mail an den Arbeitgeber - genau wie eine
// automatische Rechnung (gleiche Mail, gleicher Anhang, BCC an info@odoj.at).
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
    const positionen = Array.isArray(b?.positionen)
      ? b.positionen.map((p: any) => ({
          beschreibung: String(p?.beschreibung || "").trim(),
          datum: p?.datum ? String(p.datum) : null,
          betrag: Number(p?.betrag),
        }))
      : [];

    const { data: invoice, error: rpcErr } = await admin.rpc("rechnung_manuell_erstellen", {
      p_arbeitgeber_id: b?.arbeitgeberId || null,
      p_titel: b?.titel || "",
      p_issued_at: b?.issuedAt || null,
      p_due_at: b?.dueAt || null,
      p_firmenname: b?.firmenname || "",
      p_adresse: b?.adresse || "",
      p_plz: b?.plz || "",
      p_ort: b?.ort || "",
      p_positionen: positionen,
    }).single();

    if (rpcErr || !invoice) {
      return json({ error: rpcErr?.message || "Rechnung konnte nicht angelegt werden." }, 400);
    }
    const inv = invoice as any;

    // PDF unveränderlich ablegen, dann wie bei der automatischen Rechnung verschicken.
    await persistRechnungPdf(admin, inv.id).catch((e: any) => console.error("persistRechnungPdf fehlgeschlagen:", e?.message || e));

    const mailRes = await fetch(`${SUPABASE_URL}/functions/v1/send-email`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${SERVICE_ROLE_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ type: "rechnung_erstellt", recipientId: inv.arbeitgeber_id, invoiceId: inv.id }),
    });
    const mailOk = mailRes.ok;
    if (!mailOk) console.error("send-email fehlgeschlagen:", await mailRes.text());

    return json({ invoiceId: inv.id, invoiceNumber: inv.invoice_number, amount: inv.amount, mailGesendet: mailOk }, 200);
  } catch (error) {
    console.error("rechnung-manuell error:", (error as any)?.message || String(error));
    return json({ error: "Interner Fehler." }, 500);
  }
});
