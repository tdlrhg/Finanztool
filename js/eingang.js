// Eingangsdatei: Buchungen, die außerhalb des Tools gesammelt werden (z. B.
// Bargeld-Ausgaben), liegen als JSON in einem Ordner. Das Tool liest sie beim
// Öffnen ein und übernimmt jeden Eintrag genau einmal (gemerkt über seine ID).
// Danach schreibt es eine Statusdatei in denselben Ordner, damit derjenige,
// der die Eingangsdatei pflegt, Konten- und Kategoriennamen kennt.
//
// Dateiformat finanztool-eingang.json:
// { "buchungen": [ { "id": "eindeutig", "datum": "YYYY-MM-DD", "betrag": -12.4,
//     "konto": "Kontoname", "empfaenger": "", "beschreibung": "",
//     "kategorie": "", "unterkategorie": "", "tags": [],
//     "typ": "buchung" | "transfer", "gegenkonto": "Kontoname (nur bei transfer)",
//     "pruefeDoppelt": true (Kontoauszug-Zeile: überspringen, wenn Konto + Datum + Betrag schon da) } ],
//   "aenderungen": [ { "id": "eindeutig", "ziel": "<id einer Eingang-Buchung>",
//     "kategorie": "…" (usw.), "neueKategorie"/"neueUnterkategorie": true (legt sie an), "positionen": [{betrag, beschreibung, kategorie}] oder "loeschen": true } ] }
// Geändert oder gelöscht werden nur Buchungen, die selbst aus dem Eingang kamen.

(function () {
  'use strict';

  const EINGANG_DATEI = 'finanztool-eingang.json';
  const STATUS_DATEI = 'finanztool-status.json';
  // Vollständige Kopie der Daten (gleiches Format wie der Export unter
  // Einstellungen > Daten), damit der aktuelle Stand außerhalb des Browsers lesbar ist.
  const EXPORT_DATEI = 'finanztool-export.json';
  const EXPORT_VERZOEGERUNG_MS = 5000;
  const DB_NAME = 'finanztool_eingang';
  const DB_STORE = 'handles';
  const HANDLE_KEY = 'ordner';

  let laeuft = false;
  let letztesErgebnis = null;

  function unterstuetzt() {
    return typeof window.showDirectoryPicker === 'function';
  }

  // ── Ordner-Handle in IndexedDB merken (localStorage kann keine Handles) ──
  function db() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(DB_STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  async function dbAktion(modus, fn) {
    const d = await db();
    return new Promise((resolve, reject) => {
      const tx = d.transaction(DB_STORE, modus);
      const req = fn(tx.objectStore(DB_STORE));
      tx.oncomplete = () => resolve(req ? req.result : undefined);
      tx.onerror = () => reject(tx.error);
    });
  }
  function ladeHandle() {
    if (!unterstuetzt()) return Promise.resolve(null);
    return dbAktion('readonly', s => s.get(HANDLE_KEY)).catch(() => null);
  }
  function speichereHandle(handle) {
    return dbAktion('readwrite', s => s.put(handle, HANDLE_KEY));
  }
  function loescheHandle() {
    return dbAktion('readwrite', s => s.delete(HANDLE_KEY));
  }

  async function ordnerWaehlen() {
    if (!unterstuetzt()) return null;
    const handle = await window.showDirectoryPicker({ id: 'finanztool-eingang', mode: 'readwrite' });
    await speichereHandle(handle);
    return handle;
  }

  async function ordnerTrennen() {
    await loescheHandle();
    letztesErgebnis = null;
    zeigeStatus();
  }

  async function erlaubnis(handle, interaktiv) {
    const opts = { mode: 'readwrite' };
    let p = await handle.queryPermission(opts);
    if (p !== 'granted' && interaktiv) p = await handle.requestPermission(opts);
    return p === 'granted';
  }

  function nameKey(name) {
    return (name || '').trim().toLowerCase().replace(/\s+/g, ' ');
  }

  function kontoNachName(name) {
    const key = nameKey(name);
    if (!key) return null;
    return getState().konten.find(k => nameKey(k.name) === key) || null;
  }

  function passendeUnterkategorie(kategorie, name) {
    const key = nameKey(name);
    if (!kategorie || !key) return '';
    const treffer = unterkategorienFuer(kategorie).find(u => nameKey(u.name || u) === key);
    return treffer ? (treffer.name || treffer) : '';
  }

  // Übernimmt alle neuen Einträge. Gibt {neu, fehler: [{id, grund}]} zurück.
  function uebernehmen(eintraege) {
    const state = getState();
    const bekannt = new Set(state.eingangUebernommen);
    const fehler = [];
    const neueIds = [];
    let neu = 0;
    let doppelt = 0;
    let vorhandene = null;

    eintraege.forEach((e, idx) => {
      const id = e && typeof e.id === 'string' ? e.id.trim() : '';
      if (!id) { fehler.push({ id: `Eintrag ${idx + 1}`, grund: 'keine ID' }); return; }
      if (bekannt.has(id)) return;
      const datum = typeof e.datum === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(e.datum) ? e.datum : '';
      const betrag = Number(e.betrag);
      if (!datum) { fehler.push({ id, grund: 'Datum fehlt oder nicht im Format JJJJ-MM-TT' }); return; }
      if (!Number.isFinite(betrag) || betrag === 0) { fehler.push({ id, grund: 'Betrag fehlt' }); return; }
      const konto = kontoNachName(e.konto);
      if (!konto) { fehler.push({ id, grund: `Konto „${e.konto || ''}“ gibt es nicht` }); return; }

      const transfer = e.typ === 'transfer';
      let gegenkontoId = '';
      if (transfer) {
        const gegen = kontoNachName(e.gegenkonto);
        if (!gegen) { fehler.push({ id, grund: `Gegenkonto „${e.gegenkonto || ''}“ gibt es nicht` }); return; }
        gegenkontoId = gegen.id;
      }

      // Kontoauszug-Zeilen: schon vorhandene Buchung (Konto + Datum + Betrag)
      // nicht doppelt anlegen. Jede vorhandene Buchung zählt nur einmal, damit
      // zwei echte gleiche Zahlungen am selben Tag beide ankommen.
      if (e.pruefeDoppelt === true) {
        const key = `${konto.id}|${datum}|${Math.round(betrag * 100)}`;
        if (!vorhandene) {
          vorhandene = new Map();
          state.transaktionen.forEach(t => {
            const k = `${t.kontoId}|${t.datum}|${Math.round(Number(t.betrag) * 100)}`;
            vorhandene.set(k, (vorhandene.get(k) || 0) + 1);
          });
        }
        const rest = vorhandene.get(key) || 0;
        if (rest > 0) {
          vorhandene.set(key, rest - 1);
          neueIds.push(id);
          bekannt.add(id);
          doppelt++;
          return;
        }
      }

      const empfaenger = canonicalEmpfaenger(e.empfaenger || '');
      const beschreibung = String(e.beschreibung || '');
      let kategorie = '';
      let kategorieQuelle = '';
      let unterkategorie = '';
      let tags = Array.isArray(e.tags) ? e.tags : [];
      if (!transfer) {
        kategorie = findKategorie(e.kategorie);
        if (kategorie) {
          kategorieQuelle = 'manuell';
          unterkategorie = passendeUnterkategorie(kategorie, e.unterkategorie);
        } else {
          // Keine (bekannte) Kategorie mitgeliefert: Automatisierungsregeln wie beim CSV-Import
          const regel = kategorieUndTagsFuerBuchung({ empfaenger, beschreibung, betrag, kontoId: konto.id });
          if (regel && regel.kategorie) {
            kategorie = regel.kategorie;
            kategorieQuelle = 'regel';
            unterkategorie = regel.unterkategorie || '';
            tags = [...new Set([...tags, ...(regel.tags || [])])];
          }
          if (e.kategorie && !kategorie) fehler.push({ id, grund: `Kategorie „${e.kategorie}“ unbekannt, ohne Kategorie übernommen`, hinweis: true });
        }
      }

      addTransaktion({
        datum, betrag, kontoId: konto.id, empfaenger, beschreibung,
        kategorie, kategorieQuelle, unterkategorie, tags,
        buchungstyp: transfer ? 'transfer' : 'buchung', gegenkontoId,
        eingangId: id,
      });
      neueIds.push(id);
      bekannt.add(id);
      neu++;
    });

    if (neueIds.length) merkeEingangIds(neueIds);
    return { neu, doppelt, fehler };
  }

  // Änderungen an Buchungen, die selbst aus dem Eingang stammen. Jede
  // Änderung hat eine eigene ID und wird genau einmal angewendet.
  // { "id": "eindeutig", "ziel": "<id der Eingang-Buchung>", "loeschen": true }
  // oder mit den zu ändernden Feldern: datum, betrag, empfaenger,
  // beschreibung, kategorie, unterkategorie, tags.
  function aendern(aenderungen) {
    const state = getState();
    const bekannt = new Set(state.eingangUebernommen);
    const fehler = [];
    const neueIds = [];
    let geaendert = 0;

    aenderungen.forEach((a, idx) => {
      const id = a && typeof a.id === 'string' ? a.id.trim() : '';
      if (!id) { fehler.push({ id: `Änderung ${idx + 1}`, grund: 'keine ID' }); return; }
      if (bekannt.has(id)) return;
      const ziel = state.transaktionen.find(t => t.eingangId && t.eingangId === a.ziel);
      if (!ziel) {
        // Ziel noch nicht übernommen: später erneut versuchen, außer es wurde gelöscht
        if (bekannt.has(a.ziel)) { neueIds.push(id); bekannt.add(id); fehler.push({ id, grund: `Buchung „${a.ziel}“ gibt es nicht mehr`, hinweis: true }); }
        else fehler.push({ id, grund: `Buchung „${a.ziel || ''}“ noch nicht übernommen` });
        return;
      }
      if (a.loeschen === true) {
        deleteTransaktion(ziel.id);
      } else {
        const patch = {};
        if (a.datum !== undefined) {
          if (typeof a.datum !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(a.datum)) { fehler.push({ id, grund: 'Datum nicht im Format JJJJ-MM-TT' }); return; }
          patch.datum = a.datum;
        }
        if (a.betrag !== undefined) {
          const betrag = Number(a.betrag);
          if (!Number.isFinite(betrag) || betrag === 0) { fehler.push({ id, grund: 'Betrag ungültig' }); return; }
          patch.betrag = betrag;
        }
        if (a.empfaenger !== undefined) patch.empfaenger = canonicalEmpfaenger(a.empfaenger || '');
        if (a.beschreibung !== undefined) patch.beschreibung = String(a.beschreibung || '');
        if (a.tags !== undefined) patch.tags = Array.isArray(a.tags) ? a.tags : [];
        // Aufteilen in Einzelpositionen: [{ betrag, beschreibung, kategorie, unterkategorie }]
        if (a.positionen !== undefined) {
          if (!Array.isArray(a.positionen)) { fehler.push({ id, grund: 'Positionen ungültig' }); return; }
          const pos = [];
          for (const p of a.positionen) {
            const kat = p.kategorie ? findKategorie(p.kategorie) : '';
            if (p.kategorie && !kat) { fehler.push({ id, grund: `Kategorie „${p.kategorie}“ unbekannt` }); return; }
            pos.push({ betrag: Number(p.betrag), beschreibung: String(p.beschreibung || ''), kategorie: kat, unterkategorie: passendeUnterkategorie(kat, p.unterkategorie), datum: ziel.datum, empfaenger: ziel.empfaenger });
          }
          const summe = Math.round(pos.reduce((x, p) => x + p.betrag, 0) * 100);
          const soll = Math.round(Number(a.betrag !== undefined ? a.betrag : ziel.betrag) * 100);
          if (pos.length && summe !== soll) { fehler.push({ id, grund: 'Summe der Positionen passt nicht zum Betrag' }); return; }
          patch.detailPositionen = pos;
        }
        // Mit "neueKategorie": true wird eine noch fehlende Kategorie
        // angelegt – auf einem Mietkonto als Miet-Kategorie.
        if (a.neueKategorie === true && a.kategorie && !findKategorie(a.kategorie)) {
          const angelegt = istMietKonto(ziel.kontoId) ? addMietKategorie(a.kategorie) : addKategorie(a.kategorie);
          if (!angelegt) { fehler.push({ id, grund: `Kategorie „${a.kategorie}“ konnte nicht angelegt werden` }); return; }
        }
        // Mit "neueUnterkategorie": true wird eine noch fehlende
        // Unterkategorie unter der Kategorie angelegt.
        if (a.neueUnterkategorie === true && a.unterkategorie) {
          const kat = a.kategorie !== undefined ? findKategorie(a.kategorie) : ziel.kategorie;
          if (!kat) { fehler.push({ id, grund: 'Neue Unterkategorie braucht eine Kategorie' }); return; }
          if (!passendeUnterkategorie(kat, a.unterkategorie)) addUnterkategorie(kat, a.unterkategorie);
        }
        if (a.kategorie !== undefined) {
          const kategorie = a.kategorie ? findKategorie(a.kategorie) : '';
          if (a.kategorie && !kategorie) { fehler.push({ id, grund: `Kategorie „${a.kategorie}“ unbekannt` }); return; }
          patch.kategorie = kategorie;
          patch.kategorieQuelle = kategorie ? 'manuell' : '';
          patch.unterkategorie = passendeUnterkategorie(kategorie, a.unterkategorie);
        } else if (a.unterkategorie !== undefined) {
          patch.unterkategorie = passendeUnterkategorie(ziel.kategorie, a.unterkategorie);
        }
        updateTransaktion(ziel.id, patch);
      }
      neueIds.push(id);
      bekannt.add(id);
      geaendert++;
    });

    if (neueIds.length) merkeEingangIds(neueIds);
    return { geaendert, fehler };
  }

  function empfaengerUebersicht(state) {
    const map = new Map();
    const zaehle = (name, kategorie, art) => {
      const key = nameKey(name);
      if (!key) return;
      if (!map.has(key)) map.set(key, { name: name.trim(), anzahl: 0, einnahmen: 0, ausgaben: 0, kategorien: {}, letzte: [] });
      const e = map.get(key);
      e.anzahl++;
      e[art]++;
      const k = kategorie || '(ohne)';
      e.kategorien[k] = (e.kategorien[k] || 0) + 1;
    };
    // Die letzten Buchungen je Empfänger mit Betrag und Notiz, damit neue
    // Buchungen (z. B. verschiedene Abos beim selben Anbieter) gleich zugeordnet werden können.
    const nachDatum = [...state.transaktionen].sort((a, b) => (b.datum || '').localeCompare(a.datum || ''));
    nachDatum.forEach(t => {
      if (istTransfer(t)) return;
      const key = nameKey(t.empfaenger);
      if (!key) return;
      if (!map.has(key)) map.set(key, { name: t.empfaenger.trim(), anzahl: 0, einnahmen: 0, ausgaben: 0, kategorien: {}, letzte: [] });
      const e = map.get(key);
      if (e.letzte.length >= 8) return;
      e.letzte.push({
        datum: t.datum, betrag: t.betrag, beschreibung: t.beschreibung || '',
        kategorie: t.kategorie || '', unterkategorie: t.unterkategorie || '',
        ...(t.detailPositionen && t.detailPositionen.length ? {
          positionen: t.detailPositionen.map(p => ({ betrag: p.betrag, beschreibung: p.beschreibung || p.bezeichnung || '', kategorie: p.kategorie || '' })),
        } : {}),
      });
    });
    state.transaktionen.forEach(t => {
      if (istTransfer(t)) return;
      const art = t.betrag > 0 ? 'einnahmen' : 'ausgaben';
      if (t.detailPositionen && t.detailPositionen.length) {
        t.detailPositionen.forEach(p => zaehle(t.empfaenger, p.kategorie, art));
      } else {
        zaehle(t.empfaenger, t.kategorie, art);
      }
    });
    return [...map.values()].sort((a, b) => b.anzahl - a.anzahl);
  }

  // Pro Konto: Buchungen je Monat und wie viele noch keine Kategorie haben
  // (nur Anzahlen, keine Beträge).
  function kontoAbdeckung(state, kontoId) {
    const monate = {};
    let ohneKategorie = 0;
    let erste = '';
    let letzte = '';
    state.transaktionen.forEach(t => {
      if (t.kontoId !== kontoId) return;
      const m = monthKey(t.datum);
      if (m) monate[m] = (monate[m] || 0) + 1;
      if (t.datum && (!erste || t.datum < erste)) erste = t.datum;
      if (t.datum && t.datum > letzte) letzte = t.datum;
      if (istTransfer(t)) return;
      const positionen = t.detailPositionen || [];
      const offen = positionen.length ? positionen.some(p => !p.kategorie) : !t.kategorie;
      if (offen) ohneKategorie++;
    });
    const sortiert = {};
    Object.keys(monate).sort().forEach(m => { sortiert[m] = monate[m]; });
    return { ersteBuchung: erste, letzteBuchung: letzte, ohneKategorie, monate: sortiert };
  }

  async function schreibeStatus(handle, fehler, lauf = {}) {
    const state = getState();
    const status = {
      stand: new Date().toISOString(),
      letzterLauf: lauf,
      uebernommen: state.eingangUebernommen,
      fehler,
      konten: state.konten.map(k => ({
        name: k.name,
        typ: k.typ,
        ...(k.typ === 'bargeld' ? { saldo: Math.round(kontoSaldo(k.id) * 100) / 100 } : {}),
        ...kontoAbdeckung(state, k.id),
      })),
      kategorien: privateKategorien().map(k => ({
        name: k,
        unterkategorien: unterkategorienFuer(k).map(u => u.name || u),
      })),
      mietKategorien: mietKategorienListe().map(k => ({
        name: k,
        unterkategorien: unterkategorienFuer(k).map(u => u.name || u),
      })),
      // Pro Empfänger: wie oft welche Kategorie vergeben wurde (ohne Beträge),
      // damit neue Eingang-Buchungen genauso zugeordnet werden können.
      empfaenger: empfaengerUebersicht(state),
      eingangBuchungen: state.transaktionen.filter(t => t.eingangId).map(t => ({
        id: t.eingangId, datum: t.datum, betrag: t.betrag, empfaenger: t.empfaenger,
        beschreibung: t.beschreibung, kategorie: t.kategorie, unterkategorie: t.unterkategorie,
      })),
    };
    const fh = await handle.getFileHandle(STATUS_DATEI, { create: true });
    const w = await fh.createWritable();
    await w.write(JSON.stringify(status, null, 2));
    await w.close();
  }

  async function schreibeExport(handle) {
    const fh = await handle.getFileHandle(EXPORT_DATEI, { create: true });
    const w = await fh.createWritable();
    await w.write(JSON.stringify(getState(), null, 2));
    await w.close();
  }

  // Nach jeder Änderung (gebündelt) den Export erneuern, ohne nach
  // Erlaubnis zu fragen: Ist der Ordner gerade nicht freigegeben, passiert nichts.
  let exportTimer = null;
  async function exportJetzt() {
    exportTimer = null;
    try {
      const handle = await ladeHandle();
      if (!handle || !(await erlaubnis(handle, false))) return;
      await schreibeExport(handle);
    } catch (e) {
      console.warn('Export nicht geschrieben', e);
    }
  }
  function exportPlanen() {
    if (!unterstuetzt()) return;
    if (exportTimer) clearTimeout(exportTimer);
    exportTimer = setTimeout(exportJetzt, EXPORT_VERZOEGERUNG_MS);
  }

  // Liest die Eingangsdatei. interaktiv = durch Klick ausgelöst, darf also
  // nach der Erlaubnis fragen. Ergebnis landet in letztesErgebnis.
  async function abrufen(interaktiv = false) {
    if (laeuft) return letztesErgebnis;
    laeuft = true;
    try {
      const handle = await ladeHandle();
      if (!handle) { letztesErgebnis = { status: 'kein-ordner' }; return letztesErgebnis; }
      if (!(await erlaubnis(handle, interaktiv))) {
        letztesErgebnis = { status: 'keine-erlaubnis', ordner: handle.name };
        return letztesErgebnis;
      }
      let eintraege = [];
      let aenderungen = [];
      try {
        const fh = await handle.getFileHandle(EINGANG_DATEI);
        const text = await (await fh.getFile()).text();
        const daten = text.trim() ? JSON.parse(text) : {};
        eintraege = Array.isArray(daten) ? daten : (Array.isArray(daten.buchungen) ? daten.buchungen : []);
        aenderungen = !Array.isArray(daten) && Array.isArray(daten.aenderungen) ? daten.aenderungen : [];
      } catch (e) {
        if (e && e.name === 'NotFoundError') eintraege = [];
        else { letztesErgebnis = { status: 'fehler', ordner: handle.name, meldung: 'Eingangsdatei nicht lesbar: ' + (e.message || e) }; return letztesErgebnis; }
      }
      const { neu, doppelt, fehler: fehlerNeu } = uebernehmen(eintraege);
      const { geaendert, fehler: fehlerAend } = aendern(aenderungen);
      const fehler = [...fehlerNeu, ...fehlerAend];
      try { await schreibeStatus(handle, fehler, { neu, doppelt, geaendert }); } catch (e) { console.warn('Statusdatei nicht geschrieben', e); }
      try { await schreibeExport(handle); } catch (e) { console.warn('Export nicht geschrieben', e); }
      letztesErgebnis = { status: 'ok', ordner: handle.name, neu, doppelt, geaendert, fehler, zeit: new Date() };
      if ((neu || geaendert) && typeof rerender === 'function') rerender();
      return letztesErgebnis;
    } catch (e) {
      letztesErgebnis = { status: 'fehler', meldung: String(e.message || e) };
      return letztesErgebnis;
    } finally {
      laeuft = false;
      zeigeStatus();
    }
  }

  // Kleine Anzeige oben rechts in der Kopfzeile
  function zeigeStatus() {
    const el = document.getElementById('eingang-status');
    if (!el) return;
    clear(el);
    const r = letztesErgebnis;
    if (!r || r.status === 'kein-ordner') return;
    if (r.status === 'keine-erlaubnis') {
      el.appendChild(mk('button.eingang-btn', { text: 'Eingang abrufen', title: `Ordner „${r.ordner}“`, onclick: () => abrufen(true) }));
      return;
    }
    if (r.status === 'fehler') {
      el.appendChild(mk('span.eingang-info', {}, ['⚠ ', mk('a', { href: '#einstellungen', text: 'Eingang: Fehler' })]));
      return;
    }
    const echteFehler = (r.fehler || []).filter(f => !f.hinweis).length;
    if (echteFehler) {
      el.appendChild(mk('span.eingang-info', {}, ['⚠ ', mk('a', { href: '#einstellungen', text: `${echteFehler} Eingang-Einträge nicht übernommen` })]));
    } else if (r.neu || r.geaendert || r.doppelt) {
      const teile = [];
      if (r.neu) teile.push(`${r.neu} ${r.neu === 1 ? 'Buchung' : 'Buchungen'} neu`);
      if (r.doppelt) teile.push(`${r.doppelt} schon vorhanden`);
      if (r.geaendert) teile.push(`${r.geaendert} geändert`);
      el.appendChild(mk('span.eingang-info', { text: `✓ Eingang: ${teile.join(', ')}` }));
    }
  }

  function ergebnis() {
    return letztesErgebnis;
  }

  window.eingangUnterstuetzt = unterstuetzt;
  window.eingangLadeHandle = ladeHandle;
  window.eingangOrdnerWaehlen = ordnerWaehlen;
  window.eingangOrdnerTrennen = ordnerTrennen;
  window.eingangAbrufen = abrufen;
  window.eingangErgebnis = ergebnis;
  window.eingangUebernehmen = uebernehmen;

  window.addEventListener('DOMContentLoaded', () => { abrufen(false); });
  window.addEventListener('finanztool-gespeichert', exportPlanen);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') abrufen(false);
    else if (exportTimer) { clearTimeout(exportTimer); exportJetzt(); }
  });
})();
