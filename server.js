// ============================================================
// VINICUS Y AMIGOS — backend Node.js (sin dependencias externas)
// ============================================================
// Ejecutar con:  node server.js
// Por defecto escucha en el puerto 3000 (configurable con PORT=xxxx).
//
// Toda la información persiste en db.json (junto a este archivo).
// Las contraseñas se guardan con hash (scrypt), nunca en texto plano.
// ============================================================

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const DB_PATH = path.join(__dirname, 'db.json');
const PUBLIC_DIR = path.join(__dirname, 'public');

const ROLES = ['Gru', 'Minion menaje', 'Minion fundador', 'Amo de segundo nivel', 'Minion supremo'];

// ------------------------------------------------------------
// Utilidades de contraseña (scrypt + salt, comparación insensible
// a mayúsculas/minúsculas para mantener el comportamiento original)
// ------------------------------------------------------------
function hashPassword(plain) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(plain).toLowerCase(), salt, 64).toString('hex');
  return { salt, hash };
}
function verifyPassword(plain, salt, hash) {
  const check = crypto.scryptSync(String(plain).toLowerCase(), salt, 64).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(check, 'hex'), Buffer.from(hash, 'hex'));
}

// ------------------------------------------------------------
// Base de datos (archivo JSON). Seed inicial = los mismos 9
// miembros que había "quemados" en el HTML original.
// ------------------------------------------------------------
const SEED_USERS = [
  { username: 'julian',  password: 'julian1997',  alias: 'Jose María',          role: 'Gru' },
  { username: 'gonzalo', password: 'gonzalo2001', alias: 'Bulcaçan Ben Hazuz',  role: 'Minion menaje' },
  { username: 'luciano', password: 'luciano1997', alias: 'Rober Wido',          role: 'Minion menaje' },
  { username: 'xavi',    password: 'xavi1999',    alias: 'Ansufatismo',         role: 'Minion menaje' },
  { username: 'javi',    password: 'javi1997',    alias: 'Antoñete',            role: 'Minion menaje' },
  { username: 'adri',    password: 'adri1997',    alias: 'Lorcon',              role: 'Minion menaje' },
  { username: 'joseca',  password: 'joseca1997',  alias: 'Jose Antonio',        role: 'Minion menaje' },
  { username: 'manu',    password: 'manu1999',    alias: 'Debembem',            role: 'Minion menaje' },
  { username: 'alvaro',  password: 'alvaro1997',  alias: 'Finn2012',            role: 'Minion menaje' }
];

function buildSeedDB() {
  return {
    users: SEED_USERS.map(u => {
      const { salt, hash } = hashPassword(u.password);
      return { username: u.username, alias: u.alias, role: u.role, steamId: '', avatar: null, salt, hash };
    }),
    boardNotes: [
      { id: 1, username: 'julian', text: '¡Bienvenidos a la Zerg! Dejad aquí lo que queráis que vea el resto.', ts: Date.now() - 1000 * 60 * 60 }
    ],
    hallImages: [],
    wipeSignups: {},
    raidList: [],
    seq: { board: 2, hall: 1, raid: 1 }
  };
}

let db;
function loadDB() {
  if (!fs.existsSync(DB_PATH)) {
    db = buildSeedDB();
    saveDB();
  } else {
    db = JSON.parse(fs.readFileSync(DB_PATH, 'utf8'));
  }
}
function saveDB() {
  fs.writeFileSync(DB_PATH, JSON.stringify(db, null, 2), 'utf8');
}

// ------------------------------------------------------------
// Sesiones en memoria: token -> username. Se pierden si se
// reinicia el servidor (los usuarios simplemente vuelven a
// hacer login, igual que con cualquier app que reinicia).
// ------------------------------------------------------------
const sessions = new Map();

function parseCookies(req) {
  const header = req.headers.cookie;
  const out = {};
  if (!header) return out;
  header.split(';').forEach(part => {
    const idx = part.indexOf('=');
    if (idx === -1) return;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    out[k] = decodeURIComponent(v);
  });
  return out;
}

function getCurrentUser(req) {
  const cookies = parseCookies(req);
  const token = cookies.session;
  if (!token || !sessions.has(token)) return null;
  const username = sessions.get(token);
  return db.users.find(u => u.username === username) || null;
}

function publicUser(u) {
  if (!u) return null;
  return { username: u.username, alias: u.alias, role: u.role, steamId: u.steamId || '', avatar: u.avatar || null };
}

// ------------------------------------------------------------
// Helpers HTTP
// ------------------------------------------------------------
function sendJSON(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      // límite generoso para permitir imágenes en base64 (hasta ~25MB por request)
      if (size > 25 * 1024 * 1024) {
        reject(new Error('PAYLOAD_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (e) {
        reject(new Error('BAD_JSON'));
      }
    });
    req.on('error', reject);
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

function serveStatic(req, res, pathname) {
  let filePath = pathname === '/' ? '/index.html' : pathname;
  filePath = path.normalize(filePath).replace(/^(\.\.[\/\\])+/, '');
  const full = path.join(PUBLIC_DIR, filePath);
  if (!full.startsWith(PUBLIC_DIR)) { res.writeHead(403); res.end('Forbidden'); return; }
  fs.readFile(full, (err, data) => {
    if (err) {
      // SPA fallback: cualquier ruta no encontrada devuelve index.html
      fs.readFile(path.join(PUBLIC_DIR, 'index.html'), (err2, data2) => {
        if (err2) { res.writeHead(404); res.end('Not found'); return; }
        res.writeHead(200, { 'Content-Type': MIME['.html'] });
        res.end(data2);
      });
      return;
    }
    const ext = path.extname(full);
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    res.end(data);
  });
}

// ------------------------------------------------------------
// Rutas de la API
// ------------------------------------------------------------
async function handleApi(req, res, pathname) {
  const method = req.method;
  const user = getCurrentUser(req);

  function requireAuth() {
    if (!user) { sendJSON(res, 401, { error: 'No has iniciado sesión.' }); return false; }
    return true;
  }
  function requireGru() {
    if (!user || user.role !== 'Gru') { sendJSON(res, 403, { error: 'Solo Gru puede hacer esto.' }); return false; }
    return true;
  }

  // ---- AUTH ----
  if (pathname === '/api/auth/login' && method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (e) { return sendJSON(res, 400, { error: 'Petición inválida.' }); }
    const username = String(body.username || '').trim().toLowerCase();
    const password = String(body.password || '');
    const found = db.users.find(u => u.username.toLowerCase() === username);
    if (!found || !verifyPassword(password, found.salt, found.hash)) {
      return sendJSON(res, 401, { error: 'Usuario o contraseña incorrectos.' });
    }
    const token = crypto.randomBytes(32).toString('hex');
    sessions.set(token, found.username);
    res.setHeader('Set-Cookie', `session=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=2592000`);
    return sendJSON(res, 200, { user: publicUser(found) });
  }

  if (pathname === '/api/auth/logout' && method === 'POST') {
    const cookies = parseCookies(req);
    if (cookies.session) sessions.delete(cookies.session);
    res.setHeader('Set-Cookie', 'session=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0');
    return sendJSON(res, 200, { ok: true });
  }

  if (pathname === '/api/auth/me' && method === 'GET') {
    if (!user) return sendJSON(res, 401, { error: 'No has iniciado sesión.' });
    return sendJSON(res, 200, { user: publicUser(user) });
  }

  // ---- USERS ----
  if (pathname === '/api/users' && method === 'GET') {
    if (!requireAuth()) return;
    return sendJSON(res, 200, { users: db.users.map(publicUser) });
  }

  let m;
  if ((m = pathname.match(/^\/api\/users\/([^/]+)\/role$/)) && method === 'PATCH') {
    if (!requireGru()) return;
    let body;
    try { body = await readBody(req); } catch (e) { return sendJSON(res, 400, { error: 'Petición inválida.' }); }
    const target = db.users.find(u => u.username === decodeURIComponent(m[1]));
    if (!target) return sendJSON(res, 404, { error: 'Usuario no encontrado.' });
    if (!ROLES.includes(body.role)) return sendJSON(res, 400, { error: 'Rango no válido.' });
    target.role = body.role;
    saveDB();
    return sendJSON(res, 200, { user: publicUser(target) });
  }

  if (pathname === '/api/users/me' && method === 'PATCH') {
    if (!requireAuth()) return;
    let body;
    try { body = await readBody(req); } catch (e) { return sendJSON(res, 400, { error: 'Petición inválida.' }); }
    const newAlias = String(body.alias || '').trim();
    const newUsername = String(body.username || '').trim();
    const newPassword = body.password ? String(body.password) : '';
    const newSteamId = String(body.steamId || '').trim();

    if (!newAlias) return sendJSON(res, 400, { error: 'El alias no puede estar vacío.' });
    if (!newUsername) return sendJSON(res, 400, { error: 'El usuario no puede estar vacío.' });
    if (newSteamId && !/^\d{15,20}$/.test(newSteamId)) {
      return sendJSON(res, 400, { error: 'La SteamID64 debe tener entre 15 y 20 dígitos.' });
    }
    const clash = db.users.find(u => u.username !== user.username && u.username.toLowerCase() === newUsername.toLowerCase());
    if (clash) return sendJSON(res, 400, { error: 'Ese usuario ya lo tiene otro miembro.' });

    // si cambia el username, hay que migrar la sesión activa y las notas/imágenes/wipes ligadas a ese username
    const oldUsername = user.username;
    user.alias = newAlias;
    user.username = newUsername;
    user.steamId = newSteamId;
    if (typeof body.avatar === 'string') user.avatar = body.avatar || null;
    if (newPassword) {
      const { salt, hash } = hashPassword(newPassword);
      user.salt = salt; user.hash = hash;
    }

    if (oldUsername !== newUsername) {
      db.boardNotes.forEach(n => { if (n.username === oldUsername) n.username = newUsername; });
      db.hallImages.forEach(i => { if (i.username === oldUsername) i.username = newUsername; });
      Object.values(db.wipeSignups).forEach(s => {
        ['trios', 'main'].forEach(mo => {
          const idx = s[mo].indexOf(oldUsername);
          if (idx !== -1) s[mo][idx] = newUsername;
        });
      });
      for (const [tok, uname] of sessions.entries()) {
        if (uname === oldUsername) sessions.set(tok, newUsername);
      }
    }

    saveDB();
    return sendJSON(res, 200, { user: publicUser(user) });
  }

  // ---- TABLÓN ----
  if (pathname === '/api/board' && method === 'GET') {
    if (!requireAuth()) return;
    return sendJSON(res, 200, { notes: db.boardNotes });
  }
  if (pathname === '/api/board' && method === 'POST') {
    if (!requireAuth()) return;
    let body;
    try { body = await readBody(req); } catch (e) { return sendJSON(res, 400, { error: 'Petición inválida.' }); }
    const text = String(body.text || '').trim().slice(0, 280);
    if (!text) return sendJSON(res, 400, { error: 'La nota no puede estar vacía.' });
    const note = { id: db.seq.board++, username: user.username, text, ts: Date.now() };
    db.boardNotes.push(note);
    saveDB();
    return sendJSON(res, 201, { note });
  }
  if ((m = pathname.match(/^\/api\/board\/(\d+)$/)) && method === 'DELETE') {
    if (!requireAuth()) return;
    const id = Number(m[1]);
    const note = db.boardNotes.find(n => n.id === id);
    if (!note) return sendJSON(res, 404, { error: 'Nota no encontrada.' });
    if (note.username !== user.username && user.role !== 'Gru') return sendJSON(res, 403, { error: 'No puedes borrar esta nota.' });
    db.boardNotes = db.boardNotes.filter(n => n.id !== id);
    saveDB();
    return sendJSON(res, 200, { ok: true });
  }

  // ---- HALL OF FAME ----
  if (pathname === '/api/hall' && method === 'GET') {
    if (!requireAuth()) return;
    return sendJSON(res, 200, { images: db.hallImages });
  }
  if (pathname === '/api/hall' && method === 'POST') {
    if (!requireAuth()) return;
    let body;
    try { body = await readBody(req); } catch (e) {
      if (e.message === 'PAYLOAD_TOO_LARGE') return sendJSON(res, 413, { error: 'Las imágenes pesan demasiado.' });
      return sendJSON(res, 400, { error: 'Petición inválida.' });
    }
    const images = Array.isArray(body.images) ? body.images : (body.dataUrl ? [body.dataUrl] : []);
    const created = [];
    images.forEach(dataUrl => {
      if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) return;
      const img = { id: db.seq.hall++, username: user.username, dataUrl, ts: Date.now() };
      db.hallImages.push(img);
      created.push(img);
    });
    if (!created.length) return sendJSON(res, 400, { error: 'No se recibió ninguna imagen válida.' });
    saveDB();
    return sendJSON(res, 201, { images: created });
  }
  if ((m = pathname.match(/^\/api\/hall\/(\d+)$/)) && method === 'DELETE') {
    if (!requireAuth()) return;
    const id = Number(m[1]);
    const img = db.hallImages.find(i => i.id === id);
    if (!img) return sendJSON(res, 404, { error: 'Imagen no encontrada.' });
    if (img.username !== user.username && user.role !== 'Gru') return sendJSON(res, 403, { error: 'No puedes borrar esta imagen.' });
    db.hallImages = db.hallImages.filter(i => i.id !== id);
    saveDB();
    return sendJSON(res, 200, { ok: true });
  }

  // ---- WIPES (apuntes) ----
  if (pathname === '/api/wipes/signups' && method === 'GET') {
    if (!requireAuth()) return;
    return sendJSON(res, 200, { signups: db.wipeSignups });
  }
  if ((m = pathname.match(/^\/api\/wipes\/([^/]+)\/signup$/)) && method === 'POST') {
    if (!requireAuth()) return;
    let body;
    try { body = await readBody(req); } catch (e) { return sendJSON(res, 400, { error: 'Petición inválida.' }); }
    const wipeIdVal = decodeURIComponent(m[1]);
    const modality = body.modality === 'trios' ? 'trios' : (body.modality === 'main' ? 'main' : null);
    if (!modality) return sendJSON(res, 400, { error: 'Modalidad no válida.' });
    if (!db.wipeSignups[wipeIdVal]) db.wipeSignups[wipeIdVal] = { trios: [], main: [] };
    const s = db.wipeSignups[wipeIdVal];
    const me = user.username;
    const inThis = s[modality].indexOf(me) !== -1;
    if (inThis) {
      s[modality] = s[modality].filter(u => u !== me);
    } else {
      if (modality === 'trios' && s.trios.length >= 3) {
        return sendJSON(res, 409, { error: 'Ese trío ya está completo.', signups: s });
      }
      const other = modality === 'trios' ? 'main' : 'trios';
      s[other] = s[other].filter(u => u !== me);
      s[modality].push(me);
    }
    saveDB();
    return sendJSON(res, 200, { signups: s });
  }

  // ---- CALCULADORA DE RAIDEO (lista compartida) ----
  if (pathname === '/api/raid' && method === 'GET') {
    if (!requireAuth()) return;
    return sendJSON(res, 200, { list: db.raidList });
  }
  if (pathname === '/api/raid' && method === 'POST') {
    if (!requireAuth()) return;
    let body;
    try { body = await readBody(req); } catch (e) { return sendJSON(res, 400, { error: 'Petición inválida.' }); }
    let qty = parseInt(body.qty, 10);
    if (!qty || qty < 1) qty = 1;
    if (!body.structureId || !body.explosiveKey) return sendJSON(res, 400, { error: 'Faltan datos.' });
    const row = { id: db.seq.raid++, structureId: String(body.structureId), explosiveKey: String(body.explosiveKey), qty };
    db.raidList.push(row);
    saveDB();
    return sendJSON(res, 201, { row });
  }
  if (pathname === '/api/raid' && method === 'DELETE') {
    if (!requireAuth()) return;
    db.raidList = [];
    saveDB();
    return sendJSON(res, 200, { ok: true });
  }
  if ((m = pathname.match(/^\/api\/raid\/(\d+)$/)) && method === 'DELETE') {
    if (!requireAuth()) return;
    const id = Number(m[1]);
    db.raidList = db.raidList.filter(r => r.id !== id);
    saveDB();
    return sendJSON(res, 200, { ok: true });
  }

  sendJSON(res, 404, { error: 'Ruta de API no encontrada.' });
}

// ------------------------------------------------------------
// Servidor HTTP
// ------------------------------------------------------------
loadDB();

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const pathname = url.pathname;

  if (pathname.startsWith('/api/')) {
    handleApi(req, res, pathname).catch(err => {
      console.error(err);
      sendJSON(res, 500, { error: 'Error interno del servidor.' });
    });
    return;
  }

  if (req.method === 'GET' || req.method === 'HEAD') {
    serveStatic(req, res, pathname);
    return;
  }

  res.writeHead(405);
  res.end('Method Not Allowed');
});

server.listen(PORT, () => {
  console.log(`Vinicus y Amigos escuchando en http://localhost:${PORT}`);
  console.log(`Datos guardados en: ${DB_PATH}`);
});
