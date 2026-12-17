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
//     "typ": "buchung" | "transfer", "gegenkonto": "Kontoname (nur bei transfer)" } ] }

(function () {
  'use strict';

  const EINGANG_DATEI = 'finanztool-eingang.json';
  const STATUS_DATEI = 'finanztool-status.json';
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
    return { neu, fehler };
  }

  async function schreibeStatus(handle, fehler) {
    const state = getState();
    const status = {
      stand: new Date().toISOString(),
      uebernommen: state.eingangUebernommen,
      fehler,
      konten: state.konten.map(k => ({
        name: k.name,
        typ: k.typ,
        ...(k.typ === 'bargeld' ? { saldo: Math.round(kontoSaldo(k.id) * 100) / 100 } : {}),
      })),
      kategorien: privateKategorien().map(k => ({
        name: k,
        unterkategorien: unterkategorienFuer(k).map(u => u.name || u),
      })),
    };
    const fh = await handle.getFileHandle(STATUS_DATEI, { create: true });
    const w = await fh.createWritable();
    await w.write(JSON.stringify(status, null, 2));
    await w.close();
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
      try {
        const fh = await handle.getFileHandle(EINGANG_DATEI);
        const text = await (await fh.getFile()).text();
        const daten = text.trim() ? JSON.parse(text) : {};
        eintraege = Array.isArray(daten) ? daten : (Array.isArray(daten.buchungen) ? daten.buchungen : []);
      } catch (e) {
        if (e && e.name === 'NotFoundError') eintraege = [];
        else { letztesErgebnis = { status: 'fehler', ordner: handle.name, meldung: 'Eingangsdatei nicht lesbar: ' + (e.message || e) }; return letztesErgebnis; }
      }
      const { neu, fehler } = uebernehmen(eintraege);
      try { await schreibeStatus(handle, fehler); } catch (e) { console.warn('Statusdatei nicht geschrieben', e); }
      letztesErgebnis = { status: 'ok', ordner: handle.name, neu, fehler, zeit: new Date() };
      if (neu && typeof rerender === 'function') rerender();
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
    } else if (r.neu) {
      el.appendChild(mk('span.eingang-info', { text: `✓ ${r.neu} ${r.neu === 1 ? 'Buchung' : 'Buchungen'} aus dem Eingang` }));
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
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') abrufen(false);
  });
})();
