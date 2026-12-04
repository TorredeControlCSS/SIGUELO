

/* ═══ 04-dic-2026 · ASI · Conciliación automática de citas «Asistió» (aprobada por Diego) ══════════════
 * Recepción marca ASISTIO pero no siempre presiona «Registrar entrega». Si la entrada ya está en las
 * Entradas de recepción de CEDIS Panamá o en el Kardex SAP-SAFIRO (almacén de CEDIS Panamá), se registra
 * sola, con la cantidad que dice la evidencia (lo contado en recepción).
 * ALTA CERTEZA (todas): misma OC SAP + mismo renglón (Kardex: código SAP por MAESTRO_RENGLONES,
 * INTERCAMBIOS_ABASTOVSSAP, Entradas o COD_SAP de la cita) · fecha de la evidencia entre 3 días antes y
 * 10 días después de la cita · cantidad igual (±1 % o 2 u), o 2–4 citas de esa OC + renglón que suman una
 * entrada · cada evidencia una sola vez · primero la consumen las citas que ya tienen entrega registrada.
 * Escribe como «Registrar entrega» (fila en ENTREGAS + SOLICITUDES: entregada, saldo 0, ENTREGADO) con
 * USUARIO «Torre de Control · automático (fuente)» y la evidencia en la NOTA. No envía correos.
 * Enganche: tevPublicar_ (ciclo de 15 min existente), una vez por hora. Sin activadores nuevos.
 * Control: propiedad ASI_AUTO = NO lo apaga. asiSimular() cuenta sin escribir; asiAplicarAhora() corre ya;
 * asiRevertirAutomatico() anula las entregas automáticas y devuelve las citas a ASISTIO.
 * PANEL (rev. b): publica asistio_conciliacion.json (registradas solas, sugerencias de certeza media y
 * cambios en la evidencia de lo ya registrado) y atiende asiPost_ (No corresponde, volver a sugerir,
 * ajustar a la entrada, mantener, deshacer). «No corresponde» queda en TEV_RESPUESTAS
 * (N_DOCUMENTO = CITA, RESPUESTA = CITA_NO_CORRESPONDE): esa entrada no se vuelve a sugerir ni a
 * registrar en esa cita. Una cantidad ya registrada nunca se cambia sola: si la evidencia cambia, se avisa. */
var ASI = { PROP: 'ASI_AUTO', PROP_ULT: 'ASI_ULT', PROP_HUELLA: 'ASI_HUELLA', POR: 'Torre de Control · automático', ANTES: 3, DESPUES: 10, TOL: 0.01, TOL_U: 2,
  GH_PATH: 'asistio_conciliacion.json', RECH: 'CITA_NO_CORRESPONDE', RESUG: 'CITA_RESUGERIR', MANT: 'CITA_MANTENER' };

function asiCerca_(a, b) { return Math.abs(a - b) <= Math.max(ASI.TOL_U, ASI.TOL * b); }
function asiDias_(a, b) { return Math.round((new Date(a + 'T12:00:00Z') - new Date(b + 'T12:00:00Z')) / 86400000); }
function asiEnVentana_(fEv, fCita) { if (!fEv || !fCita) return false; var d = asiDias_(fEv, fCita); return d >= -ASI.ANTES && d <= ASI.DESPUES; }
function asiFmt_(iso) { return iso ? iso.slice(8, 10) + '/' + iso.slice(5, 7) + '/' + iso.slice(0, 4) : ''; }

/* Evidencias por OC|código de abasto: Entradas de recepción (CEDIS Panamá) y Kardex (almacén CEDIS Panamá, neto de anulaciones). */
function asiEvidencias_(ent, K, puenteAbMat) {
  var EV = {};
  ((ent && ent.rows) || []).forEach(function (r) {
    if (String(r.cedis || 'PANAMA').toUpperCase() !== 'PANAMA') return;
    var oc = tevOcSap_(r.oc), cod = normalizarCodigo_(r.cod), f = String(r.fRec || '').slice(0, 10), q = tevNum_(r.cant);
    if (!oc || !cod || !f || !(q > 0)) return;
    (EV[oc + '|' + cod] = EV[oc + '|' + cod] || { E: [], K: [] }).E.push({ src: 'Entradas de recepción', f: f, q: q, u: false });
  });
  if (K && K.idx) {
    var matAb = {};
    Object.keys(puenteAbMat).forEach(function (ab) { puenteAbMat[ab].forEach(function (m) { (matAb[m] = matAb[m] || {})[ab] = 1; }); });
    Object.keys(K.idx).forEach(function (k) {
      var p = k.split('|'), oc = p[0], mat = p[1], abs = matAb[mat]; if (!abs) return;
      var pos = [], neg = [];
      K.idx[k].forEach(function (x) {
        if (tevCedisAlmacen_(K.alm[x[3]]) !== 'PANAMA') return;
        if (x[1] > 0) pos.push({ f: String(x[0]).slice(0, 10), q: x[1] }); else if (x[1] < 0) neg.push({ f: String(x[0]).slice(0, 10), q: -x[1] });
      });
      neg.forEach(function (n) {                                       // la anulación retira la entrada igual más reciente
        var c = pos.filter(function (x) { return x.f <= n.f && Math.abs(x.q - n.q) < 0.5; }).sort(function (a, b) { return a.f < b.f ? 1 : -1; })[0];
        if (c) pos.splice(pos.indexOf(c), 1);
      });
      var porDia = {}; pos.forEach(function (x) { porDia[x.f] = (porDia[x.f] || 0) + x.q; });   // varios lotes el mismo día = una recepción
      Object.keys(abs).forEach(function (ab) {
        var o = (EV[oc + '|' + ab] = EV[oc + '|' + ab] || { E: [], K: [] });
        Object.keys(porDia).forEach(function (f) { o.K.push({ src: 'Kardex SAP-SAFIRO', f: f, q: porDia[f], u: false }); });
      });
    });
  }
  return EV;
}

function asiConstruir_() {
  var tz = Session.getScriptTimeZone() || 'America/Panama';
  var ent = tevLeerEntradas_(); if (!ent) return { error: 'No se pudo leer entradas_recepcion.json.' };
  var K = null; try { K = tevKardex_(); } catch (eK) { K = null; }
  var ss = SpreadsheetApp.getActiveSpreadsheet(), sh = ss.getSheetByName(SOLICITUDES_SHEET_NAME);
  var ix = tr_colIndex_(sh), v = sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).getValues();
  var col = function (n) { return ix[n]; };
  /* puente código de abasto → materiales SAP */
  var P = {}, add = function (ab, mat) { ab = normalizarCodigo_(ab); mat = String(mat || '').trim().toUpperCase(); if (!ab || !mat) return; (P[ab] = P[ab] || []); if (P[ab].indexOf(mat) < 0) P[ab].push(mat); };
  try { var pm = concPuente_(ent); Object.keys(pm).forEach(function (m) { Object.keys(pm[m]).forEach(function (ab) { add(ab, m); }); }); } catch (eP) { Logger.log('ASI puente: ' + eP); }
  v.forEach(function (r) { add(r[col('COD_ABASTO')], r[col('COD_SAP')]); });
  var EV = asiEvidencias_(ent, K, P), RCH = asiRespuestas_();
  var rechazada = function (c, e) { return !!RCH.rech[c.id + '|' + e.f + '|' + Math.round(e.q)]; };

  /* citas de cada OC + renglón: las ya registradas consumen evidencia primero */
  var G = {}, lim = Utilities.formatDate(new Date(Date.now() - 150 * 86400000), tz, 'yyyy-MM-dd');
  v.forEach(function (r, i) {
    var est = String(r[col('ESTADO')] || '').trim().toUpperCase(), id = String(r[col('ID_SOLICITUD')] || '').trim();
    var oc = tevOcSap_(r[col('OC')]), cod = normalizarCodigo_(r[col('COD_ABASTO')]), fc = tevFecha_(r[col('FECHA_CONFIRMADA')], tz);
    if (!id || !oc || !cod || !fc || fc < lim || /^(\d)\1+$/.test(cod)) return;   // 111111111 y similares: código comodín, no se concilia
    var q = tevNum_(r[col('CANT_SOLICITADA')]) || tevNum_(r[col('CANT_UNIDADES')]) || 0, entg = tevNum_(r[col('CANT_ENTREGADA')]) || 0;
    var c = { fila: i + 2, id: id, oc: oc, ocTxt: String(r[col('OC')] || ''), cod: cod, fc: fc, q: q, entg: entg, est: est };
    if (entg > 0) c.tipo = 'REGISTRADA';
    else if (est === 'ASISTIO' && q > 0) c.tipo = 'PEND';
    else return;
    (G[oc + '|' + cod] = G[oc + '|' + cod] || []).push(c);
  });

  var alta = [], media = [], sinEv = 0;
  Object.keys(G).forEach(function (k) {
    var cs = G[k], ev = EV[k]; if (!cs.some(function (c) { return c.tipo === 'PEND'; })) return;
    if (!ev || (!ev.E.length && !ev.K.length)) { sinEv += cs.filter(function (c) { return c.tipo === 'PEND'; }).length; return; }
    var L = ev.E.length ? ev.E : ev.K;                               // las Entradas mandan; el Kardex solo si no hay Entradas de esa OC + renglón
    var entera = function (e) { return Math.abs(e.q - Math.round(e.q)) < 0.001; };   // con decimales = otra unidad de medida: nunca es alta certeza
    var libre = function (c, tol) { return L.filter(function (e) { return !e.u && asiEnVentana_(e.f, c.fc) && (!tol || (asiCerca_(e.q, tol) && (c.tipo !== 'PEND' || entera(e)))) && (c.tipo !== 'PEND' || !rechazada(c, e)); }); };
    var mejor = function (arr, fc) { return arr.sort(function (a, b) { return Math.abs(asiDias_(a.f, fc)) - Math.abs(asiDias_(b.f, fc)); })[0]; };
    cs.sort(function (a, b) { return a.fc < b.fc ? -1 : 1; });
    cs.filter(function (c) { return c.tipo === 'REGISTRADA'; }).forEach(function (c) { var e = mejor(libre(c, c.entg), c.fc); if (e) e.u = true; });
    var pend = cs.filter(function (c) { return c.tipo === 'PEND'; });
    pend.slice().forEach(function (c) {
      var e = mejor(libre(c, c.q), c.fc);
      if (e) { e.u = true; pend.splice(pend.indexOf(c), 1); alta.push({ c: c, e: e, q: e.q }); }
    });
    L.forEach(function (e) {                                         // 2–4 citas que suman una sola entrada
      if (e.u || pend.length < 2 || Math.abs(e.q - Math.round(e.q)) >= 0.001) return;
      var dentro = pend.filter(function (c) { return asiEnVentana_(e.f, c.fc) && !rechazada(c, e); }), hit = null;
      var prueba = function (ini, sel, n) {
        if (hit) return; if (sel.length === n) { var s = 0; sel.forEach(function (c) { s += c.q; }); if (asiCerca_(s, e.q)) hit = sel.slice(); return; }
        for (var j = ini; j < dentro.length; j++) { sel.push(dentro[j]); prueba(j + 1, sel, n); sel.pop(); }
      };
      for (var n = 2; n <= Math.min(4, dentro.length) && !hit; n++) prueba(0, [], n);
      if (hit) { e.u = true; hit.forEach(function (c) { pend.splice(pend.indexOf(c), 1); alta.push({ c: c, e: e, q: c.q, grupo: hit.length }); }); }
    });
    pend.forEach(function (c) { var e = mejor(libre(c), c.fc); if (e) media.push({ c: c, e: e }); else sinEv++; });
  });
  return { alta: alta, media: media, sinEv: sinEv, ix: ix, kardex: !!K, EV: EV, RCH: RCH, generadoEnt: String(((ent || {})._meta || {}).generado || ''), generadoK: K ? K.generado : '' };
}

function asiAplicar_(R) {
  var ss = SpreadsheetApp.getActiveSpreadsheet(), sh = ss.getSheetByName(SOLICITUDES_SHEET_NAME), ix = R.ix;
  var tz = Session.getScriptTimeZone(), ahora = new Date(), ts = Utilities.formatDate(ahora, tz, 'yyyy-MM-dd HH:mm:ss'), base = Utilities.formatDate(ahora, tz, 'yyyyMMdd-HHmmss');
  var filasEnt = [], n = 0;
  R.alta.forEach(function (a) {
    var c = a.c, row = sh.getRange(c.fila, 1, 1, sh.getLastColumn()).getValues()[0];
    // vuelve a leer la fila: solo si sigue siendo la misma cita, en ASISTIO y sin entrega
    if (String(row[ix['ID_SOLICITUD']]).trim() !== c.id || String(row[ix['ESTADO']]).trim().toUpperCase() !== 'ASISTIO' || (tevNum_(row[ix['CANT_ENTREGADA']]) || 0) > 0) return;
    var q = a.q, dif = Math.round(q - c.q), usr = ASI.POR + ' (' + a.e.src + ')';
    var nota = 'Conciliación automática · ' + a.e.src + ' ' + asiFmt_(a.e.f) + ' · ' + Math.round(a.e.q).toLocaleString('en-US') + ' u · OC ' + c.oc +
      (a.grupo ? ' · entrada única para ' + a.grupo + ' citas de esta OC y renglón' : (dif ? ' · diferencia ' + (dif > 0 ? '+' : '') + dif + ' u frente a lo citado (dentro de la tolerancia)' : ''));
    n++;
    filasEnt.push(['ENT-AUTO-' + base + '-' + ('00' + n).slice(-3), c.id, c.ocTxt, c.cod, a.e.f, q, 0, 'PARCIAL', nota, usr, ts]);
    sh.getRange(c.fila, COL_CANT_ENTREG, 1, 2).setValues([[q, 0]]);
    sh.getRange(c.fila, COL_ESTADO_SOL).setValue('ENTREGADO');
    sh.getRange(c.fila, COL_FECHA_ULTCAM, 1, 2).setValues([[ts, usr]]);
  });
  if (filasEnt.length) {
    var es = getOrCreateEntregasSheet_(ss);
    es.getRange(es.getLastRow() + 1, 1, filasEnt.length, filasEnt[0].length).setValues(filasEnt);
    SpreadsheetApp.flush();
    try { bumpDataVersion_(); } catch (eB) {}
  }
  return filasEnt.length;
}

function asiActivo_() { return String(PropertiesService.getScriptProperties().getProperty(ASI.PROP) || 'SI').toUpperCase() !== 'NO'; }

/* Enganche en tevPublicar_: una vez por hora. Nunca lanza. */
function asiCiclo_() {
  try {
    if (!asiActivo_()) return;
    var props = PropertiesService.getScriptProperties(), ult = Number(props.getProperty(ASI.PROP_ULT) || 0);
    if (Date.now() - ult < 55 * 60000) return;
    props.setProperty(ASI.PROP_ULT, String(Date.now()));
    var r = tevConLock_(function () {
      var R = asiConstruir_(); if (R.error) return { error: R.error };
      var n = asiAplicar_(R); if (n) R = asiConstruir_();          // recalcula sugerencias con lo recién registrado
      return { n: n, media: R.media.length, pub: asiPublicar_(R) };
    });
    Logger.log('ASI conciliación: ' + JSON.stringify(r));
  } catch (e) { Logger.log('ASI conciliación ERROR: ' + e); }
}

function asiSimular() {
  var t0 = Date.now(), R = asiConstruir_(); if (R.error) { Logger.log(R.error); return; }
  var porFuente = {}; R.alta.forEach(function (a) { var k = a.e.src + (a.grupo ? ' (grupo)' : ''); porFuente[k] = (porFuente[k] || 0) + 1; });
  Logger.log('ALTA (se registrarían): ' + R.alta.length + ' ' + JSON.stringify(porFuente) + ' · MEDIA: ' + R.media.length + ' · sin evidencia: ' + R.sinEv + ' · Kardex ' + (R.kardex ? 'OK' : 'NO DISPONIBLE') + ' · ' + (Date.now() - t0) + ' ms');
  R.alta.slice(0, 15).forEach(function (a) { Logger.log('  ' + a.c.id + ' · OC ' + a.c.oc + ' · ' + a.c.cod + ' · cita ' + a.c.fc + ' ' + a.c.q + ' u → ' + a.e.src + ' ' + a.e.f + ' ' + a.q + ' u'); });
}

function asiAplicarAhora() {
  var t0 = Date.now(), r = tevConLock_(function () { var R = asiConstruir_(); if (R.error) return { error: R.error }; var n = asiAplicar_(R); if (n) R = asiConstruir_(); return { registradas: n, media: R.media.length, sinEvidencia: R.sinEv, pub: asiPublicar_(R) }; });
  PropertiesService.getScriptProperties().setProperty(ASI.PROP_ULT, String(Date.now()));
  Logger.log(JSON.stringify(r) + ' · ' + (Date.now() - t0) + ' ms');
}

function asiDesactivar() { PropertiesService.getScriptProperties().setProperty(ASI.PROP, 'NO'); Logger.log('Conciliación automática APAGADA.'); }
function asiActivar() { PropertiesService.getScriptProperties().setProperty(ASI.PROP, 'SI'); Logger.log('Conciliación automática ENCENDIDA.'); }

/* Anula TODAS las entregas automáticas vigentes y devuelve cada cita a ASISTIO (si nadie la tocó después). */
function asiRevertirAutomatico() {
  var ss = SpreadsheetApp.getActiveSpreadsheet(), es = ss.getSheetByName(ENTREGAS_SHEET_NAME), sh = ss.getSheetByName(SOLICITUDES_SHEET_NAME);
  var ev = es.getDataRange().getValues(), ix = tr_colIndex_(sh), sv = sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).getValues();
  var ts = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd HH:mm:ss'), n = 0;
  for (var i = 1; i < ev.length; i++) {
    if (String(ev[i][9]).indexOf(ASI.POR) !== 0 || String(ev[i][7]).toUpperCase() === 'ANULADA') continue;
    var id = String(ev[i][1]).trim(), q = tevNum_(ev[i][5]) || 0;
    for (var r = 0; r < sv.length; r++) {
      if (String(sv[r][ix['ID_SOLICITUD']]).trim() !== id || normalizarCodigo_(sv[r][ix['COD_ABASTO']]) !== normalizarCodigo_(ev[i][3])) continue;
      if (String(sv[r][ix['USUARIO_ULT_CAMBIO']]).indexOf(ASI.POR) !== 0) break;      // alguien la tocó después: se deja
      var tot = (tevNum_(sv[r][ix['CANT_ENTREGADA']]) || 0) - q, base = tevNum_(sv[r][ix['CANT_SOLICITADA']]) || tevNum_(sv[r][ix['CANT_UNIDADES']]) || 0;
      sh.getRange(r + 2, COL_CANT_ENTREG, 1, 2).setValues([[Math.max(0, tot), Math.max(0, base - Math.max(0, tot))]]);
      sh.getRange(r + 2, COL_ESTADO_SOL).setValue('ASISTIO');
      sh.getRange(r + 2, COL_FECHA_ULTCAM, 1, 2).setValues([[ts, 'Torre de Control · reversión automática']]);
      es.getRange(i + 1, 6).setValue(0); es.getRange(i + 1, 8).setValue('ANULADA');
      es.getRange(i + 1, 9).setValue(String(ev[i][8]) + ' · ANULADA por reversión ' + ts + ' (' + q + ' u)');
      n++; break;
    }
  }
  SpreadsheetApp.flush(); try { bumpDataVersion_(); } catch (eB) {}
  Logger.log('Revertidas: ' + n);
}

/* ── rev. b · respuestas de Recepción (TEV_RESPUESTAS) ─────────────────────────────────────────── */
function asiRespuestas_() {
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(TEV.HOJA_RESP), out = { rech: {}, mant: {}, lista: [] };
  if (!sh || sh.getLastRow() < 2) return out;
  var v = sh.getDataRange().getValues(), h = v[0].map(function (x) { return String(x || '').trim().toUpperCase(); });
  var c = function (n) { return h.indexOf(n); }, tz = Session.getScriptTimeZone();
  for (var i = 1; i < v.length; i++) {
    if (String(v[i][c('N_DOCUMENTO')]) !== 'CITA') continue;
    var resp = String(v[i][c('RESPUESTA')]), k = String(v[i][c('ID')]) + '|' + tevFecha_(v[i][c('HASTA_ENTRADA')], tz) + '|' + Math.round(tevNum_(v[i][c('CANT_CONFIRMADA')]) || 0);
    if (resp === ASI.RECH) { out.rech[k] = { motivo: String(v[i][c('NIVEL')] || ''), por: String(v[i][c('POR')] || ''), fecha: tevFecha_(v[i][c('FECHA')], tz) }; }
    else if (resp === ASI.RESUG) delete out.rech[k];
    else if (resp === ASI.MANT) out.mant[String(v[i][c('NIVEL')] || '')] = 1;        // NIVEL = ID_ENTREGA|cantidad vista
  }
  Object.keys(out.rech).forEach(function (k) { var p = k.split('|'), o = out.rech[k]; out.lista.push({ id: p[0], f: p[1], q: Number(p[2]), motivo: o.motivo, por: o.por, fecha: o.fecha }); });
  return out;
}
function asiAnotar_(id, cod, resp, q, nivel, f, por) {
  var sh = tevHojaResp_();
  sh.appendRow([new Date(), id, 'CITA', cod, 'PANAMA', resp, q, nivel, f, por]);
}

/* ── rev. b · registradas solas cuya evidencia cambió o desapareció ───────────────────────────── */
function asiCambios_(R) {
  var es = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(ENTREGAS_SHEET_NAME); if (!es || es.getLastRow() < 2) return { auto: [], cambios: [] };
  var v = es.getDataRange().getValues(), tz = Session.getScriptTimeZone(), auto = [], cambios = [];
  for (var i = 1; i < v.length; i++) {
    var usr = String(v[i][9] || ''); if (usr.indexOf(ASI.POR) !== 0 || String(v[i][7]).toUpperCase() === 'ANULADA') continue;
    var idEnt = String(v[i][0]), id = String(v[i][1]), oc = tevOcSap_(v[i][2]), cod = normalizarCodigo_(v[i][3]), f = tevFecha_(v[i][4], tz), q = tevNum_(v[i][5]) || 0;
    var src = usr.indexOf('Kardex') >= 0 ? 'Kardex SAP-SAFIRO' : 'Entradas de recepción', grupo = /entrada única para (\d+)/.exec(String(v[i][8] || ''));
    var tsv = v[i][10]; tsv = (Object.prototype.toString.call(tsv) === '[object Date]') ? Utilities.formatDate(tsv, SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone(), 'yyyy-MM-dd HH:mm') : String(tsv || '').slice(0, 16);
    auto.push({ id: id, idEnt: idEnt, src: src, f: f, q: q, ts: tsv, nota: String(v[i][8] || '') });
    if (grupo) continue;                                              // en un grupo la entrada se reparte: no se compara 1 a 1
    var ev = R.EV[oc + '|' + cod], L = ev ? (src.indexOf('Kardex') === 0 ? ev.K : ev.E) : [], del = L.filter(function (e) { return e.f === f; });
    if (del.some(function (e) { return asiCerca_(e.q, q); })) continue;                  // sigue la misma entrada (otras del mismo día son de otras citas)
    var hay = del.length > 0, hoy = hay ? del.sort(function (a, b) { return Math.abs(a.q - q) - Math.abs(b.q - q); })[0].q : 0;
    if (R.RCH.mant[idEnt + '|' + Math.round(hoy)]) continue;          // Recepción ya dijo «Mantener» a este cambio
    cambios.push({ id: id, idEnt: idEnt, src: src, f: f, registrado: q, ahora: hay ? hoy : null });
  }
  return { auto: auto, cambios: cambios };
}

/* ── rev. b · JSON para el panel ──────────────────────────────────────────────────────────────── */
function asiPublicar_(R) {
  var props = PropertiesService.getScriptProperties(), token = props.getProperty('GH_TOKEN'); if (!token) return 'sin GH_TOKEN';
  var C = asiCambios_(R);
  var datos = {
    auto: C.auto.slice(-400), cambios: C.cambios,
    media: R.media.map(function (m) { return { id: m.c.id, src: m.e.src, f: m.e.f, q: m.e.q, citado: m.c.q, fc: m.c.fc, oc: m.c.oc }; }),
    rechazadas: R.RCH.lista,
    fuentes: { entradas: R.generadoEnt, kardex: R.generadoK }
  };
  var cuerpo = JSON.stringify(datos), huella = Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, cuerpo, Utilities.Charset.UTF_8));
  if (props.getProperty(ASI.PROP_HUELLA) === huella) return 'sin cambios';
  datos._meta = { generado: Utilities.formatDate(new Date(), 'America/Panama', 'yyyy-MM-dd HH:mm') + ' PTY', fuente: 'SIGUELO · conciliación de citas Asistió (Entradas de recepción y Kardex SAP-SAFIRO)' };
  var api = 'https://api.github.com/repos/' + SALDOS_GH_OWNER + '/' + SALDOS_GH_REPO + '/contents/' + ASI.GH_PATH;
  var hdr = { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json' }, sha = null;
  try { var g = UrlFetchApp.fetch(api + '?ref=' + SALDOS_GH_BRANCH, { method: 'get', headers: hdr, muteHttpExceptions: true }); if (g.getResponseCode() === 200) sha = JSON.parse(g.getContentText()).sha; } catch (eG) {}
  var pl = { message: 'Actualizar ' + ASI.GH_PATH + ' (' + datos._meta.generado + ')', content: Utilities.base64Encode(JSON.stringify(datos), Utilities.Charset.UTF_8), branch: SALDOS_GH_BRANCH };
  if (sha) pl.sha = sha;
  var p = UrlFetchApp.fetch(api, { method: 'put', headers: hdr, contentType: 'application/json', payload: JSON.stringify(pl), muteHttpExceptions: true });
  if (p.getResponseCode() === 200 || p.getResponseCode() === 201) { props.setProperty(ASI.PROP_HUELLA, huella); return 'publicado'; }
  return 'GitHub ' + p.getResponseCode();
}

/* ── rev. b · acciones del panel (enganche en doPostInterno_, como dvbPost_) ───────────────────────
   asiRechazar {id, cod, f, q, src, motivo, usuario}  · asiResugerir {id, cod, f, q, usuario}
   asiMantener {id, cod, idEnt, ahora, usuario}        · asiAjustar {id, idEnt, nueva, usuario}
   asiDeshacer {id, idEnt, usuario} */
function asiPost_(payload) {
  var a = String((payload && payload.action) || ''); if (a.indexOf('asi') !== 0) return null;
  var d = payload.data || {}, usr = String(d.usuario || 'Panel SÍGUELO');
  try {
    if (a === 'asiRechazar') { asiAnotar_(d.id, d.cod, ASI.RECH, Number(d.q) || 0, String(d.motivo || ''), String(d.f || ''), usr + ' · ' + String(d.src || '')); return { success: true }; }
    if (a === 'asiResugerir') { asiAnotar_(d.id, d.cod, ASI.RESUG, Number(d.q) || 0, '', String(d.f || ''), usr); return { success: true }; }
    if (a === 'asiMantener') { asiAnotar_(d.id, d.cod, ASI.MANT, Number(d.ahora) || 0, String(d.idEnt) + '|' + Math.round(Number(d.ahora) || 0), '', usr); return { success: true }; }
    if (a === 'asiAjustar' || a === 'asiDeshacer') return asiCorregir_(d.id, d.idEnt, a === 'asiAjustar' ? Number(d.nueva) : null, usr);
    return { success: false, error: 'Acción no reconocida.' };
  } catch (e) { return { success: false, error: String(e) }; }
}

/* Anula la entrega automática idEnt y, si viene «nueva», registra esa cantidad en su lugar. */
function asiCorregir_(id, idEnt, nueva, usr) {
  var ss = SpreadsheetApp.getActiveSpreadsheet(), es = ss.getSheetByName(ENTREGAS_SHEET_NAME), sh = ss.getSheetByName(SOLICITUDES_SHEET_NAME);
  var ev = es.getDataRange().getValues(), fe = -1;
  for (var i = 1; i < ev.length; i++) if (String(ev[i][0]) === String(idEnt) && String(ev[i][1]) === String(id)) { fe = i; break; }
  if (fe < 0) return { success: false, error: 'No se encontró la entrega ' + idEnt + '.' };
  if (String(ev[fe][7]).toUpperCase() === 'ANULADA') return { success: false, error: 'Esa entrega ya estaba anulada.' };
  var ix = tr_colIndex_(sh), sv = sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).getValues(), fs = -1;
  for (var r = 0; r < sv.length; r++) if (String(sv[r][ix['ID_SOLICITUD']]).trim() === String(id) && normalizarCodigo_(sv[r][ix['COD_ABASTO']]) === normalizarCodigo_(ev[fe][3])) { fs = r; break; }
  if (fs < 0) return { success: false, error: 'No se encontró la cita ' + id + '.' };
  var tz = Session.getScriptTimeZone(), ts = Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd HH:mm:ss'), q = tevNum_(ev[fe][5]) || 0;
  var base = tevNum_(sv[fs][ix['CANT_SOLICITADA']]) || tevNum_(sv[fs][ix['CANT_UNIDADES']]) || 0, tot = Math.max(0, (tevNum_(sv[fs][ix['CANT_ENTREGADA']]) || 0) - q);
  es.getRange(fe + 1, 6).setValue(0); es.getRange(fe + 1, 8).setValue('ANULADA');
  es.getRange(fe + 1, 9).setValue(String(ev[fe][8]) + ' · ANULADA ' + ts + ' por ' + usr + ' (' + q + ' u)' + (nueva != null ? ' · ajustada a ' + nueva + ' u' : ''));
  var estado = 'ASISTIO';
  if (nueva != null && nueva > 0) {
    tot += nueva; estado = tot >= base ? 'ENTREGADO' : 'AGENDADA';
    es.appendRow(['ENT-' + Utilities.formatDate(new Date(), tz, 'yyyyMMdd-HHmmss') + '-AJ', id, ev[fe][2], ev[fe][3], ev[fe][4], nueva, Math.max(0, base - tot), 'PARCIAL',
      'Ajuste a la entrada corregida · antes ' + q + ' u · ' + String(ev[fe][8]).split(' · ').slice(0, 2).join(' · '), usr, ts]);
  }
  sh.getRange(fs + 2, COL_CANT_ENTREG, 1, 2).setValues([[tot, Math.max(0, base - tot)]]);
  sh.getRange(fs + 2, COL_ESTADO_SOL).setValue(estado);
  sh.getRange(fs + 2, COL_FECHA_ULTCAM, 1, 2).setValues([[ts, usr]]);
  SpreadsheetApp.flush(); try { bumpDataVersion_(); } catch (eB) {}
  return { success: true, estado: estado, entregada: tot, saldo: Math.max(0, base - tot) };
}
