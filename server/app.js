// The whole app as one function, so it can run on its own (server/index.js, Docker)
// or inside the desktop app (desktop/main.cjs).
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { openDb, getSetting, setSetting } from './db.js';
import { dropProvisional, reconcile } from './features.js';
import { makeBackup } from './backup.js';
import { initAuth } from './auth.js';
import { makeApi } from './api.js';
import { initPush } from './push/index.js';
import { initMail } from './mail/index.js';
import { startJobs } from './jobs.js';

const ROOT = fileURLToPath(new URL('../public/', import.meta.url));

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
};

const SECURITY = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
};

function readBodyOf(req) {
  return (limit) => new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('Arquivo grande demais.'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sender(req, res) {
  return (status, data) => {
    const body = Buffer.from(JSON.stringify(data));
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    if (body.length > 1024 && /gzip/.test(req.headers['accept-encoding'] || '')) {
      res.setHeader('Content-Encoding', 'gzip');
      return res.end(gzipSync(body));
    }
    return res.end(body);
  };
}

const cache = new Map();
async function serveStatic(req, res, pathname) {
  let rel = normalize(decodeURIComponent(pathname)).replace(/^([/\\])+/, '');
  if (rel.includes('..')) rel = '';
  let file = join(ROOT, rel || 'index.html');
  try {
    if (!(await stat(file)).isFile()) throw new Error();
  } catch {
    file = join(ROOT, 'index.html'); // SPA fallback
  }
  let entry = cache.get(file);
  if (!entry || process.env.NODE_ENV !== 'production') {
    const raw = await readFile(file);
    const type = TYPES[extname(file)] || 'application/octet-stream';
    const etag = `"${createHash('sha1').update(raw).digest('base64url').slice(0, 16)}"`;
    entry = { raw, gz: /text|json|svg|javascript|manifest/.test(type) ? gzipSync(raw) : null, type, etag };
    cache.set(file, entry);
  }
  res.setHeader('Content-Type', entry.type);
  // Code and pages are always checked with the server (cheap thanks to the ETag),
  // so an update shows up the next time the app opens. Only images are cached.
  const isImage = /\.(png|ico|svg|woff2)$/.test(file);
  res.setHeader('Cache-Control', isImage ? 'public, max-age=86400' : 'no-cache');
  res.setHeader('ETag', entry.etag);
  if (req.headers['if-none-match'] === entry.etag) { res.statusCode = 304; return res.end(); }
  if (entry.gz && /gzip/.test(req.headers['accept-encoding'] || '')) {
    res.setHeader('Content-Encoding', 'gzip');
    return res.end(entry.gz);
  }
  return res.end(entry.raw);
}

export const DEFAULT_DB_FILE = fileURLToPath(new URL('../data/financas.db', import.meta.url));

// Opens the database and starts listening. Resolves once the port is open.
// { port, host, dbFile, password, jobs } — anything left out comes from the environment.
export function startServer(opts = {}) {
  const port = opts.port ?? (Number(process.env.PORT) || 8080);
  const db = openDb(opts.dbFile || process.env.DB_FILE || DEFAULT_DB_FILE);
  // Older versions wrote a line in the Extrato when a bill was marked in Contas. The Extrato now
  // only has what the bank shows: those lines go (after a backup), the bills stay marked.
  if (db.prepare("SELECT 1 FROM transactions WHERE origin = 'previsto' LIMIT 1").get()) {
    try { makeBackup(db); } catch (e) { console.warn('backup antes de limpar os lançamentos de Contas falhou:', e.message); }
    const r = dropProvisional(db);
    console.log(`Contas ↔ Extrato: ${r.removed} lançamentos escritos por Contas removidos, ${r.linked} ligados ao banco.`);
  }
  // Once: link what is already in the Extrato to the bills and incomes still waiting for it, as an import would.
  if (!getSetting(db, 'contas_conciliadas_v1')) {
    const ids = db.prepare("SELECT id FROM transactions WHERE date >= date('now', '-120 days')").all().map((t) => t.id);
    const r = reconcile(db, ids);
    setSetting(db, 'contas_conciliadas_v1', new Date().toISOString());
    if (r.paidBills.length || r.receivedIncomes.length) console.log(`Contas ↔ Extrato: ${r.paidBills.length} contas e ${r.receivedIncomes.length} entradas ligadas ao Extrato.`);
  }
  const auth = initAuth(db, opts.password ?? process.env.FINANCAS_SENHA ?? '');
  if (!auth.configured) console.warn('FINANCAS_SENHA não definida: ninguém consegue entrar até ela ser configurada.');
  initMail(db);
  const push = initPush(db);
  const api = makeApi(db, auth, { push });
  const jobs = opts.jobs ?? process.env.NODE_ENV !== 'test';
  const jobRunner = jobs ? startJobs(db, push) : null;

  const server = createServer(async (req, res) => {
    for (const [k, v] of Object.entries(SECURITY)) res.setHeader(k, v);
    const url = new URL(req.url, 'http://localhost');
    try {
      if (url.pathname.startsWith('/api/') || url.pathname === '/api') {
        return await api(req, res, url, readBodyOf(req), sender(req, res));
      }
      // Share target without the service worker yet: just open the import screen.
      if (url.pathname === '/share' && req.method === 'POST') { res.statusCode = 303; res.setHeader('Location', '/#/importar'); return res.end(); }
      if (req.method !== 'GET' && req.method !== 'HEAD') { res.statusCode = 405; return res.end(); }
      return await serveStatic(req, res, url.pathname);
    } catch (e) {
      if (!res.headersSent) {
        res.statusCode = e.status || 500;
        res.setHeader('Content-Type', 'application/json');
      }
      if (!e.status) console.error(e);
      res.end(JSON.stringify({ error: e.status ? e.message : 'Erro interno.' }));
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, opts.host, () => {
      server.off('error', reject);
      console.log(`Finanças rodando na porta ${server.address().port}`);
      resolve({ server, db, auth, port: server.address().port, close: () => new Promise((r) => { jobRunner?.stop(); server.close(() => { db.close(); r(); }); server.closeAllConnections?.(); }) });
    });
  });
}
