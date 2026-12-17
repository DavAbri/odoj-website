// ── ODOJ Gewinnspiel: EINE zentrale Stelle für Enddatum und Nachlauf ──
// Enddatum hier ändern (Format JJJJ-MM-TT, Zeitzone Europe/Vienna).
// Es wirkt auf Banner (Startseite), Gewinnspiel-Seite UND die Lose-Zählung
// (wird der Datenbankfunktion gewinnspiel_status mitgegeben).
const GEWINNSPIEL_ENDE = '2027-02-03';
// So viele Tage bleibt der Banner nach dem Ende mit "wurde ausgelost" stehen.
const GEWINNSPIEL_NACHLAUF_TAGE = 4;

// Liefert { phase, tage }:
//   phase 'laeuft'    -> tage = verbleibende Tage (0 = heute ist der letzte Tag)
//   phase 'ausgelost' -> Ende vorbei, Banner steht noch (Nachlauf)
//   phase 'vorbei'    -> Banner ausblenden
function odojGewinnspielStatus() {
  const heute = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Vienna' }); // JJJJ-MM-TT
  const tag = s => { const [y, m, d] = s.split('-').map(Number); return Date.UTC(y, m - 1, d) / 86400000; };
  const tage = tag(GEWINNSPIEL_ENDE) - tag(heute);
  if (tage >= 0) return { phase: 'laeuft', tage };
  if (-tage <= GEWINNSPIEL_NACHLAUF_TAGE) return { phase: 'ausgelost', tage };
  return { phase: 'vorbei', tage };
}
function odojGewinnspielTageText(tage) {
  if (tage === 0) return 'Heute ist der letzte Tag';
  return tage === 1 ? 'Noch 1 Tag' : 'Noch ' + tage + ' Tage';
}
