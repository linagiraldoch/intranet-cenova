/*
 * Intranet Cenova — servidor (Cloudflare Worker).
 *
 * - Entrega la página solo a quien tiene sesión (sin sesión: únicamente la pantalla de ingreso).
 * - Ingreso con contraseñas cifradas (PBKDF2-SHA256 + clave secreta del servidor "PEPPER").
 * - Sesión atada a la pestaña: cookie HttpOnly + clave de pestaña; vence por inactividad en el servidor.
 * - API de datos con reglas (quién puede qué), registro de auditoría.
 * - Correos (Resend) solo al equipo, lectura de documentos con IA (Anthropic) y resumen diario (cron).
 */

import { calcularAlertas } from './alertas.js';
import { revisarFacturaOrden } from './facturacion.js';

const COLECCIONES = ['cotizaciones', 'proyectos', 'eventos', 'cotizacionesProveedor', 'proveedores', 'solicitudesProv', 'clientes', 'ordenesCompra', 'prefacturas', 'finMovimientos', 'finGastosFijos', 'finAjustes', 'finConciliaciones', 'precios', 'inventario', 'documentos', 'soportes', 'docsEmpresa', 'fragmentos', 'ajustes'];
// Finanzas: solo administración puede leerlas o escribirlas. Al resto del equipo ni siquiera se le envían.
const COLECCIONES_ADMIN = ['finMovimientos', 'finGastosFijos', 'finAjustes', 'finConciliaciones'];
const soloAdmin = (col) => COLECCIONES_ADMIN.indexOf(col) !== -1;
// Administradores de la intranet (2026-12-02): los tres socios. Finanzas, costos y márgenes siguen siendo solo de
// gerencia (Lina, la única con admin = 1 en la base): s.gerencia. Ángel y Jorge ven los costos y márgenes pero no los cambian.
const ADMINISTRADORES = ['lmgiraldo', 'amberrocal', 'jlcantillo'];
// Responsables (2026-12-10): el nombre sale de una lista fija. Si llega «Angel», «ángel» o «Angel Berrocal», se guarda
// como «Ángel Berrocal», para que una misma persona no aparezca escrita de dos maneras. Un nombre ajeno al equipo no se toca.
const EQUIPO_RESPONSABLES = ['Lina Giraldo', 'Ángel Berrocal', 'Jorge Cantillo'];
const sinTildes = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
function nombreEquipo(v) {
  const k = sinTildes(v);
  if (!k) return '';
  for (const n of EQUIPO_RESPONSABLES) {
    const completo = sinTildes(n);
    const primero = completo.split(' ')[0];
    if (k === completo || k === primero || k.indexOf(primero + ' ') === 0) return n;
  }
  return String(v).trim();
}
const COLS_RESPONSABLE = ['cotizaciones', 'proyectos', 'ordenesCompra'];
// Limpieza de los datos que ya estaban guardados con el nombre escrito de otra forma (una vez por arranque; no cambia nada si ya están bien).
let responsablesRevisados = false;
async function unificarResponsables(env) {
  if (responsablesRevisados) return;
  responsablesRevisados = true;
  try {
    const marcas = COLS_RESPONSABLE.map(() => '?').join(',');
    const filas = (await env.DB.prepare(`SELECT col, id, data FROM docs WHERE col IN (${marcas}) AND json_extract(data, '$.responsable') IS NOT NULL`).bind(...COLS_RESPONSABLE).all()).results;
    const ahora = Date.now();
    const cambios = [];
    for (const f of filas) {
      const d = JSON.parse(f.data);
      const bien = nombreEquipo(d.responsable);
      if (bien === d.responsable) continue;
      d.responsable = bien;
      cambios.push(env.DB.prepare('UPDATE docs SET data = ?, actualizado = ? WHERE col = ? AND id = ?').bind(JSON.stringify(d), ahora, f.col, f.id));
      cambios.push(env.DB.prepare('INSERT INTO auditoria (ts, usuario, accion, col, doc_id, detalle, ip) VALUES (?,?,?,?,?,?,?)').bind(ahora, 'sistema', 'unificar_responsable', f.col, f.id, String(bien), ''));
    }
    for (let i = 0; i < cambios.length; i += 50) await env.DB.batch(cambios.slice(i, i + 50));
  } catch (e) { responsablesRevisados = false; }
}
// Lo que el cliente aprobó: no cambia mientras la cotización tenga una orden interna (ONT) activa.
const COT_FIJOS = ['items', 'personal', 'costosAdicionales', 'costingMode', 'ivaPct', 'aiuAdministracionPct', 'aiuImprevistosPct', 'aiuUtilidadPct', 'ivaBase',
  'condiciones', 'cliente', 'clienteNit', 'descripcion', 'valor', 'version', 'fecha', 'margenCat', 'margenPct', 'margenSobreVenta', 'proyectoId', 'vigenciaDias'];
/* Soportes (facturas, comprobantes, recibos): el archivo no viaja en la sincronización, se pide uno por uno.
   Los ligados a movimientos de Finanzas son privados: solo administración los ve o los cambia. */
/* Documentos de la empresa (RUT, certificación bancaria, cámara de comercio…): los sube solo administración
   y cada uno dice si lo ve todo el equipo ('todos') o solo administración ('admin'). */
const docVisible = (s, col, data) => s.gerencia || (!soloAdmin(col) && !(col === 'soportes' && data && data.privado) && !(col === 'docsEmpresa' && !s.admin && (!data || data.visibilidad !== 'todos')));
// Precios: todos los ven; costos, márgenes y precios solo los cambia administración.
// El equipo solo puede actualizar el stock y el contenido de los kits.
const PRECIOS_CAMPOS_EQUIPO = ['stock', 'stockNota', 'stockMin', 'ubicacion', 'familia', 'seccion', 'componentes', 'editadoPor', 'editadoEn'];
// Inventario: todos registran movimientos (entradas, salidas, conteos); solo administración los cambia o borra.
const COOKIE = 'cenova_sesion';
const MAX_INTENTOS = 5;
const BLOQUEO_MS = 15 * 60 * 1000;
const SESION_MAX_MS = 12 * 60 * 60 * 1000;
const TEMAS = ['light', 'dark', 'lavanda'];

/* ======================= utilidades ======================= */
const enc = new TextEncoder();
function b64(buf) { let s = ''; const a = new Uint8Array(buf); for (let i = 0; i < a.length; i++) s += String.fromCharCode(a[i]); return btoa(s); }
function b64url(buf) { return b64(buf).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
function aleatorio(n) { const a = new Uint8Array(n); crypto.getRandomValues(a); return a; }
async function sha256(txt) { return b64(await crypto.subtle.digest('SHA-256', enc.encode(txt))); }
function igualSeguro(a, b) {
  a = String(a || ''); b = String(b || '');
  let r = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) r |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return r === 0;
}
async function hashClave(env, clave, salB64, iter) {
  if (!env.PEPPER) throw new Error('Falta el secreto PEPPER');
  const hk = await crypto.subtle.importKey('raw', enc.encode(env.PEPPER), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const pre = await crypto.subtle.sign('HMAC', hk, enc.encode(clave));
  const k = await crypto.subtle.importKey('raw', pre, 'PBKDF2', false, ['deriveBits']);
  const sal = Uint8Array.from(atob(salB64), (c) => c.charCodeAt(0));
  return b64(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: sal, iterations: iter }, k, 256));
}
function claveValida(nueva, usuario) {
  if (typeof nueva !== 'string' || nueva.length < 10) return 'La contraseña debe tener al menos 10 caracteres.';
  if (nueva.length > 200) return 'La contraseña es demasiado larga.';
  if (!/[a-zA-Z]/.test(nueva) || !/[0-9]/.test(nueva)) return 'Usa letras y números.';
  if (usuario && nueva.toLowerCase().indexOf(usuario.toLowerCase()) !== -1) return 'La contraseña no puede contener tu usuario.';
  return '';
}
function leerCookie(req, nombre) {
  const c = req.headers.get('cookie') || '';
  const m = c.match(new RegExp('(?:^|;\\s*)' + nombre + '=([^;]+)'));
  return m ? m[1] : null;
}
const CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src https://fonts.gstatic.com",
  "img-src 'self' data: blob:",
  "connect-src 'self' https://cdnjs.cloudflare.com",
  "worker-src 'self' blob: https://cdnjs.cloudflare.com",
  "frame-src 'self' blob:",
  "object-src 'none'", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'"
].join('; ');
function seguridad(h) {
  h.set('Content-Security-Policy', CSP);
  h.set('X-Frame-Options', 'DENY');
  h.set('X-Content-Type-Options', 'nosniff');
  h.set('Referrer-Policy', 'no-referrer');
  h.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  h.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  h.set('X-Robots-Tag', 'noindex, nofollow');
  return h;
}
function json(data, status = 200, extra) {
  const h = seguridad(new Headers({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }));
  if (extra) for (const [k, v] of Object.entries(extra)) h.append(k, v);
  return new Response(JSON.stringify(data), { status, headers: h });
}
const err = (status, error, mensaje) => json({ error, mensaje }, status);
function ip(req) { return req.headers.get('cf-connecting-ip') || ''; }
async function auditar(env, usuario, accion, col, id, detalle, req) {
  try {
    await env.DB.prepare('INSERT INTO auditoria (ts, usuario, accion, col, doc_id, detalle, ip) VALUES (?,?,?,?,?,?,?)')
      .bind(Date.now(), usuario || null, accion, col || null, id || null, detalle ? String(detalle).slice(0, 500) : null, req ? ip(req) : null).run();
  } catch (e) { /* la auditoría nunca debe tumbar la operación */ }
}
/* ======================= lectura para la Agenda MH de Lina =======================
   Solo lectura de las colecciones que usa el radar de la agenda (sin archivos adjuntos).
   Se entra únicamente con la llave secreta AGENDA_TOKEN (la misma que tiene la agenda como
   INTRANET_TOKEN). Sin esa llave configurada, la ruta no existe. */
const AGENDA_COLS = ['cotizaciones', 'ordenesCompra', 'proyectos', 'clientes', 'cotizacionesProveedor', 'solicitudesProv', 'eventos', 'prefacturas', 'finGastosFijos', 'finMovimientos', 'finAjustes'];
// Devuelve una respuesta de error si la llave de la Agenda MH falta o no coincide; null si es válida.
async function agendaLlave(req, env) {
  if (!env.AGENDA_TOKEN || env.AGENDA_TOKEN.length < 32) return err(404, 'ruta', 'No encontrado.');
  const m = (req.headers.get('authorization') || '').match(/^Bearer\s+(\S+)$/);
  const dado = m ? await sha256(m[1]) : '', esperado = await sha256(env.AGENDA_TOKEN);
  let dif = dado.length ^ esperado.length;
  for (let i = 0; i < esperado.length; i++) dif |= (dado.charCodeAt(i) || 0) ^ esperado.charCodeAt(i);
  if (dif !== 0) {
    await auditar(env, null, 'agenda_llave_incorrecta', null, null, null, req);
    return err(401, 'llave', 'No autorizado.');
  }
  return null;
}

async function agendaCenova(req, env) {
  const no = await agendaLlave(req, env);
  if (no) return no;
  const r = await env.DB.prepare(`SELECT col, id, actualizado, json_remove(data, '$.archivoDatos') AS data FROM docs WHERE col IN (${AGENDA_COLS.map(() => '?').join(',')})`)
    .bind(...AGENDA_COLS).all();
  return json({ results: r.results || [] });
}

/* La Agenda MH responde los recordatorios de cotizaciones (2026-10-13). Solo puede cambiar el estado
   de una cotización por estos caminos, con los campos de cada uno; nada más. */
const AGENDA_ACCIONES = {
  iniciar:    { de: ['pendiente_armar'], a: 'en_proceso' },
  descartar:  { de: ['pendiente_armar'], a: 'rechazada' },
  reanudar:   { de: ['en_pausa'], a: 'en_proceso' },
  actualizar: { de: ['enviada'], a: 'en_proceso' },
  aprobar:    { de: ['enviada', 'en_proceso'], a: 'aprobada' },
  rechazar:   { de: ['enviada', 'en_proceso', 'en_pausa'], a: 'rechazada' }
};
const RECHAZO_MOTIVOS = ['precio', 'competencia', 'tiempo', 'presupuesto', 'alcance', 'sin_respuesta', 'otro'];
async function agendaCotizacion(req, env) {
  const no = await agendaLlave(req, env);
  if (no) return no;
  let b; try { b = await req.json(); } catch (e) { return err(400, 'formato', 'Solicitud inválida.'); }
  const id = b && String(b.id || ''), acc = AGENDA_ACCIONES[b && b.accion];
  if (!id || !idValido(id) || !acc) return err(400, 'formato', 'Acción no válida.');
  const fila = await env.DB.prepare("SELECT data FROM docs WHERE col = 'cotizaciones' AND id = ?").bind(id).first();
  if (!fila) return err(404, 'no_existe', 'La cotización no existe.');
  const c = JSON.parse(fila.data);
  if (acc.de.indexOf(c.estado) === -1) return err(409, 'estado', 'La cotización ya no está en ese estado (ahora: ' + c.estado + '). Actualiza la agenda.');
  const hoy = hoyBogota(), nota = String(b.nota || '').slice(0, 300).trim();
  const d = Object.assign({}, c, { estado: acc.a });
  if (acc.a === 'en_proceso') {
    Object.assign(d, { procesoDesde: hoy, pausaDesde: null, pausaRevisada: null });
    if (b.accion === 'iniciar') d.inicioDesdeAgenda = hoy;
    if (b.accion === 'actualizar') { d.actualizacionPedida = hoy; if (nota) d.actualizacionNota = nota; }
  } else d.procesoDesde = null;
  if (b.accion === 'aprobar') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(b.inicioEstimado || ''))) return err(400, 'fecha', 'Falta la fecha estimada de inicio.');
    Object.assign(d, { fechaAceptacion: c.fechaAceptacion || hoy, inicioEstimado: b.inicioEstimado, pausaDesde: null, pausaRevisada: null });
  }
  if (b.accion === 'rechazar') {
    if (RECHAZO_MOTIVOS.indexOf(b.motivo) === -1) return err(400, 'motivo', 'Elige el motivo del rechazo.');
    Object.assign(d, { rechazoMotivo: b.motivo, rechazoNota: nota, fechaRechazo: hoy, pausaDesde: null, pausaRevisada: null });
  }
  if (b.accion === 'descartar') Object.assign(d, { rechazoMotivo: 'descartada', rechazoNota: nota, fechaRechazo: hoy });
  const ahora = Date.now();
  await env.DB.prepare("UPDATE docs SET data = ?, actualizado = ?, actualizado_por = ? WHERE col = 'cotizaciones' AND id = ?")
    .bind(JSON.stringify(d), ahora, 'agenda-mh', id).run();
  await auditar(env, 'agenda-mh', 'agenda_' + b.accion, 'cotizaciones', id, c.numero || '', req);
  return json({ ok: true, id, estado: d.estado, act: ahora });
}

function inactividadMs(env) { return (Number(env.INACTIVIDAD_MIN) || 15) * 60000; }

/* ======================= sesión ======================= */
async function sesionDe(req, env, { exigirPestana = true, contarActividad = false } = {}) {
  const token = leerCookie(req, COOKIE);
  if (!token) return null;
  const th = await sha256(token);
  const s = await env.DB.prepare('SELECT s.*, u.nombre, u.email, u.admin, u.tema, u.debe_cambiar, u.activo FROM sesiones s JOIN usuarios u ON u.id = s.usuario_id WHERE s.token_hash = ?').bind(th).first();
  if (!s || !s.activo) return null;
  // (2026-12-02) Lina, Ángel y Jorge son administradores de la intranet. Esto da permisos dentro de la página
  // (Finanzas, costos, clientes…), no acceso al código: el código solo lo cambia Lina en GitHub.
  s.gerencia = !!s.admin;
  if (ADMINISTRADORES.indexOf(s.usuario_id) !== -1) s.admin = 1;
  const ahora = Date.now();
  if (ahora > s.expira || ahora - s.actividad > inactividadMs(env)) {
    await env.DB.prepare('DELETE FROM sesiones WHERE token_hash = ?').bind(th).run();
    return null;
  }
  if (exigirPestana) {
    const pk = req.headers.get('x-pestana');
    if (!pk || !igualSeguro(await sha256(pk), s.pestana_hash)) return null;
  }
  if (contarActividad) await env.DB.prepare('UPDATE sesiones SET actividad = ? WHERE token_hash = ?').bind(ahora, th).run();
  s.token_hash = th;
  return s;
}
// Max-Age explícito: algunos navegadores de iPhone (Opera, Edge, etc., sobre WKWebView) descartan
// las cookies de sesión sin vencimiento y el ingreso se quedaba en un bucle. La sesión sigue
// cerrándose en el servidor por inactividad (15 min) y exige la marca de la pestaña.
function cookieSesion(token) { return `${COOKIE}=${token}; Path=/; Max-Age=${SESION_MAX_MS / 1000}; HttpOnly; Secure; SameSite=Strict`; }
function cookieBorrar() { return `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`; }

/* ======================= ingreso ======================= */
async function login(req, env) {
  let body; try { body = await req.json(); } catch (e) { return err(400, 'formato', 'Solicitud inválida.'); }
  const usuario = String(body.usuario || '').trim().toLowerCase();
  const clave = String(body.clave || '');
  const incorrecto = () => err(401, 'credenciales', 'Usuario o contraseña incorrectos.');
  if (!usuario || !clave || clave.length > 200) return incorrecto();
  const u = await env.DB.prepare('SELECT * FROM usuarios WHERE id = ? OR lower(email) = ?').bind(usuario, usuario).first();
  const ahora = Date.now();
  if (!u || !u.activo) { await auditar(env, usuario, 'ingreso_fallido', null, null, 'usuario inexistente', req); return incorrecto(); }
  if (u.bloqueado_hasta > ahora) {
    return err(429, 'bloqueado', 'Demasiados intentos fallidos. Por seguridad la cuenta quedó bloqueada; intenta en ' + Math.ceil((u.bloqueado_hasta - ahora) / 60000) + ' minuto(s).');
  }
  let ok = false;
  if (u.hash) {
    ok = igualSeguro(await hashClave(env, clave, u.sal, u.iteraciones), u.hash);
  } else {
    let iniciales = {}; try { iniciales = JSON.parse(env.CLAVES_INICIALES || '{}'); } catch (e) { /* vacío */ }
    ok = !!iniciales[u.id] && igualSeguro(await sha256(clave), await sha256(String(iniciales[u.id])));
  }
  if (!ok) {
    const intentos = u.intentos + 1;
    const bloqueo = intentos >= MAX_INTENTOS ? ahora + BLOQUEO_MS : 0;
    await env.DB.prepare('UPDATE usuarios SET intentos = ?, bloqueado_hasta = ? WHERE id = ?').bind(bloqueo ? 0 : intentos, bloqueo, u.id).run();
    await auditar(env, u.id, bloqueo ? 'cuenta_bloqueada' : 'ingreso_fallido', null, null, null, req);
    return bloqueo ? err(429, 'bloqueado', 'Demasiados intentos fallidos. Por seguridad la cuenta quedó bloqueada 15 minutos.') : incorrecto();
  }
  const token = b64url(aleatorio(32)), pestana = b64url(aleatorio(24));
  await env.DB.batch([
    env.DB.prepare('UPDATE usuarios SET intentos = 0, bloqueado_hasta = 0, ultimo_ingreso = ? WHERE id = ?').bind(ahora, u.id),
    env.DB.prepare('DELETE FROM sesiones WHERE expira < ? OR actividad < ?').bind(ahora, ahora - inactividadMs(env)),
    env.DB.prepare('INSERT INTO sesiones (token_hash, pestana_hash, usuario_id, creada, actividad, expira, ip, agente) VALUES (?,?,?,?,?,?,?,?)')
      .bind(await sha256(token), await sha256(pestana), u.id, ahora, ahora, ahora + SESION_MAX_MS, ip(req), (req.headers.get('user-agent') || '').slice(0, 200))
  ]);
  await auditar(env, u.id, 'ingreso', null, null, null, req);
  return json({ ok: true, pestana, debeCambiar: !!u.debe_cambiar || !u.hash, nombre: u.nombre, tema: u.tema }, 200, { 'Set-Cookie': cookieSesion(token) });
}

async function cambiarClave(req, env) {
  const s = await sesionDe(req, env, { contarActividad: true });
  if (!s) {
    const tieneCookie = !!leerCookie(req, COOKIE), tienePestana = !!req.headers.get('x-pestana');
    await auditar(env, null, 'cambio_clave_fallido', null, null, 'sin sesión (cookie ' + (tieneCookie ? 'sí' : 'no') + ', pestaña ' + (tienePestana ? 'sí' : 'no') + ')', req);
    return err(401, 'sesion', 'Tu sesión venció. Ingresa de nuevo.');
  }
  const fallo = async (codigo, mensaje) => { await auditar(env, s.usuario_id, 'cambio_clave_fallido', null, null, codigo, req); return err(400, codigo, mensaje); };
  let body; try { body = await req.json(); } catch (e) { return err(400, 'formato', 'Solicitud inválida.'); }
  const u = await env.DB.prepare('SELECT * FROM usuarios WHERE id = ?').bind(s.usuario_id).first();
  const actual = String(body.actual || ''), nueva = String(body.nueva || '');
  let ok;
  if (u.hash) ok = igualSeguro(await hashClave(env, actual, u.sal, u.iteraciones), u.hash);
  else { let ini = {}; try { ini = JSON.parse(env.CLAVES_INICIALES || '{}'); } catch (e) { /* */ } ok = !!ini[u.id] && igualSeguro(actual, String(ini[u.id])); }
  if (!ok) return fallo('actual', 'La contraseña actual no es correcta.');
  const problema = claveValida(nueva, u.id);
  if (problema) return fallo('debil', problema);
  if (nueva === actual) return fallo('igual', 'La nueva contraseña debe ser distinta de la actual.');
  const sal = b64(aleatorio(16)), iter = Number(env.ITERACIONES) || 10000;
  const hash = await hashClave(env, nueva, sal, iter);
  await env.DB.batch([
    env.DB.prepare('UPDATE usuarios SET hash = ?, sal = ?, iteraciones = ?, debe_cambiar = 0, clave_cambiada = ? WHERE id = ?').bind(hash, sal, iter, Date.now(), u.id),
    // Al cambiar la contraseña se cierran las demás sesiones abiertas de esa persona.
    env.DB.prepare('DELETE FROM sesiones WHERE usuario_id = ? AND token_hash <> ?').bind(u.id, s.token_hash)
  ]);
  await auditar(env, u.id, 'cambio_clave', null, null, null, req);
  return json({ ok: true });
}

/* ======================= datos ======================= */
async function sync(req, env, s) {
  await unificarResponsables(env);
  const url = new URL(req.url);
  const desde = Math.max(0, (Number(url.searchParams.get('desde')) || 0) - 3000);
  const ahora = Date.now();
  const docs = await env.DB.prepare('SELECT col, id, data, actualizado FROM docs WHERE actualizado > ? AND col != \'fragmentos\'').bind(desde).all();
  const borr = desde ? await env.DB.prepare('SELECT col, id, ts FROM borrados WHERE ts > ?').bind(desde).all() : { results: [] };
  return json({
    ahora,
    docs: docs.results.map((d) => ({ col: d.col, id: d.id, act: d.actualizado, data: JSON.parse(d.data) }))
      .filter((d) => docVisible(s, d.col, d.data))
      .map((d) => { if (d.col === 'soportes' || d.col === 'docsEmpresa') delete d.data.datos; return d; }),
    borrados: borr.results.filter((b) => s.gerencia || !soloAdmin(b.col)).map((b) => ({ col: b.col, id: b.id }))
      // Un documento de la empresa que se pasó a "solo administración" se le quita al equipo
      .concat(s.admin ? [] : docs.results.filter((d) => d.col === 'docsEmpresa' && !docVisible(s, d.col, JSON.parse(d.data))).map((d) => ({ col: d.col, id: d.id })))
  });
}
function idValido(id) { return typeof id === 'string' && /^[A-Za-z0-9_\-.:@+~]{1,200}$/.test(id); }
async function escribir(req, env, s, col, id, metodo) {
  if (COLECCIONES.indexOf(col) === -1) return err(404, 'coleccion', 'Colección no permitida.');
  if (soloAdmin(col) && !s.gerencia) return err(403, 'regla', 'Las finanzas son solo para gerencia.');
  if (id && !idValido(id)) return err(400, 'id', 'Identificador inválido.');
  const actual = id ? await env.DB.prepare('SELECT data FROM docs WHERE col = ? AND id = ?').bind(col, id).first() : null;
  const previo = actual ? JSON.parse(actual.data) : null;
  if (col === 'docsEmpresa' && !s.admin) return err(403, 'regla', 'Los documentos de la empresa solo los sube o cambia administración.');
  // Ajustes de la intranet (2026-11-06): rentabilidad estándar de las cotizaciones. Todo el equipo los lee; solo administración los cambia.
  if (col === 'ajustes' && !s.gerencia) return err(403, 'regla', 'Los márgenes estándar solo los cambia gerencia.');
  if (col === 'soportes' && !s.gerencia && previo && previo.privado) return err(403, 'regla', 'Este soporte es de Finanzas: solo gerencia lo cambia.');
  if (col === 'soportes' && metodo === 'DELETE' && !s.admin && previo && previo.subidoPorId !== s.usuario_id) return err(403, 'regla', 'Solo quien subió el soporte (o administración) lo puede quitar.');
  const ahora = Date.now();

  if (col === 'precios' && !s.gerencia) {
    if (metodo === 'DELETE' || !previo) return err(403, 'regla', 'Solo gerencia crea o borra ítems de Precios.');
  }
  if (col === 'clientes' && !s.admin && metodo === 'DELETE') {
    return err(403, 'regla', 'Solo administración (Lina) borra clientes.');
  }
  if (col === 'documentos' && !s.admin && metodo === 'DELETE') return err(403, 'regla', 'Los documentos guardados solo los borra administración.');
  if (col === 'inventario' && !s.admin && (metodo === 'DELETE' || previo)) {
    return err(403, 'regla', 'Los movimientos de inventario no se cambian ni se borran: registra un conteo para corregir.');
  }
  if (metodo === 'DELETE') {
    if (col === 'ordenesCompra' && !s.admin) return err(403, 'regla', 'Las órdenes de compra no se borran: cámbiala a "Anulada".');
    if (col === 'prefacturas' && !s.admin) return err(403, 'regla', 'Las prefacturas no se borran: son un registro con número consecutivo.');
    if (previo && Array.isArray(previo.partes) && previo.partes.length < 40) {
      for (const pid of previo.partes) await env.DB.prepare('DELETE FROM docs WHERE col = ? AND id = ?').bind('fragmentos', String(pid)).run();
    }
    await env.DB.batch([
      env.DB.prepare('DELETE FROM docs WHERE col = ? AND id = ?').bind(col, id),
      env.DB.prepare('INSERT OR REPLACE INTO borrados (col, id, ts, usuario) VALUES (?,?,?,?)').bind(col, id, ahora, s.usuario_id)
    ]);
    await auditar(env, s.usuario_id, 'borrar', col, id, previo && previo.numero, req);
    return json({ ok: true, act: ahora });
  }

  let body; try { body = await req.json(); } catch (e) { return err(400, 'formato', 'Solicitud inválida.'); }
  let data = body && body.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return err(400, 'formato', 'Datos inválidos.');
  if (col === 'soportes' && !s.gerencia && data.privado) return err(403, 'regla', 'Los soportes de Finanzas solo los sube gerencia.');
  if (metodo === 'PATCH') {
    if (!previo) return err(404, 'no_existe', 'El registro no existe.');
    data = Object.assign({}, previo, data);
  }
  if (COLS_RESPONSABLE.indexOf(col) !== -1 && typeof data.responsable === 'string') data.responsable = nombreEquipo(data.responsable);
  if (col === 'precios' && !s.gerencia) {
    const llaves = new Set(Object.keys(previo).concat(Object.keys(data)));
    for (const k of llaves) {
      if (PRECIOS_CAMPOS_EQUIPO.indexOf(k) !== -1) continue;
      if (JSON.stringify(previo[k]) !== JSON.stringify(data[k])) return err(403, 'regla', 'Los costos, márgenes y precios solo los cambia gerencia. Tú puedes actualizar el stock y el contenido de los kits.');
    }
  }
  // Cualquiera crea clientes; el nombre y el NIT, una vez escritos, solo los corrige administración (si estaban vacíos, cualquiera los completa).
  if (col === 'clientes' && !s.admin && previo) {
    const nomCambia = String(previo.nombre || '').trim() && String(data.nombre || '').trim() !== String(previo.nombre || '').trim();
    const nitCambia = String(previo.nit || '').trim() && String(data.nit || '') !== String(previo.nit || '');
    if (nomCambia || nitCambia) return err(403, 'regla', 'El nombre y el NIT del cliente, una vez escritos, solo los cambia administración. Puedes completar los demás datos y los contactos.');
  }
  // La alerta comercial de un cliente (lista negra suave) solo la escribe administración; el resto la ve.
  if (col === 'clientes' && !s.admin && JSON.stringify((previo && previo.alerta) || null) !== JSON.stringify(data.alerta || null)) {
    return err(403, 'regla', 'La alerta comercial de un cliente solo la escribe administración.');
  }
  // Los números de registro (COT-xxxx, OC-xxxx, PF-xxxx) no se pueden cambiar una vez asignados.
  // Única excepción (2026-10-29): administración pasa una orden vieja OC-0001 a orden interna ONT-0001 (mismo consecutivo).
  const ocAOnt = col === 'ordenesCompra' && s.admin && previo && /^OC-\d+$/.test(String(previo.numero || '')) && data.numero === String(previo.numero).replace(/^OC-/, 'ONT-');
  // (2026-11-06) Versión de orden: administración puede dejar una orden con el número de la orden ANULADA de su misma
  // cotización, como versión siguiente (p. ej. ONT-0006 → ONT-0005 v2).
  let ocVersion = false;
  if (col === 'ordenesCompra' && s.admin && previo && previo.numero && data.numero !== previo.numero && Number(data.version) > 1 && data.cotizacionId === previo.cotizacionId) {
    const an = await env.DB.prepare("SELECT 1 FROM docs WHERE col = 'ordenesCompra' AND id <> ? AND json_extract(data, '$.numero') = ? AND json_extract(data, '$.cotizacionId') = ? AND json_extract(data, '$.estado') = 'anulada' LIMIT 1").bind(id, data.numero, data.cotizacionId).first();
    ocVersion = !!an;
  }
  if ((col === 'cotizaciones' || col === 'ordenesCompra' || col === 'prefacturas') && previo && previo.numero && data.numero !== previo.numero && !ocAOnt && !ocVersion) {
    return err(403, 'regla', 'El número de registro ' + previo.numero + ' no se puede modificar.');
  }
  // Orden interna (2026-10-29): lo que el cliente aprobó queda fijo. Una cotización con orden activa no cambia
  // su contenido ni su estado; una orden no cambia de cotización ni de valor, y una anulada no se reactiva.
  if (col === 'cotizaciones' && previo) {
    const ont = await env.DB.prepare("SELECT data FROM docs WHERE col = 'ordenesCompra' AND json_extract(data, '$.cotizacionId') = ? AND IFNULL(json_extract(data, '$.estado'), '') <> 'anulada' LIMIT 1").bind(id).first();
    if (ont) {
      const o = JSON.parse(ont.data), n = (v) => JSON.stringify(v === undefined ? null : v);
      // (2026-11-06) El costo de cada renglón es interno (el cliente no lo ve): administración lo puede cargar después
      // sin anular la orden, siempre que no cambie nada de lo que el cliente aprobó.
      const sinCosto = (items) => (Array.isArray(items) ? items : []).map((it) => { const x = Object.assign({}, it); delete x.costoUnit; delete x.costoCargadoDespues; return x; });
      const fijo = (obj, k) => (k === 'items' && s.gerencia ? sinCosto(obj[k]) : obj[k]);
      const cambio = COT_FIJOS.some((k) => n(fijo(previo, k)) !== n(fijo(data, k))) || (data.estado !== 'aprobada' && data.estado !== previo.estado);
      if (cambio) return err(403, 'regla', (previo.numero || 'La cotización') + ' está aprobada en la orden ' + (o.numero || '') + ': para cambiarla, anula la orden.');
    }
  }
  if (col === 'ordenesCompra' && previo) {
    if (previo.estado === 'anulada' && data.estado !== 'anulada') return err(403, 'regla', 'Una orden anulada no se reactiva: pasa la cotización a orden otra vez.');
    if (previo.estado !== 'anulada' && previo.cotizacionId && (data.cotizacionId !== previo.cotizacionId || (previo.valor != null && Number(data.valor) !== Number(previo.valor)))) {
      return err(403, 'regla', 'La orden ' + (previo.numero || '') + ' conserva la cotización y el valor que aprobó el cliente.');
    }
    // Responsable fijo (2026-11-06): quien la aprobó responde por la orden hasta el final. Solo administración lo corrige.
    if (!s.admin && previo.responsable && String(data.responsable || '') !== nombreEquipo(previo.responsable)) {
      return err(403, 'regla', 'El responsable de la orden ' + (previo.numero || '') + ' no se cambia: responde por ella hasta el final.');
    }
  }
  // Factura de una orden: el cliente debe tener todos los datos para facturar (o el motivo de cada faltante).
  if (col === 'soportes' && !previo && data.clase === 'factura' && /^oc:[A-Za-z0-9_-]+/.test(String(data.ref || ''))) {
    const msg = await revisarFacturaOrden(env, String(data.ref).split(':')[1]);
    if (msg) return err(409, 'regla', msg);
  }
  const txt = JSON.stringify(data);
  if (txt.length > 1800000) return err(413, 'tamano', 'El registro es demasiado grande (adjunto muy pesado).');
  if (!id) id = b64url(aleatorio(15)).replace(/[-_]/g, 'x').slice(0, 20);
  await env.DB.prepare('INSERT INTO docs (col, id, data, actualizado, actualizado_por) VALUES (?,?,?,?,?) ON CONFLICT(col, id) DO UPDATE SET data = excluded.data, actualizado = excluded.actualizado, actualizado_por = excluded.actualizado_por')
    .bind(col, id, txt, ahora, s.usuario_id).run();
  await env.DB.prepare('DELETE FROM borrados WHERE col = ? AND id = ?').bind(col, id).run();
  if (col !== 'eventos' || !data.auto) await auditar(env, s.usuario_id, previo ? 'editar' : 'crear', col, id, data.numero || data.titulo || data.nombre || data.proveedor || data.descripcion, req);
  return json({ ok: true, id, act: ahora });
}

async function importar(req, env, s) {
  if (!s.gerencia) return err(403, 'regla', 'Solo gerencia puede importar respaldos.');
  let body; try { body = await req.json(); } catch (e) { return err(400, 'formato', 'El archivo no es un respaldo válido.'); }
  const ahora = Date.now(); const stmts = [];
  for (const col of COLECCIONES) {
    for (const [id, data] of Object.entries(body[col] || {})) {
      if (!idValido(id) || !data || typeof data !== 'object') continue;
      stmts.push(env.DB.prepare('INSERT OR REPLACE INTO docs (col, id, data, actualizado, actualizado_por) VALUES (?,?,?,?,?)').bind(col, id, JSON.stringify(data), ahora, s.usuario_id));
    }
  }
  if (!stmts.length) return err(400, 'vacio', 'El archivo no trae datos de la intranet.');
  for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));
  await auditar(env, s.usuario_id, 'importar_respaldo', null, null, stmts.length + ' registros', req);
  return json({ ok: true, total: stmts.length });
}

/* ======================= correo e IA ======================= */
async function enviarResend(env, { to, subject, html, text, replyTo }) {
  if (!env.RESEND_API_KEY) { const e = new Error('Correo no configurado'); e.codigo = 'no_configurado'; throw e; }
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + env.RESEND_API_KEY },
    body: JSON.stringify({ from: env.CORREO_REMITENTE, to, subject, html, text, reply_to: replyTo })
  });
  if (!r.ok) { const e = new Error('Resend ' + r.status + ': ' + (await r.text()).slice(0, 200)); e.codigo = 'proveedor'; throw e; }
  return r.json();
}
async function correo(req, env, s) {
  let d; try { d = await req.json(); } catch (e) { return err(400, 'formato', 'Solicitud inválida.'); }
  const equipo = (await env.DB.prepare('SELECT lower(email) AS email FROM usuarios WHERE activo = 1').all()).results.map((x) => x.email);
  const to = (Array.isArray(d.to) ? d.to : [d.to]).map((x) => String(x || '').trim().toLowerCase()).filter(Boolean);
  if (!to.length || to.some((x) => equipo.indexOf(x) === -1)) return err(400, 'destinatarios', 'Los correos solo pueden ir a personas del equipo de Cenova.');
  const subject = String(d.subject || '').slice(0, 200), html = String(d.htmlBody || '').slice(0, 100000), text = String(d.body || '').slice(0, 50000);
  if (!subject || (!html && !text)) return err(400, 'formato', 'Falta el asunto o el mensaje.');
  try {
    const r = await enviarResend(env, { to, subject, html: html || undefined, text: text || undefined, replyTo: s.email });
    await auditar(env, s.usuario_id, 'correo', null, null, to.join(',') + ' · ' + subject, req);
    return json({ ok: true, id: r.id || null });
  } catch (e) {
    return err(e.codigo === 'no_configurado' ? 503 : 502, e.codigo === 'no_configurado' ? 'no_configurado' : 'proveedor', e.codigo === 'no_configurado' ? 'El envío de correos aún no está configurado.' : 'El servicio de correo no respondió.');
  }
}
function extraerJson(t) {
  t = String(t || '').trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  try { return JSON.parse(t); } catch (e) { /* sigue */ }
  const i = t.indexOf('{'), j = t.lastIndexOf('}');
  if (i !== -1 && j > i) { try { return JSON.parse(t.slice(i, j + 1)); } catch (e) { /* sigue */ } }
  return null;
}
async function leer(req, env, s) {
  if (!env.ANTHROPIC_API_KEY) return err(503, 'no_configurado', 'La lectura con IA aún no está configurada.');
  let d; try { d = await req.json(); } catch (e) { return err(400, 'formato', 'Solicitud inválida.'); }
  const prompt = String(d.prompt || '');
  if (!prompt || prompt.length > 80000) return err(400, 'formato', 'Documento vacío o demasiado largo.');
  const imgs = Array.isArray(d.images) ? d.images.slice(0, 4) : [];
  const tipos = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
  for (const im of imgs) if (!im || tipos.indexOf(im.mediaType) === -1 || typeof im.data !== 'string' || im.data.length > 7000000) return err(400, 'imagen', 'Imagen no válida (JPG, PNG o WEBP de hasta ~5 MB).');
  const content = imgs.map((im) => ({ type: 'image', source: { type: 'base64', media_type: im.mediaType, data: im.data } }));
  content.push({ type: 'text', text: prompt + '\n\nResponde únicamente con el objeto JSON, sin texto adicional.' });
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: env.MODELO_IA || 'claude-sonnet-5', max_tokens: 4096, messages: [{ role: 'user', content }] })
  });
  if (r.status === 429) return err(429, 'rate_limited', 'Límite de uso de la IA alcanzado; intenta en unos minutos.');
  if (!r.ok) return err(502, 'proveedor', 'El servicio de IA no respondió correctamente.');
  const out = await r.json();
  const resultado = extraerJson((out.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n'));
  if (!resultado) return err(502, 'formato_ia', 'La respuesta de la IA no vino en el formato esperado.');
  await auditar(env, s.usuario_id, 'lectura_ia', null, null, null, req);
  return json({ ok: true, resultado });
}

/* ======================= resumen diario ======================= */
function hoyBogota() { return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()); }
function sumarDias(iso, n) { const d = new Date(iso + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
function fechaLarga(iso) { return new Intl.DateTimeFormat('es-CO', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long' }).format(new Date(iso + 'T12:00:00Z')); }
function esc(v) { return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
async function resumenDiario(env) {
  const hoy = hoyBogota(), en3 = sumarDias(hoy, 3);
  const eventos = (await env.DB.prepare("SELECT data FROM docs WHERE col = 'eventos'").all()).results.map((r) => JSON.parse(r.data))
    .filter((e) => e.fecha && e.estado !== 'cancelado' && e.estado !== 'cumplido');
  const usuarios = (await env.DB.prepare('SELECT id, nombre, email, admin FROM usuarios WHERE activo = 1').all()).results;
  let enviados = 0;
  for (const u of usuarios) {
    // Desde el 2026-10-11 administración (Lina) no recibe el resumen: lo lleva en la Agenda MH.
    if (u.admin) continue;
    const mios = eventos.filter((e) => u.admin || e.creadoPorId === u.id || (Array.isArray(e.apoyo) && e.apoyo.indexOf(u.nombre) !== -1));
    const hoyL = mios.filter((e) => e.fecha === hoy).sort((a, b) => String(a.hora || '').localeCompare(String(b.hora || '')));
    const venc = mios.filter((e) => e.auto && e.fecha < hoy && e.tipo !== 'instalacion').sort((a, b) => a.fecha.localeCompare(b.fecha));
    const prox = mios.filter((e) => e.fecha > hoy && e.fecha <= en3).sort((a, b) => a.fecha.localeCompare(b.fecha));
    if (!hoyL.length && !venc.length && !prox.length) continue;
    const dias = (e) => Math.round((new Date(hoy) - new Date(e.fecha)) / 86400000);
    const fila = (e, extra) => `<tr><td style="padding:8px 0;border-bottom:1px solid #eef1f5;"><strong>${esc(e.titulo || 'Evento')}</strong>${e.hora ? ' · ' + esc(e.hora) : ''}${extra || ''}<br><span style="color:#5b6b80;font-size:13px;">${esc(e.cliente || '')}${e.motivo ? ' — ' + esc(e.motivo) : ''}</span></td></tr>`;
    const bloque = (t, l, f) => l.length ? `<h3 style="color:#173a73;margin:22px 0 6px;font-size:15px;">${t} (${l.length})</h3><table style="width:100%;border-collapse:collapse;font-size:14px;">${l.map(f).join('')}</table>` : '';
    const html = `<div style="font-family:Arial,Helvetica,sans-serif;color:#16233a;max-width:640px;"><p>Hola ${esc(u.nombre.split(' ')[0])}, esta es tu agenda de Cenova para hoy, ${esc(fechaLarga(hoy))}.</p>
      ${bloque('Hoy', hoyL, (e) => fila(e))}${bloque('Vencidos sin atender', venc, (e) => fila(e, ` <span style="color:#b93b3b;font-weight:bold;">· vencido hace ${dias(e)} día(s)</span>`))}${bloque('Próximos 3 días', prox, (e) => fila(e, ` · ${esc(fechaLarga(e.fecha))}`))}
      <p style="margin-top:22px;"><a href="${esc(env.INTRANET_URL)}" style="color:#2456a6;">Abrir la Intranet Cenova</a></p></div>`;
    const text = [`Agenda Cenova — ${fechaLarga(hoy)}`, ...hoyL.map((e) => `HOY: ${e.titulo}${e.hora ? ' ' + e.hora : ''}`), ...venc.map((e) => `VENCIDO (${dias(e)} d): ${e.titulo}`), ...prox.map((e) => `${e.fecha}: ${e.titulo}`), '', env.INTRANET_URL].join('\n');
    try {
      await enviarResend(env, { to: [u.email], subject: `Agenda Cenova — ${fechaLarga(hoy)}: ${hoyL.length} para hoy${venc.length ? `, ${venc.length} vencidos` : ''}`, html, text });
      enviados++;
    } catch (e) { console.log('resumen: no se pudo enviar a', u.id, e.message); }
  }
  await auditar(env, 'sistema', 'resumen_diario', null, null, enviados + ' correo(s)');
  return enviados;
}

/* Alertas de vencidos (2026-10-29): corre con el resumen diario; ver worker/alertas.js */
async function alertasVencidos(env) {
  const leer = async (col) => (await env.DB.prepare('SELECT id, data FROM docs WHERE col = ?').bind(col).all()).results.map((r) => ({ id: r.id, d: JSON.parse(r.data) }));
  const eventos = (await leer('eventos')).map((x) => x.d);
  const origenes = {};
  for (const x of await leer('cotizaciones')) origenes['c:' + x.id] = x.d;
  for (const x of await leer('ordenesCompra')) origenes['o:' + x.id] = x.d;
  const usuarios = (await env.DB.prepare('SELECT id, nombre, email, admin FROM usuarios WHERE activo = 1').all()).results;
  const correos = calcularAlertas({ eventos, origenes, usuarios, hoy: hoyBogota(), url: env.INTRANET_URL });
  let enviados = 0;
  for (const c of correos) {
    try { await enviarResend(env, c); enviados++; } catch (e) { console.log('alerta: no se pudo enviar a', c.to.join(','), e.message); }
  }
  await auditar(env, 'sistema', 'alertas_vencidos', null, null, enviados + ' correo(s)');
  return enviados;
}

/* ======================= enrutador ======================= */
async function pagina(env, req, ruta) {
  const url = new URL(req.url); url.pathname = ruta;
  const r = await env.ASSETS.fetch(new Request(url.toString(), { headers: req.headers }));
  const h = seguridad(new Headers(r.headers));
  if (ruta.endsWith('.html') || ruta.endsWith('.js')) h.set('cache-control', 'no-store');
  return new Response(r.body, { status: r.status, headers: h });
}
const redir = (to) => new Response(null, { status: 302, headers: seguridad(new Headers({ location: to, 'cache-control': 'no-store' })) });

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const p = url.pathname;
    try {
      /* --- API --- */
      if (p.startsWith('/api/')) {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          // Protección CSRF: el navegador solo permite este encabezado desde la propia página.
          if (req.headers.get('x-cenova') !== '1') return err(403, 'origen', 'Solicitud no permitida.');
        }
        if (p === '/api/agenda/cenova' && req.method === 'GET') return await agendaCenova(req, env);
        if (p === '/api/agenda/cenova/cotizacion' && req.method === 'POST') return await agendaCotizacion(req, env);
        if (p === '/api/login' && req.method === 'POST') return await login(req, env);
        if (p === '/api/logout' && req.method === 'POST') {
          const t = leerCookie(req, COOKIE);
          if (t) await env.DB.prepare('DELETE FROM sesiones WHERE token_hash = ?').bind(await sha256(t)).run();
          return json({ ok: true }, 200, { 'Set-Cookie': cookieBorrar() });
        }
        if (p === '/api/clave' && req.method === 'POST') return await cambiarClave(req, env);

        const activo = req.headers.get('x-actividad') === '1';
        const s = await sesionDe(req, env, { contarActividad: activo });
        if (!s) return err(401, 'sesion', 'Tu sesión venció. Ingresa de nuevo.');
        if (p === '/api/me') return json({ id: s.usuario_id, nombre: s.nombre, email: s.email, admin: !!s.admin, gerencia: !!s.gerencia, tema: s.tema, debeCambiar: !!s.debe_cambiar, inactividadMin: Number(env.INACTIVIDAD_MIN) || 15 });
        if (s.debe_cambiar) return err(403, 'cambio_clave', 'Debes cambiar tu contraseña antes de continuar.');
        if (p === '/api/tema' && req.method === 'POST') {
          const { tema } = await req.json().catch(() => ({}));
          if (TEMAS.indexOf(tema) === -1) return err(400, 'tema', 'Tema inválido.');
          await env.DB.prepare('UPDATE usuarios SET tema = ? WHERE id = ?').bind(tema, s.usuario_id).run();
          return json({ ok: true });
        }
        if (p === '/api/sync' && req.method === 'GET') return await sync(req, env, s);
        if (p === '/api/importar' && req.method === 'POST') return await importar(req, env, s);
        if (p === '/api/correo' && req.method === 'POST') return await correo(req, env, s);
        if (p === '/api/leer' && req.method === 'POST') return await leer(req, env, s);
        const m = p.match(/^\/api\/docs\/([A-Za-z]+)(?:\/([^/]+))?$/);
        if (m) {
          const col = m[1], id = m[2] ? decodeURIComponent(m[2]) : null;
          if (req.method === 'POST' && !id) return await escribir(req, env, s, col, null, 'PUT');
          if (req.method === 'GET' && id && col === 'fragmentos') {
            const r = await env.DB.prepare('SELECT data FROM docs WHERE col = ? AND id = ?').bind(col, id).first();
            if (!r) return err(404, 'no_existe', 'Falta una parte del archivo.');
            return json({ ok: true, data: JSON.parse(r.data) });
          }
          if (req.method === 'GET' && id && (col === 'soportes' || col === 'docsEmpresa')) {
            const r = await env.DB.prepare('SELECT data FROM docs WHERE col = ? AND id = ?').bind(col, id).first();
            const d = r ? JSON.parse(r.data) : null;
            if (!d || !docVisible(s, col, d)) return err(404, 'no_existe', 'El soporte no existe.');
            return json({ ok: true, data: d });
          }
          if (id && (req.method === 'PUT' || req.method === 'PATCH' || req.method === 'DELETE')) return await escribir(req, env, s, col, id, req.method);
        }
        return err(404, 'ruta', 'No encontrado.');
      }

      /* --- Páginas --- */
      if (p === '/login' || p === '/login.html') return await pagina(env, req, '/login.html');
      if (p === '/login.js' || p === '/favicon.ico') return await pagina(env, req, p);
      // Archivos para anclar la intranet a la pantalla de inicio (no tienen datos privados).
      if (p === '/manifest.webmanifest' || p === '/apple-touch-icon.png' || p === '/icon-192.png' || p === '/icon-512.png' || p === '/icon-maskable-512.png') {
        const r = await pagina(env, req, p);
        const h = new Headers(r.headers);
        if (p.endsWith('.webmanifest')) { h.set('content-type', 'application/manifest+json; charset=utf-8'); h.set('cache-control', 'no-cache'); }
        else h.set('cache-control', 'public, max-age=604800');
        return new Response(r.body, { status: r.status, headers: h });
      }
      // Todo lo demás (el panel y sus archivos) exige una sesión válida.
      const s = await sesionDe(req, env, { exigirPestana: false });
      if (!s || s.debe_cambiar) return redir('/login');
      if (p === '/' || p === '/index.html') return await pagina(env, req, '/index.html');
      if (p === '/app.js') return await pagina(env, req, '/app.js');
      // Formatos en Word para descargar (solo con sesión)
      if (/^\/formatos\/CNV-FR-\d{2}_[A-Za-z0-9-]+\.docx$/.test(p)) {
        const r = await pagina(env, req, p);
        if (r.status !== 200) return redir('/');
        const h = new Headers(r.headers);
        h.set('content-type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
        h.set('content-disposition', 'attachment; filename="' + p.split('/').pop() + '"');
        h.set('cache-control', 'private, no-cache');
        return new Response(r.body, { status: 200, headers: h });
      }
      // Librería para generar los PDF (cotizaciones, prefacturas, informes) dentro del navegador.
      if (p === '/html2pdf.bundle.min.js') {
        const r = await pagina(env, req, p);
        const h = new Headers(r.headers); h.set('cache-control', 'private, max-age=604800');
        return new Response(r.body, { status: r.status, headers: h });
      }
      return redir('/');
    } catch (e) {
      console.log('Error', p, e && e.stack || e);
      return err(500, 'servidor', 'Error interno del servidor.');
    }
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(Promise.allSettled([resumenDiario(env), alertasVencidos(env)]));
  }
};
