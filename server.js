// ============================================================
//  NOCHE DE GENIOS · Club GEI
//  Servidor que conecta la consola, el proyector y los celulares.
//
//  /           → consola del conductor (pide PIN)
//  /pantalla   → proyector
//  /jugar      → celular de cada equipo
//  /tarjetas   → tarjetas del tesoro para imprimir (pide PIN)
//
//  La consola es la que lleva el juego: el servidor solo reparte
//  el estado a todos y le pasa a la consola lo que mandan los celulares.
// ============================================================
const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { Server } = require('socket.io');
const qrcode = require('qrcode-generator');

const PORT = process.env.PORT || 3000;
const PIN = process.env.PIN || 'genio2026';
const BASE_URL = (process.env.BASE_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/$/, '');
const SPOTIFY_ID = process.env.SPOTIFY_CLIENT_ID || '';
const SPOTIFY_SECRET = process.env.SPOTIFY_CLIENT_SECRET || '';
const DIR_DATOS = path.join(__dirname, 'datos');
const DIR_FOTOS = path.join(DIR_DATOS, 'fotos');
const DIR_IMAGENES = path.join(DIR_DATOS, 'imagenes');
fs.mkdirSync(DIR_FOTOS, { recursive: true });
fs.mkdirSync(DIR_IMAGENES, { recursive: true });

// ---------- Datos guardados (por si se reinicia el servidor) ----------
function leer(nombre) {
  try { return JSON.parse(fs.readFileSync(path.join(DIR_DATOS, nombre), 'utf8')); } catch (e) { return null; }
}
// ---------- Guardado en la nube (Upstash Redis, gratis) ----------
// En el plan gratis de Render el disco se borra cuando el servidor se reinicia.
// Si están UPSTASH_REDIS_REST_URL y UPSTASH_REDIS_REST_TOKEN, todo se guarda también en la nube
// y al arrancar se recupera de ahí.
const NUBE_URL = (process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/$/, '');
const NUBE_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || '';
const NUBE_PREFIJO = 'lgn:';
const EN_LA_NUBE = ['estado.json', 'contenido.json', 'respaldo.json', 'inscripciones.json', 'publicos.json', 'cerrado.json'];
async function nube(cmd) {
  const r = await fetch(NUBE_URL, { method: 'POST', headers: { Authorization: 'Bearer ' + NUBE_TOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify(cmd) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || d.error) throw new Error(d.error || ('HTTP ' + r.status));
  return d.result;
}
const timers = {};
function guardar(nombre, datos) {
  clearTimeout(timers[nombre]);
  timers[nombre] = setTimeout(() => {
    const txt = JSON.stringify(datos);
    fs.writeFile(path.join(DIR_DATOS, nombre), txt, () => {});
    if (NUBE_URL && NUBE_TOKEN && EN_LA_NUBE.includes(nombre)) nube(['SET', NUBE_PREFIJO + nombre, txt]).catch(e => console.log('No se pudo guardar en la nube:', nombre, e.message));
  }, 500);
}
async function traerDeLaNube() {
  if (!NUBE_URL || !NUBE_TOKEN) { console.log('  Sin guardado en la nube (faltan UPSTASH_REDIS_REST_URL y UPSTASH_REDIS_REST_TOKEN).'); return; }
  try {
    const vals = await nube(['MGET'].concat(EN_LA_NUBE.map(n => NUBE_PREFIJO + n)));
    let n = 0;
    EN_LA_NUBE.forEach((nombre, i) => {
      if (!vals || vals[i] == null) return;
      fs.writeFileSync(path.join(DIR_DATOS, nombre), vals[i]); n++;
    });
    console.log('  Guardado en la nube: se recuperaron ' + n + ' archivos.');
  } catch (e) { console.log('  No se pudo leer la nube:', e.message); }
}
let ultimoEstado, contenido, respaldo, insc, cerrado = false;   // cerrado: terminó la noche, solo queda la consola
function cargarDatos() {
  ultimoEstado = leer('estado.json');   // lo que ven proyector y celulares
  cerrado = !!(leer('cerrado.json') || {}).cerrado;
  contenido = leer('contenido.json');   // preguntas, desafíos y tesoro (privado)
  respaldo = leer('respaldo.json');     // estado completo de la consola (privado)
  // Inscripción previa (la consola además tiene una copia)
  insc = leer('inscripciones.json') || {};
  insc.cfg = Object.assign({ abierta: true, fecha: '', texto: '' }, insc.cfg || {});
  insc.lista = Array.isArray(insc.lista) ? insc.lista : [];
  Object.keys(publicos).forEach(k => delete publicos[k]);
  Object.assign(publicos, leer('publicos.json') || {});
}

// ---------- Dirección pública para los QR ----------
function ipLocal() {
  const ips = [];
  for (const lista of Object.values(os.networkInterfaces())) {
    for (const i of lista || []) if ((i.family === 'IPv4' || i.family === 4) && !i.internal) ips.push(i.address);
  }
  return ips.find(ip => ip.startsWith('192.168.')) || ips.find(ip => ip.startsWith('10.')) || ips[0] || 'localhost';
}
function baseUrl(req) {
  if (BASE_URL) return BASE_URL;
  let host = req.headers.host || ('localhost:' + PORT);
  if (/^(localhost|127\.)/.test(host)) host = ipLocal() + ':' + PORT;
  const proto = (req.headers['x-forwarded-proto'] || 'http').split(',')[0];
  return proto + '://' + host;
}
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function qrSvg(texto) {
  const q = qrcode(0, 'M'); q.addData(texto); q.make();
  return q.createSvgTag({ cellSize: 6, margin: 2, scalable: true });
}

// ---------- Web ----------
const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 6e6 });
const pagina = (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html'));

const PAGINA_GRACIAS = '<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>La gran noche de la familia GEI</title><style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0A3D5C;color:#fff;font-family:system-ui,sans-serif;text-align:center;padding:24px;box-sizing:border-box}img{width:120px}h1{font-size:28px;margin:16px 0 8px}p{font-size:18px;color:#cfe0ec;margin:0}</style></head><body><div><img src="/club-logo-gei.png" alt="Club GEI"><h1>¡Gracias por venir! 💙</h1><p>La gran noche de la familia GEI terminó.<br>Nos vemos la próxima.</p></div></body></html>';
app.get(['/pantalla', '/jugar', '/jueces', '/botonera', '/cuatro.html', '/inscripcion'], (req, res, next) => { if (!cerrado) return next(); res.set('Cache-Control', 'no-store'); res.send(PAGINA_GRACIAS); });
app.get(['/', '/pantalla', '/jugar', '/jueces', '/botonera'], pagina);
// La página de confirmación lleva la vista previa del flyer para cuando se comparte por WhatsApp
let htmlInscripcion = null;
app.get('/inscripcion', (req, res) => {
  const base = baseUrl(req);
  if (!htmlInscripcion) htmlInscripcion = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
  const og = `<meta property="og:title" content="¡Una noche para celebrar juntos! · Confirmá tu asistencia">
<meta property="og:description" content="Jueves 3 de diciembre, 20 hs, Anexo Niceto. Juegos, sorteos, música y regalos. Club GEI.">
<meta property="og:image" content="${esc(base)}/flyer.jpg">
<meta property="og:type" content="website">
<meta name="twitter:card" content="summary_large_image">`;
  res.set('Cache-Control', 'no-cache');
  res.send(htmlInscripcion.replace('</head>', og + '\n</head>').replace(/<title>[^<]*<\/title>/, '<title>Confirmá tu asistencia · Club GEI</title>'));
});
app.get('/sw.js', (req, res) => { res.set('Cache-Control', 'no-cache'); res.sendFile(path.join(__dirname, 'public', 'sw.js')); });
app.get('/vendor/qrcode.js', (req, res) => res.sendFile(require.resolve('qrcode-generator')));
app.get('/api/info', (req, res) => res.json({ base: baseUrl(req) }));
app.use('/fotos', express.static(DIR_FOTOS, { maxAge: '1d' }));
app.use('/imagenes', express.static(DIR_IMAGENES, { maxAge: '7d' }));
// Fotos de los premios: se bajan una vez de Mercado Libre y se sirven desde acá (sin depender del celular/compu)
const cacheFotos = new Map();
app.get('/premios-ml/:id.webp', async (req, res) => {
  const id = String(req.params.id || '').replace(/[^\w-]/g, '');
  try {
    let f = cacheFotos.get(id);
    if (!f) {
      const r = await fetch('https://http2.mlstatic.com/D_NQ_NP_2X_' + id + '-F.webp');
      if (!r.ok) throw new Error('ml ' + r.status);
      f = { tipo: r.headers.get('content-type') || 'image/webp', buf: Buffer.from(await r.arrayBuffer()) };
      cacheFotos.set(id, f);
    }
    res.set('Content-Type', f.tipo); res.set('Cache-Control', 'public, max-age=604800'); res.send(f.buf);
  } catch (e) { res.status(404).end(); }
});
app.use(express.static(path.join(__dirname, 'public')));

// ---------- Spotify: la cuenta del organizador, para sumar a la playlist los temas que eligen los jugadores ----------
const sp = { refresh: '', access: '', vence: 0, usuario: '', playlist: null };
const tickets = new Map();   // ticket de un solo uso que la consola pide para conectar Spotify
const estados = new Map();   // "state" del login de Spotify → base para volver
function spEstado() {
  return { configurado: !!(SPOTIFY_ID && SPOTIFY_SECRET), conectado: !!sp.refresh, usuario: sp.usuario, playlist: sp.playlist };
}
function avisarConsola() { io.to('consola').emit('spotifyEstado', spEstado()); }
async function spToken(form) {
  const r = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: 'Basic ' + Buffer.from(SPOTIFY_ID + ':' + SPOTIFY_SECRET).toString('base64') },
    body: new URLSearchParams(form)
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.access_token) throw new Error(d.error_description || d.error || ('HTTP ' + r.status));
  sp.access = d.access_token; sp.vence = Date.now() + (d.expires_in || 3600) * 1000 - 60000;
  if (d.refresh_token && d.refresh_token !== sp.refresh) { sp.refresh = d.refresh_token; io.to('consola').emit('spotifyRefresh', sp.refresh); }
}
async function spAcceso() {
  if (!sp.refresh) throw new Error('Spotify no está conectado.');
  if (!sp.access || Date.now() > sp.vence) await spToken({ grant_type: 'refresh_token', refresh_token: sp.refresh });
  return sp.access;
}
async function spApi(metodo, ruta, cuerpo) {
  const pedir = async () => fetch('https://api.spotify.com/v1' + ruta, {
    method: metodo,
    headers: Object.assign({ Authorization: 'Bearer ' + await spAcceso() }, cuerpo ? { 'Content-Type': 'application/json' } : {}),
    body: cuerpo ? JSON.stringify(cuerpo) : undefined
  });
  let r = await pedir();
  if (r.status === 401) { sp.access = ''; r = await pedir(); }
  const d = r.status === 204 ? {} : await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error((d.error && d.error.message) || ('HTTP ' + r.status)); e.status = r.status; throw e; }
  return d;
}
async function spUsuario() { try { const me = await spApi('GET', '/me'); sp.usuario = me.display_name || me.id || ''; } catch (e) { } }

app.get('/spotify/conectar', (req, res) => {
  const t = String(req.query.t || '');
  if (!tickets.has(t)) return res.status(403).send('El enlace venció. Volvé a la consola y tocá "Conectar Spotify" de nuevo.');
  tickets.delete(t);
  if (!SPOTIFY_ID || !SPOTIFY_SECRET) return res.send('Falta configurar SPOTIFY_CLIENT_ID y SPOTIFY_CLIENT_SECRET en el servidor.');
  const state = crypto.randomBytes(12).toString('hex');
  const base = baseUrl(req);
  estados.set(state, base); setTimeout(() => estados.delete(state), 10 * 60000);
  res.redirect('https://accounts.spotify.com/authorize?' + new URLSearchParams({
    response_type: 'code', client_id: SPOTIFY_ID, state,
    scope: 'playlist-modify-public playlist-modify-private playlist-read-private playlist-read-collaborative user-read-playback-state user-modify-playback-state user-read-currently-playing', redirect_uri: base + '/spotify/callback'
  }));
});
app.get('/spotify/callback', async (req, res) => {
  const base = estados.get(String(req.query.state || ''));
  const fin = (titulo, txt) => res.send(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Spotify</title>
    <body style="font-family:system-ui;display:grid;place-items:center;min-height:90vh;text-align:center"><div><h2>${esc(titulo)}</h2><p>${esc(txt)}</p></div></body>`);
  if (!base) return fin('No se pudo conectar', 'El pedido venció. Volvé a la consola y probá de nuevo.');
  estados.delete(String(req.query.state));
  if (req.query.error || !req.query.code) return fin('No se conectó Spotify', 'Se canceló el permiso. Podés cerrar esta ventana.');
  try {
    sp.refresh = '';
    await spToken({ grant_type: 'authorization_code', code: String(req.query.code), redirect_uri: base + '/spotify/callback' });
    await spUsuario();
    avisarConsola();
    fin('✅ Spotify conectado', 'Ya podés cerrar esta ventana y volver a la consola.');
  } catch (e) { fin('No se pudo conectar', String(e.message || e)); }
});

app.get('/tarjetas', (req, res) => {
  if (req.query.pin !== PIN) {
    return res.send(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
      <title>Tarjetas del tesoro</title><body style="font-family:system-ui;display:grid;place-items:center;min-height:90vh">
      <form><h2>Tarjetas del tesoro</h2><p>Ingresá el PIN de la consola:</p>
      <input name="pin" type="password" style="font-size:18px;padding:8px"> <button style="font-size:18px">Ver</button></form></body>`);
  }
  const base = baseUrl(req);
  const tesoro = (contenido && contenido.tesoro) || [];
  const tarjetas = tesoro.map((q, i) => `
    <div class="t">${qrSvg(base + '/jugar?tesoro=' + encodeURIComponent(q.codigo))}
      <h2>🔎 Tesoro #${i + 1}</h2><div class="cod">${esc(q.codigo)}</div>
      <p>Escaneá el QR con la cámara del celu</p><small>${esc(q.lugar || '')}</small></div>`).join('');
  res.send(`<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Tarjetas del tesoro</title>
  <style>
    body{font-family:'Libre Franklin',system-ui,sans-serif;margin:0;padding:20px;color:#1c232e}
    .g{display:grid;grid-template-columns:repeat(2,1fr);gap:16px}
    .t{border:3px dashed #9aa3ad;border-radius:16px;padding:18px;text-align:center;break-inside:avoid;page-break-inside:avoid}
    .t svg{width:62%;height:auto}
    .t h2{margin:6px 0 2px;color:#1f5079}
    .cod{font:900 28px 'Arial Black',sans-serif;letter-spacing:.08em;color:#c9852c}
    .t p{margin:6px 0 2px}.t small{color:#8a929b}
    .u{text-align:center;border:4px solid #1f5079;border-radius:20px;padding:24px;margin-bottom:24px;page-break-after:always}
    .u svg{width:55%;height:auto}.u h1{font-size:40px;margin:0;color:#1f5079}.u p{font-size:22px}
    .barra{margin-bottom:16px;display:flex;gap:12px;align-items:center;flex-wrap:wrap}
    @media print{.barra{display:none}}
  </style></head><body>
  <div class="barra"><button onclick="print()" style="font-size:18px;padding:10px 20px">🖨️ Imprimir</button>
    <span>Los QR llevan a <b>${esc(base)}</b>. ${tesoro.length ? '' : 'Abrí la consola una vez para que se carguen los códigos.'}</span></div>
  <div class="u"><h1>La gran noche de la familia GEI</h1><p>Escaneá y entrá a jugar</p>${qrSvg(base + '/jugar')}<p><b>${esc(base)}/jugar</b></p></div>
  <div class="g">${tarjetas}</div></body></html>`);
});

// ---------- Tiempo real ----------
const pendientes = new Map(); // id de acción → callback del celular
let proximoId = 1;
const publicos = {};   // listas que la consola comparte a pedido (invitados, temas, pruebas)
const ID_TEMA = /^spotify:track:[A-Za-z0-9]{22}$/;

let consolaQuePublica = null; // la consola que mandó el último estado: es la que tiene la pregunta abierta
function consolaActiva() {
  if (consolaQuePublica) { const s = io.sockets.sockets.get(consolaQuePublica); if (s && s.connected && s.data.admin) return s; }
  const sala = io.sockets.adapter.rooms.get('consola');
  if (!sala) return null;
  for (const id of sala) { const s = io.sockets.sockets.get(id); if (s && s.connected) return s; }
  return null;
}

io.on('connection', socket => {
  if (cerrado) socket.emit('cerrado');
  // Terminar la noche: se desconectan todos menos la consola (y se puede volver a abrir)
  socket.on('cerrarEvento', (si, cb) => {
    if (!socket.data.admin) return;
    cerrado = !!si; guardar('cerrado.json', { cerrado, t: Date.now() });
    if (cerrado) {
      socket.broadcast.emit('cerrado');
      for (const [, o] of io.sockets.sockets) if (!o.data.admin) setTimeout(() => o.disconnect(true), 1500);
    }
    if (typeof cb === 'function') cb({ ok: true, cerrado });
  });
  socket.on('hola', () => {
    if (cerrado) return socket.emit('cerrado');
    if (ultimoEstado) socket.emit('estado', ultimoEstado);
    else io.to('consola').emit('pedirEstado'); // el servidor se reinició: que la consola vuelva a mandar el estado
  });

  socket.on('login', (pin, cb) => {
    if (typeof cb !== 'function') return;
    if (String(pin) !== PIN) return cb({ ok: false });
    // Una sola consola manda: las que estaban abiertas antes quedan en pausa (si no, se pisan el estado y los celulares ven preguntas que aparecen y desaparecen)
    const sala = io.sockets.adapter.rooms.get('consola');
    if (sala) for (const id of [...sala]) { const o = io.sockets.sockets.get(id); if (o && o.id !== socket.id) { o.emit('consolaReemplazada'); o.leave('consola'); o.data.admin = false; } }
    socket.data.admin = true;
    socket.join('consola');
    consolaQuePublica = socket.id;
    cb({ ok: true, contenido, respaldo, spotify: spEstado(), insc, cerrado });
  });

  // Consola → todos
  socket.on('estado', v => {
    if (!socket.data.admin || !v) return;
    ultimoEstado = v;
    consolaQuePublica = socket.id;
    if (!cerrado) socket.broadcast.except('consola').emit('estado', v);
    guardar('estado.json', v);
  });
  socket.on('contenido', c => { if (socket.data.admin && c) { contenido = c; guardar('contenido.json', c); } });
  socket.on('respaldo', g => { if (socket.data.admin && g) { respaldo = g; guardar('respaldo.json', g); } });

  // Celular → consola
  socket.on('accion', (datos, cb) => {
    if (typeof cb !== 'function') return;
    if (cerrado) return cb({ ok: false, msg: 'La noche terminó. ¡Gracias por venir!' });
    const consola = consolaActiva();
    if (!consola) return cb({ ok: false, msg: 'La consola del conductor no está abierta. Avisale al conductor.' });
    const id = proximoId++;
    const t = setTimeout(() => { if (pendientes.delete(id)) cb({ ok: false, msg: 'La consola no respondió. Probá de nuevo.' }); }, 11000);
    pendientes.set(id, res => { clearTimeout(t); cb(res); });
    consola.emit('accion', { id, datos: datos || {} });
  });
  socket.on('resultado', m => {
    if (!socket.data.admin || !m) return;
    const cb = pendientes.get(m.id);
    if (cb) { pendientes.delete(m.id); cb(m.res || { ok: false }); }
  });

  // Imágenes de las preguntas (lugar, sombras, logos): las sube la consola, que guarda una copia
  const RUTA_IMG = /^\/imagenes\/([a-z0-9]+)\.(jpg|png)$/i;
  socket.on('imagen', (m, cb) => {
    const fin = typeof cb === 'function' ? cb : () => {};
    if (!socket.data.admin || !m) return fin({ ok: false });
    const r = RUTA_IMG.exec(m.ruta || '');
    const d = /^data:image\/(jpeg|png);base64,(.+)$/.exec(m.data || '');
    if (!r || !d) return fin({ ok: false });
    const buf = Buffer.from(d[2], 'base64');
    if (buf.length > 4e6) return fin({ ok: false });
    fs.writeFile(path.join(DIR_IMAGENES, r[1] + '.' + r[2].toLowerCase()), buf, err => fin({ ok: !err }));
  });
  socket.on('faltan', (lista, cb) => {
    if (!socket.data.admin || typeof cb !== 'function' || !Array.isArray(lista)) return;
    cb(lista.filter(ruta => { const r = RUTA_IMG.exec(ruta || ''); return r && !fs.existsSync(path.join(DIR_IMAGENES, r[1] + '.' + r[2].toLowerCase())); }));
  });

  // ---- Inscripción previa ----
  const limpiar = (t, n) => String(t == null ? '' : t).replace(/[\u0000-\u001f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
  const listaInv = () => (publicos.invitados && Array.isArray(publicos.invitados.lista)) ? publicos.invitados.lista : [];
  socket.on('inscInfo', (_, cb) => {
    if (typeof cb !== 'function') return;
    const conf = new Set(insc.lista.map(x => x.invitado).filter(Boolean));
    const lista = listaInv().map(x => [x[0], x[1], conf.has(x[0]) ? 1 : 0]);
    cb({ abierta: !!insc.cfg.abierta, fecha: insc.cfg.fecha, texto: insc.cfg.texto, lista, libre: !lista.length || !!(publicos.invitados && publicos.invitados.abierto) });
  });
  socket.on('inscribir', (d, cb) => {
    if (typeof cb !== 'function' || !d) return;
    if (!insc.cfg.abierta) return cb({ ok: false, msg: 'La inscripción está cerrada.' });
    const ip = String(socket.handshake.headers['x-forwarded-for'] || socket.handshake.address || '').split(',')[0].trim();
    const ahora = Date.now();
    const recientes = insc.lista.filter(x => x.ip === ip && ahora - x.t < 10 * 60000).length;
    if (recientes >= 8) return cb({ ok: false, msg: 'Hiciste muchas inscripciones seguidas. Probá en un rato.' });
    let titular = limpiar(d.titular, 40), invitado = null;
    if (d.invitado) {
      const inv = listaInv().find(x => x[0] === d.invitado);
      if (!inv) return cb({ ok: false, msg: 'No encontré ese nombre en la lista. Recargá la página.' });
      invitado = inv[0]; titular = inv[1];
    } else if (listaInv().length && !(publicos.invitados && publicos.invitados.abierto)) return cb({ ok: false, msg: 'Buscá tu nombre en la lista.' });
    if (titular.length < 3) return cb({ ok: false, msg: 'Escribí tu nombre y apellido.' });
    const personas = [titular];   // cada uno confirma solo por sí mismo
    const item = { id: crypto.randomBytes(6).toString('hex'), t: ahora, titular, invitado, tel: limpiar(d.tel, 25), personas, comentario: limpiar(d.comentario, 200), ip };
    // si la persona ya había confirmado, se reemplaza su confirmación (no se duplica)
    const previa = invitado ? insc.lista.findIndex(x => x.invitado === invitado) : -1;
    if (previa >= 0) { item.id = insc.lista[previa].id; insc.lista[previa] = item; } else insc.lista.push(item);
    guardar('inscripciones.json', insc);
    io.to('consola').emit('inscripciones', insc.lista);
    cb({ ok: true, id: item.id, n: personas.length, actualizada: previa >= 0 });
  });
  socket.on('inscCfg', cfg => { if (!socket.data.admin || !cfg) return; insc.cfg = { abierta: !!cfg.abierta, fecha: limpiar(cfg.fecha, 60), texto: limpiar(cfg.texto, 300) }; guardar('inscripciones.json', insc); });
  socket.on('inscBorrar', id => { if (!socket.data.admin) return; insc.lista = insc.lista.filter(x => x.id !== id); guardar('inscripciones.json', insc); io.to('consola').emit('inscripciones', insc.lista); });
  socket.on('inscRestaurar', copia => {
    if (!socket.data.admin || !copia) return;
    const ids = new Set(insc.lista.map(x => x.id)); let sumo = false;
    (Array.isArray(copia.lista) ? copia.lista : []).forEach(x => { if (x && x.id && !ids.has(x.id)) { insc.lista.push(x); sumo = true; } });
    if (copia.cfg && !leer('inscripciones.json')) insc.cfg = copia.cfg;
    insc.lista.sort((a, b) => a.t - b.t);
    if (sumo) guardar('inscripciones.json', insc);
    io.to('consola').emit('inscripciones', insc.lista);
  });

  // Listas que los celulares piden cuando las necesitan (para no mandarlas en cada actualización)
  socket.on('publico', m => { if (socket.data.admin && m && /^[a-z]{3,20}$/.test(m.clave || '')) { publicos[m.clave] = m.datos; guardar('publicos.json', publicos); } });
  socket.on('pedirPublico', (clave, cb) => { if (typeof cb === 'function') cb(publicos[String(clave)] || null); });

  // ---- Spotify ----
  const soloAdmin = (cb) => typeof cb === 'function' ? (socket.data.admin ? cb : null) : (socket.data.admin ? () => {} : null);
  socket.on('spotifyEstado', (_, cb) => { if (typeof cb === 'function') cb(socket.data.admin ? spEstado() : { conectado: !!sp.refresh }); });
  socket.on('spotifyTicket', (_, cb) => {
    const fin = soloAdmin(cb); if (!fin) return;
    const t = crypto.randomBytes(12).toString('hex'); tickets.set(t, 1); setTimeout(() => tickets.delete(t), 5 * 60000);
    fin({ ok: true, url: '/spotify/conectar?t=' + t });
  });
  socket.on('spotifyToken', async rt => {
    if (!socket.data.admin || typeof rt !== 'string' || sp.refresh || !SPOTIFY_ID) return;
    sp.refresh = rt;
    try { await spAcceso(); await spUsuario(); } catch (e) { if (sp.refresh === rt) sp.refresh = ''; }
    avisarConsola();
  });
  socket.on('spotifyDesconectar', () => { if (!socket.data.admin) return; Object.assign(sp, { refresh: '', access: '', vence: 0, usuario: '', playlist: null }); avisarConsola(); });
  socket.on('spotifyRecordarPlaylist', pl => { if (socket.data.admin && pl && pl.id && !sp.playlist) { sp.playlist = { id: String(pl.id), nombre: String(pl.nombre || ''), url: String(pl.url || '') }; avisarConsola(); } });
  socket.on('spotifyCrearPlaylist', async (nombre, cb) => {
    const fin = soloAdmin(cb); if (!fin) return;
    try {
      const d = await spApi('POST', '/me/playlists', { name: String(nombre || 'La gran noche de la familia GEI').slice(0, 90), public: true, description: 'Los temas que eligieron los jugadores de La gran noche de la familia GEI' });
      sp.playlist = { id: d.id, nombre: d.name, url: (d.external_urls && d.external_urls.spotify) || '' };
      avisarConsola(); fin({ ok: true, playlist: sp.playlist });
    } catch (e) { fin({ ok: false, msg: e.message }); }
  });
  socket.on('spotifyUsarPlaylist', async (link, cb) => {
    const fin = soloAdmin(cb); if (!fin) return;
    const m = /playlist[/:]([A-Za-z0-9]{22})/.exec(String(link || '')) || /^([A-Za-z0-9]{22})$/.exec(String(link || '').trim());
    if (!m) return fin({ ok: false, msg: 'Pegá el link de la playlist (Compartir → Copiar enlace).' });
    try {
      const d = await spApi('GET', '/playlists/' + m[1] + '?fields=id,name,external_urls');
      sp.playlist = { id: d.id, nombre: d.name, url: (d.external_urls && d.external_urls.spotify) || '' };
      avisarConsola(); fin({ ok: true, playlist: sp.playlist });
    } catch (e) { fin({ ok: false, msg: e.status === 404 ? 'No encontré esa playlist.' : e.message }); }
  });
  socket.on('spotifyAgregar', async (m, cb) => {
    const fin = soloAdmin(cb); if (!fin) return;
    if (!m || !ID_TEMA.test(m.uri || '')) return fin({ ok: false, msg: 'Tema inválido.' });
    if (!sp.playlist) return fin({ ok: false, msg: 'No hay playlist elegida.' });
    try { await spApi('POST', '/playlists/' + sp.playlist.id + '/items', { uris: [m.uri] }); fin({ ok: true }); }
    catch (e) { fin({ ok: false, msg: e.status === 403 ? 'Spotify no dejó agregar (¿la playlist es de otra cuenta?).' : e.message }); }
  });
  socket.on('spotifyQuitar', async (m, cb) => {
    const fin = soloAdmin(cb); if (!fin) return;
    if (!m || !ID_TEMA.test(m.uri || '') || !sp.playlist) return fin({ ok: false });
    try { await spApi('DELETE', '/playlists/' + sp.playlist.id + '/items', { items: [{ uri: m.uri }] }); fin({ ok: true }); }
    catch (e) { fin({ ok: false, msg: e.message }); }
  });
  // ---- Bingo musical y Descubrí el tema ----
  const datoTema = t => {
    const imgs = (t.album && t.album.images) || [];
    return { uri: t.uri, uriOrig: (t.linked_from && t.linked_from.uri) || '', titulo: t.name, artista: (t.artists || []).map(a => a.name).join(', '), disco: (t.album && t.album.name) || '',
      img: imgs.length ? (imgs[1] || imgs[0]).url : '', anio: String((t.album && t.album.release_date) || '').slice(0, 4), dur: t.duration_ms || 0 };
  };
  // Lee todos los temas de una playlist. Spotify solo deja leerla por la API si es tuya o colaborativa;
  // si no, se toma la lista de la página pública de la playlist.
  async function leerPlaylistPublica(id) {
    const r = await fetch('https://open.spotify.com/embed/playlist/' + id, { headers: { 'User-Agent': 'Mozilla/5.0', 'Accept-Language': 'es' } });
    const html = await r.text();
    const m = /<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/.exec(html);
    if (!m) throw new Error('No se pudo leer la playlist.');
    const ent = (((JSON.parse(m[1]).props || {}).pageProps || {}).state || {}).data || {};
    const e = ent.entity || {};
    const temas = (e.trackList || []).filter(t => ID_TEMA.test(t.uri || '')).map(t => ({ uri: t.uri, titulo: t.title || '', artista: String(t.subtitle || '').replace(/ /g, ' '), disco: '', img: '', anio: '', dur: t.duration || 0, prev: (t.audioPreview && t.audioPreview.url) || '' }));
    return { nombre: e.name || e.title || 'Playlist', temas };
  }
  socket.on('spotifyLeerPlaylist', async (link, cb) => {
    const fin = soloAdmin(cb); if (!fin) return;
    const m = /playlist[/:]([A-Za-z0-9]{22})/.exec(String(link || '')) || /^([A-Za-z0-9]{22})$/.exec(String(link || '').trim());
    if (!m) return fin({ ok: false, msg: 'Pegá el link de la playlist (Compartir → Copiar enlace).' });
    const id = m[1];
    let nombre = '', temas = [], aviso = '';
    if (sp.refresh) {
      try {
        const pl = await spApi('GET', '/playlists/' + id + '?fields=name');
        nombre = pl.name || '';
        let url = '/playlists/' + id + '/items?limit=50';
        for (let i = 0; url && i < 40; i++) {
          const d = await spApi('GET', url.replace('https://api.spotify.com/v1', ''));
          (d.items || []).forEach(x => { const t = x.item || x.track; if (t && t.type === 'track' && ID_TEMA.test(t.uri || '')) temas.push(datoTema(t)); });
          url = d.next || '';
        }
      } catch (e) { temas = []; aviso = e.message; }
    }
    if (!temas.length) {
      try { const p = await leerPlaylistPublica(id); nombre = nombre || p.nombre; temas = p.temas; }
      catch (e) { return fin({ ok: false, msg: 'No pude leer la playlist. ' + (aviso || e.message) }); }
    }
    // Fragmentos de 30 s de la página pública (sirven si Spotify no se puede controlar)
    if (temas.length && !temas.some(t => t.prev)) { try { const p = await leerPlaylistPublica(id); const pv = {}; p.temas.forEach(t => { pv[t.uri] = t.prev; }); temas.forEach(t => { t.prev = pv[t.uri] || ''; }); } catch (e) { } }
    // Disco y tapa de cada tema
    for (const t of temas) {
      if (t.disco && t.img) continue;
      try {
        if (sp.refresh) Object.assign(t, datoTema(await spApi('GET', '/tracks/' + t.uri.split(':')[2])), { prev: t.prev });
        else { const o = await (await fetch('https://open.spotify.com/oembed?url=' + encodeURIComponent(t.uri))).json(); t.img = o.thumbnail_url || ''; }
      } catch (e) { }
    }
    const vistos = new Set(), clave = t => (t.titulo + '|' + t.artista).toLowerCase();
    temas = temas.filter(t => !vistos.has(t.uri) && !vistos.has(clave(t)) && vistos.add(t.uri) && vistos.add(clave(t)));
    if (!temas.length) return fin({ ok: false, msg: 'La playlist está vacía o no se pudo leer.' });
    fin({ ok: true, id, nombre, url: 'https://open.spotify.com/playlist/' + id, temas });
  });
  // Completa disco y tapa de un tema (cuando la lista vino de la página pública)
  socket.on('spotifyTema', async (uri, cb) => {
    const fin = soloAdmin(cb); if (!fin) return;
    if (!ID_TEMA.test(uri || '') || !sp.refresh) return fin({ ok: false });
    try { fin({ ok: true, tema: datoTema(await spApi('GET', '/tracks/' + uri.split(':')[2])) }); } catch (e) { fin({ ok: false, msg: e.message }); }
  });
  const msgPlayer = e => e.status === 404 ? 'No hay ningún Spotify abierto: abrí Spotify en la compu del sonido y poné play una vez.' :
    (e.status === 403 || e.status === 401 ? 'Spotify no dio permiso: tocá “Desconectar” y volvé a conectar Spotify en la pestaña Música (hace falta Premium).' : e.message);
  // Qué está sonando ahora en el Spotify de la noche
  socket.on('spotifySonando', async (_, cb) => {
    const fin = soloAdmin(cb); if (!fin) return;
    if (!sp.refresh) return fin({ ok: false, msg: 'Spotify no está conectado.' });
    try {
      const d = await spApi('GET', '/me/player/currently-playing');
      const t = d && d.item;
      fin({ ok: true, sonando: !!(d && d.is_playing), tema: t && t.type === 'track' ? datoTema(t) : null });
    } catch (e) { fin({ ok: false, msg: msgPlayer(e) }); }
  });
  // Descubrí el tema: suena el principio del tema unos segundos y se pausa
  let pausaClip = null;
  socket.on('spotifyClip', async (m, cb) => {
    const fin = soloAdmin(cb); if (!fin) return;
    if (!m || !ID_TEMA.test(m.uri || '')) return fin({ ok: false, msg: 'Tema inválido.' });
    const ms = Math.max(500, Math.min(10000, Number(m.ms) || 2000));
    clearTimeout(pausaClip);
    try {
      await spApi('PUT', '/me/player/play', { uris: [m.uri], position_ms: Math.max(0, Number(m.desde) || 0) });
      pausaClip = setTimeout(() => { spApi('PUT', '/me/player/pause').catch(() => {}); }, ms + 250);
      fin({ ok: true });
    } catch (e) { fin({ ok: false, msg: msgPlayer(e) }); }
  });
  // Control del Spotify de la noche desde la consola: play, pausa, siguiente, anterior y volumen
  socket.on('spotifyControl', async (m, cb) => {
    const fin = soloAdmin(cb); if (!fin) return;
    if (!sp.refresh) return fin({ ok: false, msg: 'Spotify no está conectado.' });
    const a = m && m.accion;
    try {
      if (a === 'play') await spApi('PUT', '/me/player/play');
      else if (a === 'pausa') await spApi('PUT', '/me/player/pause');
      else if (a === 'sig') await spApi('POST', '/me/player/next');
      else if (a === 'ant') await spApi('POST', '/me/player/previous');
      else if (a === 'vol') await spApi('PUT', '/me/player/volume?volume_percent=' + Math.max(0, Math.min(100, Math.round(Number(m.valor) || 0))));
      else if (a !== 'estado') return fin({ ok: false, msg: 'Acción desconocida.' });
      if (a === 'sig' || a === 'ant' || a === 'play') await new Promise(r => setTimeout(r, 600));
      const d = await spApi('GET', '/me/player');
      fin({ ok: true, estado: d && d.device ? { sonando: !!d.is_playing, volumen: d.device ? d.device.volume_percent : null, tema: d.item && d.item.type === 'track' ? datoTema(d.item) : null } : { sonando: false, volumen: null, tema: null, msg: 'No hay ningún Spotify abierto.' } });
    } catch (e) { fin({ ok: false, msg: msgPlayer(e) }); }
  });
  // Vuelve a poner la playlist de la noche (en aleatorio), o pausa
  socket.on('spotifyPlaylistPlay', async (m, cb) => {
    const fin = soloAdmin(cb); if (!fin) return;
    clearTimeout(pausaClip);
    try {
      if (m && m.pausa) { await spApi('PUT', '/me/player/pause'); return fin({ ok: true }); }
      if (!m || !/^[A-Za-z0-9]{22}$/.test(m.id || '')) return fin({ ok: false, msg: 'Falta la playlist.' });
      await spApi('PUT', '/me/player/shuffle?state=true').catch(() => {});
      await spApi('PUT', '/me/player/play', Object.assign({ context_uri: 'spotify:playlist:' + m.id }, m.cuantos ? { offset: { position: Math.floor(Math.random() * m.cuantos) } } : {}));
      fin({ ok: true });
    } catch (e) { fin({ ok: false, msg: msgPlayer(e) }); }
  });

  // Búsqueda: la usan los celulares (y la consola para armar la lista)
  let ultimaBusqueda = 0;
  socket.on('spotifyBuscar', async (q, cb) => {
    if (typeof cb !== 'function') return;
    q = String(q || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    if (q.length < 2) return cb({ ok: true, temas: [] });
    if (!sp.refresh) return cb({ ok: false, msg: 'La búsqueda en Spotify no está disponible ahora.' });
    const ahora = Date.now();
    if (ahora - ultimaBusqueda < 600) return cb({ ok: false, msg: 'Más despacio 🙂' });
    ultimaBusqueda = ahora;
    try {
      const d = await spApi('GET', '/search?' + new URLSearchParams({ q, type: 'track', limit: '10' }));
      const temas = ((d.tracks && d.tracks.items) || []).filter(Boolean).map(t => {
        const imgs = (t.album && t.album.images) || [];
        const img = imgs.length ? imgs[imgs.length - 1].url : '';
        return { uri: t.uri, titulo: t.name, artista: (t.artists || []).map(a => a.name).join(', '), img, explicit: !!t.explicit };
      });
      cb({ ok: true, temas });
    } catch (e) { cb({ ok: false, msg: e.status === 429 ? 'Spotify está ocupado, probá en unos segundos.' : 'No se pudo buscar en Spotify.' }); }
  });

  // Fotos de los desafíos
  socket.on('foto', (dataUrl, cb) => {
    if (typeof cb !== 'function') return;
    const m = /^data:image\/(jpeg|png|webp);base64,(.+)$/.exec(dataUrl || '');
    if (!m) return cb({ ok: false, msg: 'La imagen no se pudo leer. Probá con otra.' });
    const buf = Buffer.from(m[2], 'base64');
    if (buf.length > 5e6) return cb({ ok: false, msg: 'La foto es demasiado pesada.' });
    const id = 'f' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
    fs.writeFile(path.join(DIR_FOTOS, id + '.jpg'), buf, err => cb(err ? { ok: false, msg: 'No se pudo guardar la foto.' } : { ok: true, id }));
  });
});

traerDeLaNube().then(() => { cargarDatos(); server.listen(PORT, arrancado); });
function arrancado() {
  const base = BASE_URL || ('http://' + ipLocal() + ':' + PORT);
  console.log('\n==============================================');
  console.log('  La gran noche de la familia GEI — ¡servidor andando!');
  console.log('==============================================');
  console.log('  Consola:    ' + base + '/          (PIN: ' + (process.env.PIN ? 'el configurado' : PIN) + ')');
  console.log('  Proyector:  ' + base + '/pantalla');
  console.log('  Jugadores:  ' + base + '/jugar');
  console.log('==============================================\n');
}
