'use strict';
// John-game — serveur sans dépendance. Variables : ADMIN_CODE (obligatoire), PORT, DATA_DIR.
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const ADMIN_CODE = process.env.ADMIN_CODE || '';
if (ADMIN_CODE.length < 6) { console.error('Ajoute la variable ADMIN_CODE (6 caractères minimum).'); process.exit(1); }
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');

const PRIZES = ['1J', '2J', '3J', '5J', '1S', '1M', '2M', '3M'];
const OUTCOMES = ['0', '00', 'R', ...PRIZES];
const PLAN_VALUES = ['0', 'R', 'H', ...PRIZES];
// Chances en % des tours "au hasard" (modifiables dans l'admin).
const DEFAULT_WEIGHTS = { '0': 34, '00': 31, 'R': 18, '1J': 9, '2J': 5, '3J': 2.6, '5J': 0.18, '1S': 0.12, '1M': 0.06, '2M': 0.025, '3M': 0.015 };

let db = { codes: [], plays: [], lots: {}, settings: { weights: DEFAULT_WEIGHTS, whatsapp: '22656507173', bindCode: true }, blocked: {} };
fs.mkdirSync(DATA_DIR, { recursive: true });
if (fs.existsSync(DB_FILE)) db = Object.assign(db, JSON.parse(fs.readFileSync(DB_FILE, 'utf8')));
let byCode = new Map(db.codes.map(c => [c.code, c]));
const save = () => { fs.writeFileSync(DB_FILE + '.tmp', JSON.stringify(db)); fs.renameSync(DB_FILE + '.tmp', DB_FILE); };

// ---------- outils ----------
const fail = (msg, status = 400) => { throw Object.assign(new Error(msg), { status }); };
const phone = t => String(t || '').replace(/\D/g, '').slice(-8);   // 8 derniers chiffres
const pick = w => {
  const list = OUTCOMES.filter(o => w[o] > 0);
  let r = crypto.randomInt(1e9) / 1e9 * list.reduce((s, o) => s + w[o], 0);
  for (const o of list) if ((r -= w[o]) < 0) return o;
  return '0';
};
const playsOf = code => db.plays.filter(p => p.code === code);
const spinsLeft = (c, plays = playsOf(c.code)) => Math.max(0, c.spins - plays.filter(p => p.res !== 'R').length);

const hits = new Map();   // anti-force brute
function limitRate(key, max, ms) {
  const now = Date.now(), a = (hits.get(key) || []).filter(t => now - t < ms);
  if (a.length >= max) fail('Trop d’essais. Attends quelques minutes.', 429);
  a.push(now); hits.set(key, a);
}
setInterval(() => hits.clear(), 3600e3).unref();

// ---------- limite de codes par personne ----------
function checkPerson(c, tel, dev) {
  const lot = db.lots[c.lot];
  if (!lot || !lot.limit) return;                       // illimité
  const sameDay = t => new Date(+t).toISOString().slice(0, 10) === new Date().toISOString().slice(0, 10); // UTC = Burkina
  const used = new Set();
  for (const p of db.plays) {
    if (p.code === c.code) continue;
    if (!(phone(p.tel) === tel || (lot.byDevice && p.dev === dev))) continue;
    if (lot.scope === 'lot' && byCode.get(p.code)?.lot !== c.lot) continue;
    if (lot.scope === 'day' && !sameDay(p.t)) continue;
    used.add(p.code);
  }
  if (used.size >= lot.limit) fail(`Limite atteinte : ${lot.limit} code(s) par personne.`, 403);
}

function identify(body) {
  const code = String(body.code || '').trim(), nom = String(body.nom || '').trim().slice(0, 60);
  const tel = String(body.tel || '').replace(/[^\d+]/g, '').slice(0, 20), dev = String(body.dev || '').slice(0, 64);
  if (!nom || phone(tel).length < 8 || !dev) fail('Entre ton nom et ton numéro (8 chiffres minimum).');
  const c = byCode.get(code);
  if (!c) fail('Code inconnu.', 404);
  if (db.blocked[dev] || Object.values(db.blocked).some(b => phone(b.tel) === phone(tel))) fail('Accès bloqué. Contacte l’administrateur.', 403);
  const plays = playsOf(code);
  if (db.settings.bindCode && plays.length && phone(plays[0].tel) !== phone(tel)) fail('Ce code est déjà utilisé par un autre numéro.', 403);
  if (!spinsLeft(c, plays)) fail('Ce code n’a plus de tours.', 403);
  checkPerson(c, phone(tel), dev);
  return { c, plays, nom, tel, dev };
}

// ---------- jeu ----------
function spin(body) {
  const { c, plays, nom, tel, dev } = identify(body);
  const plan = c.plan ? c.plan.split(',') : [];
  let res = plan[plays.length] || 'H';
  if (res === 'H') res = pick(db.settings.weights);
  else if (res === '0') res = crypto.randomInt(2) ? '0' : '00';
  // garde-fou : jamais plus de 10 "recommencer" d'affilée
  if (res === 'R' && plays.slice(-10).filter(p => p.res === 'R').length === 10) res = '0';
  const play = { id: crypto.randomUUID(), code: c.code, nom, tel, res, t: String(Date.now()), paid: null, dev };
  db.plays.push(play); save();
  return { res, left: spinsLeft(c, [...plays, play]), t: play.t };
}

// ---------- admin ----------
const sessions = new Map();
const same = (a, b) => crypto.timingSafeEqual(crypto.createHash('sha256').update(a).digest(), crypto.createHash('sha256').update(b).digest());

function intIn(v, min, max, label) {
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < min || n > max) fail(`${label} : entre ${min} et ${max}.`);
  return n;
}

function generate(b) {
  const count = intIn(b.count, 1, 10000, 'Nombre de codes');
  const spins = intIn(b.spins, 1, 1000000, 'Nombre de tours');
  const kind = ['S', 'V', 'G'].includes(b.kind) ? b.kind : 'S';
  const plan = String(b.plan || '').toUpperCase().replace(/\s/g, '').split(',').filter(Boolean);
  if (plan.length > 1000 || plan.some(x => !PLAN_VALUES.includes(x))) fail('Résultats programmés non reconnus. Utilise : ' + PLAN_VALUES.join(', '));
  if (plan.filter(x => x !== 'R').length > spins) fail('Tu as programmé plus de résultats que de tours.');
  const limit = b.limit ? intIn(b.limit, 1, 1000000, 'Limite') : 0;
  const lot = 'L' + Date.now().toString(36) + crypto.randomBytes(2).toString('hex');
  db.lots[lot] = { limit, scope: ['lot', 'day', 'all'].includes(b.scope) ? b.scope : 'lot', byDevice: !!b.byDevice, at: Date.now() };
  const out = [];
  while (out.length < count) {
    const digits = db.codes.length < 45000 ? 5 : 7;
    const code = String(crypto.randomInt(10 ** (digits - 1), 10 ** digits));
    if (byCode.has(code)) continue;
    const c = { code, spins, plan: plan.join(',') || null, kind, free: kind === 'G' ? 1 : 0, lot };
    db.codes.push(c); byCode.set(code, c); out.push(code);
  }
  save();
  return { codes: out };
}

function history(q) {
  const tel = phone(q);
  if (tel.length < 8) fail('Entre au moins 8 chiffres.');
  const plays = db.plays.filter(p => phone(p.tel) === tel).sort((a, b) => b.t - a.t);
  const devs = new Set(plays.map(p => p.dev));
  const codes = [...new Set(plays.map(p => p.code))];
  return {
    noms: [...new Set(plays.map(p => p.nom))],
    autresNumeros: [...new Set(db.plays.filter(p => devs.has(p.dev) && phone(p.tel) !== tel).map(p => p.tel))],
    nbCodes: codes.length,
    codes: codes.map(k => ({ code: k, tours: byCode.get(k)?.spins, restants: byCode.has(k) ? spinsLeft(byCode.get(k)) : 0 })),
    gains: plays.filter(p => PRIZES.includes(p.res)).length,
    pertes: plays.filter(p => p.res === '0' || p.res === '00').length,
    plays: plays.map(({ id, code, nom, res, t, paid }) => ({ id, code, nom, res, t, paid }))
  };
}

function ranking() {
  const m = new Map();
  for (const p of db.plays) {
    const k = phone(p.tel), r = m.get(k) || { tel: p.tel, nom: p.nom, codes: new Set(), gains: 0, pertes: 0 };
    r.codes.add(p.code); r.nom = p.nom;
    if (PRIZES.includes(p.res)) r.gains++; else if (p.res !== 'R') r.pertes++;
    m.set(k, r);
  }
  return [...m.values()].map(r => ({ ...r, codes: r.codes.size })).sort((a, b) => b.codes - a.codes || b.gains - a.gains);
}

// Importe une sauvegarde (ancien format compris) sans écraser ce qui existe déjà.
function importBackup(b) {
  if (!Array.isArray(b?.codes) || !Array.isArray(b?.plays)) fail('Fichier de sauvegarde non reconnu.');
  let codes = 0, plays = 0;
  for (const c of b.codes) {
    if (!/^\d{4,10}$/.test(c.code) || byCode.has(c.code)) continue;
    const n = { code: c.code, spins: Math.max(1, +c.spins || 1), plan: c.plan || null, kind: c.kind || 'S', free: c.free ? 1 : 0, lot: c.lot || null };
    db.codes.push(n); byCode.set(n.code, n); codes++;
  }
  const ids = new Set(db.plays.map(p => String(p.id)));
  for (const p of b.plays) {
    let id = String(p.id);
    if (!OUTCOMES.includes(p.res) || !p.code) continue;
    if (/^\d+$/.test(id)) id = 'old' + id;
    if (ids.has(id)) continue;
    ids.add(id);
    db.plays.push({ id, code: String(p.code), nom: String(p.nom || '').slice(0, 60), tel: String(p.tel || ''), res: p.res, t: String(+p.t || 0), paid: p.paid ? String(p.paid) : null, dev: String(p.dev || '') });
    plays++;
  }
  Object.assign(db.lots, b.lots || {});
  const guard = (b.config || []).find(x => x.k === 'guard');
  try { if (guard) Object.assign(db.blocked, JSON.parse(guard.v).blocked || {}); } catch { /* ignoré */ }
  Object.assign(db.blocked, b.blocked || {});
  save();
  return { codes, plays };
}

const admin = {
  stats: () => ({ codes: db.codes.length, plays: db.plays.length, settings: db.settings, outcomes: OUTCOMES,
    pending: db.plays.filter(p => PRIZES.includes(p.res) && !p.paid).sort((a, b) => b.t - a.t),
    blocked: Object.entries(db.blocked).map(([dev, v]) => ({ dev, tel: v.tel })) }),
  generate,
  history: b => history(b.tel),
  ranking: () => ({ rows: ranking() }),
  codes: () => {
    const m = new Map();
    for (const p of db.plays) if (p.res !== 'R') m.set(p.code, (m.get(p.code) || 0) + 1);
    return { rows: db.codes.slice(-500).reverse().map(c => ({ ...c, left: Math.max(0, c.spins - (m.get(c.code) || 0)), limit: db.lots[c.lot]?.limit || 0 })) };
  },
  deleteCode: b => { db.codes = db.codes.filter(c => c.code !== b.code); byCode.delete(b.code); save(); return {}; },
  paid: b => { const p = db.plays.find(p => p.id === b.id); if (!p) fail('Introuvable.', 404); p.paid = String(Date.now()); save(); return {}; },
  block: b => {
    const tel = phone(b.tel);
    if (tel.length < 8) fail('Numéro non valide.');
    if (b.off) { for (const k in db.blocked) if (phone(db.blocked[k].tel) === tel) delete db.blocked[k]; }
    else {
      const devs = new Set(db.plays.filter(p => phone(p.tel) === tel).map(p => p.dev));
      devs.add('tel:' + tel);
      for (const d of devs) db.blocked[d] = { t: Date.now(), tel };
    }
    save(); return {};
  },
  settings: b => {
    const w = {};
    for (const o of OUTCOMES) { w[o] = Number(b.weights?.[o]); if (!(w[o] >= 0)) fail('Chance non valide pour ' + o); }
    if (!(Object.values(w).reduce((a, c) => a + c, 0) - w.R > 0)) fail('Il faut au moins un résultat autre que Recommencer.');
    db.settings = { weights: w, whatsapp: String(b.whatsapp || '').replace(/\D/g, ''), bindCode: !!b.bindCode };
    save(); return {};
  },
  backup: () => ({ createdAt: new Date().toISOString(), codes: db.codes, plays: db.plays, lots: db.lots, blocked: db.blocked }),
  import: importBackup
};

// ---------- HTTP ----------
const readBody = req => new Promise((ok, ko) => {
  let n = 0; const chunks = [];
  req.on('data', d => { n += d.length; if (n > 20e6) { req.destroy(); return; } chunks.push(d); });
  req.on('end', () => { try { ok(JSON.parse(Buffer.concat(chunks).toString() || '{}') || {}); } catch { ko(Object.assign(new Error('Requête non valide.'), { status: 400 })); } });
  req.on('error', ko);
});

http.createServer(async (req, res) => {
  const send = (status, data, type = 'application/json') => {
    res.writeHead(status, { 'Content-Type': type + '; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY' });
    res.end(type === 'application/json' ? JSON.stringify(data) : data);
  };
  try {
    const url = req.url.split('?')[0];
    if (req.method === 'GET') {
      if (url === '/' || url === '/index.html' || url === '/admin') return send(200, fs.readFileSync(path.join(__dirname, 'index.html')), 'text/html');
      return send(404, { error: 'Introuvable' });
    }
    if (req.method !== 'POST') return send(405, { error: 'Méthode refusée' });
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',')[0].trim();
    const body = await readBody(req);
    if (url === '/api/check') {
      limitRate('c' + ip, 30, 600e3);
      const { c, plays } = identify(body);
      return send(200, { left: spinsLeft(c, plays), outcomes: OUTCOMES, whatsapp: db.settings.whatsapp });
    }
    if (url === '/api/spin') { limitRate('s' + ip, 120, 60e3); return send(200, spin(body)); }
    if (url === '/api/login') {
      limitRate('l' + ip, 5, 900e3); limitRate('login', 30, 900e3);
      if (!same(String(body.code || ''), ADMIN_CODE)) fail('Code admin incorrect.', 401);
      const token = crypto.randomBytes(24).toString('hex');
      sessions.set(token, Date.now() + 12 * 3600e3);
      return send(200, { token });
    }
    const action = url.replace('/api/admin/', '');
    if (url.startsWith('/api/admin/') && Object.hasOwn(admin, action)) {
      if (!(sessions.get(req.headers['x-token']) > Date.now())) fail('Reconnecte-toi.', 401);
      return send(200, admin[action](body));
    }
    send(404, { error: 'Introuvable' });
  } catch (e) {
    if (!e.status) console.error(e);
    send(e.status || 500, { error: e.status ? e.message : 'Erreur du serveur.' });
  }
}).listen(PORT, () => console.log('John-game sur le port ' + PORT));
