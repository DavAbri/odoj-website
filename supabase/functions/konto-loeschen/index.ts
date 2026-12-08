// Konto selbst löschen (08.12.2026) - Pflicht für App Store / Play Store.
// Das Konto wird anonymisiert: persönliche Daten, Dateien, Geräte-Tokens und Chat-Texte
// werden entfernt, das Login-Konto wird unbrauchbar gemacht. Rechnungen bleiben
// (gesetzliche Aufbewahrung) - ohne Namen. Aufruf nur mit dem eigenen Anmelde-Token.
import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { ADMIN_EMAILS, angemeldeterNutzer } from "../_shared/aufrufer.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const BUCKET = "lebenslaeufe";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
function json(body: unknown, status: number) {
  return new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });
}

// Alle Dateien unter <userId>/ (auch Unterordner) einsammeln
async function dateienUnter(admin: any, prefix: string, tiefe = 0): Promise<string[]> {
  const { data } = await admin.storage.from(BUCKET).list(prefix, { limit: 1000 });
  const out: string[] = [];
  for (const e of data || []) {
    const pfad = `${prefix}/${e.name}`;
    if (e.id) out.push(pfad);
    else if (tiefe < 3) out.push(...await dateienUnter(admin, pfad, tiefe + 1));
  }
  return out;
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
    const nutzer = await angemeldeterNutzer(req, admin);
    if (!nutzer) return json({ error: "Bitte melde dich an." }, 401);
    if (ADMIN_EMAILS.includes(nutzer.email)) return json({ error: "Admin-Konten können hier nicht gelöscht werden." }, 400);

    const b = await req.json().catch(() => ({}));
    if (b?.bestaetigung !== "LÖSCHEN") return json({ error: "Bitte bestätige das Löschen." }, 400);

    const { data: hindernisse, error: hErr } = await admin.rpc("konto_loeschen_hindernisse", { p_user_id: nutzer.id });
    if (hErr) return json({ error: hErr.message }, 400);
    if ((hindernisse || []).length > 0) return json({ error: (hindernisse as string[]).join(" "), hindernisse }, 409);

    const { data: res, error } = await admin.rpc("konto_anonymisieren", { p_user_id: nutzer.id });
    if (error || !res) return json({ error: error?.message || "Löschen nicht möglich." }, 400);

    // Dateien im Storage entfernen
    const pfade = new Set<string>([...(res.pfade || []), ...(await dateienUnter(admin, nutzer.id))]);
    if (pfade.size) await admin.storage.from(BUCKET).remove([...pfade]);

    // Login-Konto unbrauchbar machen (E-Mail wird frei, Anmeldung nicht mehr möglich)
    const { error: uErr } = await admin.auth.admin.updateUserById(nutzer.id, {
      email: `geloescht-${nutzer.id}@geloescht.odoj.at`,
      password: crypto.randomUUID() + crypto.randomUUID(),
      email_confirm: true,
      phone: null,
      user_metadata: {},
      app_metadata: { geloescht: true },
      ban_duration: "876000h",
    });
    if (uErr) return json({ error: "Teilweise gelöscht: " + uErr.message }, 500);

    return json({ success: true, zurueckgezogen: res.zurueckgezogen || 0 }, 200);
  } catch (e) {
    return json({ error: (e as Error).message }, 500);
  }
});
