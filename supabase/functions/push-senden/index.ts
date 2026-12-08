// Push-Nachrichten an App-Geräte senden (FCM HTTP v1) - 08.12.2026
// Aufruf nur serverseitig: entweder mit Plattform-Schlüssel (Service) oder mit dem
// Geheimnis aus der Datenbank (Header x-odoj-push-secret, kommt von den DB-Auslösern).
// Der Firebase-Dienstkonto-Schlüssel liegt NUR als Supabase-Secret FCM_SERVICE_ACCOUNT (JSON).
import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { istServiceAufruf } from "../_shared/aufrufer.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

// Welche Art gehört zu welcher Einstellung (Spalte in push_einstellungen) + Standardwert
const ARTEN: Record<string, { spalte: string; standard: boolean }> = {
  bewerbung_status: { spalte: "bewerbung_status", standard: true },
  erinnerung: { spalte: "erinnerung", standard: true },
  neue_jobs: { spalte: "neue_jobs", standard: false },
  neue_bewerbung: { spalte: "neue_bewerbung", standard: true },
  abmeldung: { spalte: "abmeldung", standard: true },
  verwarnung: { spalte: "verwarnung", standard: true },
  test: { spalte: "", standard: true },
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function b64url(data: ArrayBuffer | string): string {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
  let s = ""; bytes.forEach((b) => (s += String.fromCharCode(b)));
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

let tokenCache: { token: string; bis: number } | null = null;
async function fcmZugriffstoken(sa: any): Promise<string> {
  if (tokenCache && tokenCache.bis > Date.now() + 60_000) return tokenCache.token;
  const jetzt = Math.floor(Date.now() / 1000);
  const kopf = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const inhalt = b64url(JSON.stringify({
    iss: sa.client_email, scope: "https://www.googleapis.com/auth/firebase.messaging",
    aud: "https://oauth2.googleapis.com/token", iat: jetzt, exp: jetzt + 3600,
  }));
  const pem = String(sa.private_key).replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(`${kopf}.${inhalt}`));
  const jwt = `${kopf}.${inhalt}.${b64url(sig)}`;
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: jwt }),
  });
  const j = await r.json();
  if (!j.access_token) throw new Error("FCM-Anmeldung fehlgeschlagen: " + JSON.stringify(j));
  tokenCache = { token: j.access_token, bis: Date.now() + (j.expires_in || 3600) * 1000 };
  return j.access_token;
}

serve(async (req) => {
  if (req.method !== "POST") return json({ error: "POST erwartet" }, 405);
  try {
    const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, { auth: { autoRefreshToken: false, persistSession: false } });

    // Wer ruft auf?
    let erlaubt = await istServiceAufruf(req);
    if (!erlaubt) {
      const geheim = req.headers.get("x-odoj-push-secret") || "";
      if (geheim) {
        const { data } = await admin.from("app_geheimnisse").select("wert").eq("schluessel", "push_webhook_secret").maybeSingle();
        erlaubt = !!data?.wert && data.wert === geheim;
      }
    }
    if (!erlaubt) return json({ error: "Nicht erlaubt." }, 403);

    const saRaw = Deno.env.get("FCM_SERVICE_ACCOUNT");
    if (!saRaw) return json({ error: "FCM_SERVICE_ACCOUNT ist nicht eingerichtet." }, 500);
    const sa = JSON.parse(saRaw);

    const b = await req.json().catch(() => ({}));
    const art = ARTEN[String(b.art || "")];
    const userIds: string[] = Array.isArray(b.user_ids) ? b.user_ids.filter((x: unknown) => typeof x === "string").slice(0, 5000) : [];
    if (!art || !userIds.length || !b.titel || !b.text) return json({ error: "Eingabe unvollständig." }, 400);

    // Einstellungen beachten
    let ziele = userIds;
    if (art.spalte) {
      const { data: set } = await admin.from("push_einstellungen").select(`user_id, ${art.spalte}`).in("user_id", userIds);
      const map = new Map((set || []).map((s: any) => [s.user_id, s[art.spalte]]));
      ziele = userIds.filter((id) => (map.has(id) ? map.get(id) : art.standard) === true);
    }
    if (!ziele.length) return json({ gesendet: 0, grund: "Alle haben diese Art ausgeschaltet." });

    const { data: geraete } = await admin.from("push_geraete").select("id, token").in("user_id", ziele);
    if (!geraete?.length) return json({ gesendet: 0, grund: "Keine Geräte." });

    const zugriff = await fcmZugriffstoken(sa);
    const url = `https://fcm.googleapis.com/v1/projects/${sa.project_id}/messages:send`;
    let ok = 0; const tot: string[] = [];
    for (const g of geraete) {
      const r = await fetch(url, {
        method: "POST", headers: { Authorization: `Bearer ${zugriff}`, "Content-Type": "application/json" },
        body: JSON.stringify({ message: {
          token: g.token,
          notification: { title: String(b.titel).slice(0, 100), body: String(b.text).slice(0, 300) },
          data: { url: String(b.url || ""), art: String(b.art) },
          android: { priority: "HIGH", notification: { color: "#0D1B3E", channel_id: "odoj_default" } },
        } }),
      });
      if (r.ok) ok++;
      else {
        const e = await r.json().catch(() => ({}));
        const code = e?.error?.details?.[0]?.errorCode || e?.error?.status;
        if (["UNREGISTERED", "NOT_FOUND", "INVALID_ARGUMENT"].includes(code)) tot.push(g.id);
        else console.error("FCM-Fehler", r.status, JSON.stringify(e));
      }
    }
    if (tot.length) await admin.from("push_geraete").delete().in("id", tot);
    return json({ gesendet: ok, entfernt: tot.length });
  } catch (e) {
    console.error(e);
    return json({ error: (e as Error).message }, 500);
  }
});
