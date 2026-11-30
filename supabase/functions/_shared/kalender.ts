// Kalender-Eintrag für einen Einsatz (Mail "Bewerbung angenommen" bzw.
// "Einsatz storniert"): .ics-Datei (Apple, Outlook, Android, Gmail) und ein
// Google-Kalender-Link. Zeiten in Wiener Zeit; Ende vor Beginn = Folgetag.
import { berechneLohn, euro } from "./lohn.ts";

const SITE_URL = Deno.env.get("SITE_URL") || "https://odoj.at";

export interface EinsatzTermin {
  uid: string;          // stabil pro Bewerbung -> Storno entfernt genau diesen Eintrag
  titel: string;
  firma: string;
  datum: string;        // YYYY-MM-DD
  von: string;          // HH:MM
  bis: string;          // HH:MM
  ort: string;
  lohn: string;         // "105,00 €" oder ""
  chatLink: string;
}

export async function einsatzTerminLaden(admin: any, bewerbungId: string): Promise<EinsatzTermin | null> {
  const { data: bew } = await admin.from("bewerbungen").select("id, job_id, termin_id").eq("id", bewerbungId).maybeSingle();
  if (!bew) return null;
  const [{ data: job }, { data: termin }] = await Promise.all([
    admin.from("jobs").select("titel, firmenname, datum, uhrzeit_von, uhrzeit_bis, adresse, ort, stundensatz, tagesgehalt, stundenanzahl").eq("id", bew.job_id).maybeSingle(),
    bew.termin_id
      ? admin.from("job_termine").select("datum, uhrzeit_von, uhrzeit_bis, stundensatz").eq("id", bew.termin_id).maybeSingle()
      : Promise.resolve({ data: null }),
  ]);
  if (!job) return null;
  const datum = (termin as any)?.datum || (job as any).datum;
  const von = String((termin as any)?.uhrzeit_von || (job as any).uhrzeit_von || "").slice(0, 5);
  const bis = String((termin as any)?.uhrzeit_bis || (job as any).uhrzeit_bis || "").slice(0, 5);
  if (!datum || !von || !bis) return null;
  const lohn = berechneLohn(job as any, termin as any);
  return {
    uid: `einsatz-${bew.id}@odoj.at`,
    titel: (job as any).titel || "Tagesjob",
    firma: (job as any).firmenname || "",
    datum, von, bis,
    ort: [(job as any).adresse, (job as any).ort].filter(Boolean).join(", "),
    lohn: lohn.betrag ? `${euro(lohn.betrag)} €` : "",
    chatLink: `${SITE_URL}/chat.html?bew=${bew.id}`,
  };
}

function endeDatum(t: EinsatzTermin): string {
  if (t.bis > t.von) return t.datum;
  const d = new Date(t.datum + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}
const kompakt = (datum: string, zeit: string) => datum.replace(/-/g, "") + "T" + zeit.replace(":", "") + "00";

function icsText(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
}
// Zeilen nach RFC 5545 auf 75 Zeichen umbrechen
function falten(zeile: string): string {
  const teile: string[] = [];
  let rest = zeile;
  while (rest.length > 74) { teile.push(rest.slice(0, 74)); rest = " " + rest.slice(74); }
  teile.push(rest);
  return teile.join("\r\n");
}

export function einsatzTitel(t: EinsatzTermin): string {
  return `ODOJ-Einsatz: ${t.titel}${t.firma ? " – " + t.firma : ""}`;
}

export function icsErstellen(t: EinsatzTermin, abgesagt = false): string {
  const jetzt = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const beschreibung = abgesagt
    ? "Dieser Einsatz wurde storniert."
    : [t.lohn ? `Lohn für diesen Tag: ${t.lohn}` : "", `Chat mit dem Arbeitgeber: ${t.chatLink}`].filter(Boolean).join("\n");
  const zeilen = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//ODOJ//One Day One Job//DE",
    "CALSCALE:GREGORIAN",
    `METHOD:${abgesagt ? "CANCEL" : "PUBLISH"}`,
    "BEGIN:VTIMEZONE",
    "TZID:Europe/Vienna",
    "BEGIN:DAYLIGHT",
    "TZOFFSETFROM:+0100",
    "TZOFFSETTO:+0200",
    "TZNAME:CEST",
    "DTSTART:19700329T020000",
    "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU",
    "END:DAYLIGHT",
    "BEGIN:STANDARD",
    "TZOFFSETFROM:+0200",
    "TZOFFSETTO:+0100",
    "TZNAME:CET",
    "DTSTART:19701025T030000",
    "RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU",
    "END:STANDARD",
    "END:VTIMEZONE",
    "BEGIN:VEVENT",
    `UID:${t.uid}`,
    `DTSTAMP:${jetzt}`,
    `SEQUENCE:${abgesagt ? 1 : 0}`,
    `STATUS:${abgesagt ? "CANCELLED" : "CONFIRMED"}`,
    `DTSTART;TZID=Europe/Vienna:${kompakt(t.datum, t.von)}`,
    `DTEND;TZID=Europe/Vienna:${kompakt(endeDatum(t), t.bis)}`,
    `SUMMARY:${icsText((abgesagt ? "ABGESAGT: " : "") + einsatzTitel(t))}`,
    t.ort ? `LOCATION:${icsText(t.ort)}` : "",
    `DESCRIPTION:${icsText(beschreibung)}`,
    `URL:${t.chatLink}`,
    ...(abgesagt ? [] : [
      "BEGIN:VALARM",
      "ACTION:DISPLAY",
      `DESCRIPTION:${icsText("Morgen: " + einsatzTitel(t))}`,
      "TRIGGER:-P1D",
      "END:VALARM",
    ]),
    "END:VEVENT",
    "END:VCALENDAR",
  ].filter(Boolean);
  return zeilen.map(falten).join("\r\n") + "\r\n";
}

export function googleKalenderLink(t: EinsatzTermin): string {
  const p = new URLSearchParams({
    action: "TEMPLATE",
    text: einsatzTitel(t),
    dates: `${kompakt(t.datum, t.von)}/${kompakt(endeDatum(t), t.bis)}`,
    ctz: "Europe/Vienna",
    details: [t.lohn ? `Lohn für diesen Tag: ${t.lohn}` : "", `Chat mit dem Arbeitgeber: ${t.chatLink}`].filter(Boolean).join("\n"),
  });
  if (t.ort) p.set("location", t.ort);
  return `https://calendar.google.com/calendar/render?${p.toString()}`;
}

export function icsAlsAnhang(ics: string, abgesagt = false): { filename: string; content: string } {
  const bytes = new TextEncoder().encode(ics);
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return { filename: abgesagt ? "ODOJ-Einsatz-abgesagt.ics" : "ODOJ-Einsatz.ics", content: btoa(s) };
}

export function datumLang(datum: string): string {
  return new Date(datum + "T12:00:00Z").toLocaleDateString("de-AT", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "Europe/Vienna" });
}
