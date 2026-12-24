import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import express from 'express';

const pbkdf2Async = promisify(crypto.pbkdf2);
const gunzipAsync = promisify(zlib.gunzip);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';

const DATA_DIR = path.join(__dirname, '.local-data');
const STORE_PATH = path.join(DATA_DIR, 'store.json');
const STORE_TMP_PATH = path.join(DATA_DIR, 'store.json.tmp');

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const PBKDF2_ITERS = 100000;
const MAX_AUTH_BYTES = 16384;
const MAX_PROGRESS_BYTES = 1024 * 1024;
const MAX_DECOMPRESSED_BYTES = 2 * 1024 * 1024;
const USERNAME_RE = /^[A-Za-z0-9]{3,20}$/;
const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const STATIC_ALLOWED_ORIGINS = new Set([
  'https://disce.pages.dev',
  'http://127.0.0.1:3000',
  'http://localhost:3000',
  'http://127.0.0.1:8765',
  'http://localhost:8765',
  'http://127.0.0.1:8788',
  'http://localhost:8788',
]);

const PUBLIC_FILES = new Map([
  ['/index.html', 'index.html'],
  ['/privacy.html', 'privacy.html'],
  ['/terms.html', 'terms.html'],
  ['/manifest.json', 'manifest.json'],
  ['/bridge.js', 'bridge.js'],
  ['/sw.js', 'sw.js'],
  ['/icon.svg', 'icon.svg'],
  ['/icon-192.png', 'icon-192.png'],
  ['/icon-512.png', 'icon-512.png'],
  ['/og-image.png', 'og-image.png'],
]);

const PUBLIC_DIRS = ['assets', 'compiler', 'data', 'vendor'];

// ---- In-memory sliding rate limiter for sync endpoints ----
const memRates = new Map();

function checkMemRateLimit(key, limit, windowMs) {
  const now = Date.now();
  if (memRates.size > 4000) {
    for (const [k, v] of memRates) {
      if (v.resetAt <= now) memRates.delete(k);
    }
  }
  const entry = memRates.get(key);
  if (!entry || entry.resetAt <= now) {
    memRates.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  if (entry.count >= limit) return false;
  entry.count++;
  return true;
}

// ---- Atomic local file-backed store ----
let store = {
  users: [],
  sessions: [],
  rateLimits: {},
};
let writeChain = Promise.resolve();

async function loadStore() {
  try {
    await fs.mkdir(DATA_DIR, { recursive: true, mode: 0o700 });
    const raw = await fs.readFile(STORE_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      store = {
        users: Array.isArray(parsed.users) ? parsed.users : [],
        sessions: Array.isArray(parsed.sessions) ? parsed.sessions : [],
        rateLimits:
          parsed.rateLimits && typeof parsed.rateLimits === 'object' && !Array.isArray(parsed.rateLimits)
            ? parsed.rateLimits
            : {},
      };
    }
  } catch (err) {
    if (err && err.code !== 'ENOENT') {
      console.warn('Could not read local store; initializing fresh store.');
    }
    store = { users: [], sessions: [], rateLimits: {} };
  }
}

function persistStore() {
  const snapshot = JSON.stringify(store);
  writeChain = writeChain
    .then(async () => {
      await fs.mkdir(DATA_DIR, { recursive: true, mode: 0o700 });
      await fs.writeFile(STORE_TMP_PATH, snapshot, { encoding: 'utf8', mode: 0o600 });
      await fs.rename(STORE_TMP_PATH, STORE_PATH);
    })
    .catch((err) => {
      console.error('Failed to persist local store:', err && err.message ? err.message : err);
    });
  return writeChain;
}

function pruneExpired(now) {
  store.sessions = store.sessions.filter((s) => s && s.expiresAt > now);
  for (const [k, v] of Object.entries(store.rateLimits)) {
    if (!v || v.resetAt <= now) {
      delete store.rateLimits[k];
    }
  }
}

function checkPersistentRateLimit(key, limit, windowMs) {
  const now = Date.now();
  const existing = store.rateLimits[key];
  let entry;
  if (!existing || existing.resetAt <= now) {
    entry = { count: 1, resetAt: now + windowMs };
  } else {
    entry = { count: existing.count + 1, resetAt: existing.resetAt };
  }
  store.rateLimits[key] = entry;
  void persistStore();
  return entry.count <= limit;
}

// ---- Crypto & validation helpers ----
function randomHex(byteLen) {
  return crypto.randomBytes(byteLen).toString('hex');
}

function sha256Hex(str) {
  return crypto.createHash('sha256').update(str, 'utf8').digest('hex');
}

function constantTimeEqualHex(aHex, bHex) {
  if (typeof aHex !== 'string' || typeof bHex !== 'string') return false;
  if (aHex.length !== bHex.length || aHex.length % 2 !== 0) return false;
  const a = Buffer.from(aHex, 'hex');
  const b = Buffer.from(bHex, 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

async function hashSecret(secret) {
  const saltHex = randomHex(16);
  const derived = await pbkdf2Async(secret, Buffer.from(saltHex, 'hex'), PBKDF2_ITERS, 32, 'sha256');
  return `${PBKDF2_ITERS}:${saltHex}:${derived.toString('hex')}`;
}

async function verifySecret(secret, stored) {
  if (typeof stored !== 'string') return false;
  const parts = stored.split(':');
  if (parts.length !== 3) return false;
  const iters = Number.parseInt(parts[0], 10);
  if (!Number.isFinite(iters) || iters < 1000 || iters > 1000000) return false;
  const saltHex = parts[1];
  const expectedHex = parts[2];
  if (!/^[0-9a-f]+$/i.test(saltHex) || !/^[0-9a-f]+$/i.test(expectedHex)) return false;
  const derived = await pbkdf2Async(secret, Buffer.from(saltHex, 'hex'), iters, 32, 'sha256');
  return constantTimeEqualHex(derived.toString('hex'), expectedHex);
}

function normalizeRecoveryCode(raw) {
  return String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function generateRecoveryCode() {
  const buf = crypto.randomBytes(12);
  let raw = '';
  for (let i = 0; i < 12; i++) {
    raw += RECOVERY_ALPHABET[buf[i] % RECOVERY_ALPHABET.length];
  }
  return `DISCE-${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
}

function validateUsername(raw) {
  const u = String(raw || '').trim();
  if (!USERNAME_RE.test(u)) {
    return { error: 'Username must be 3 to 20 letters and numbers only (no spaces, underscores, or symbols).' };
  }
  return { username: u, lower: u.toLowerCase() };
}

function validatePassword(raw) {
  const p = typeof raw === 'string' ? raw : '';
  if (p.length < 6) return { error: 'Password must be at least 6 characters.' };
  if (p.length > 128) return { error: 'Password must be at most 128 characters.' };
  return { password: p };
}

// ---- Request & response helpers ----
function isOriginAllowed(req, origin) {
  if (!origin) return false;
  if (STATIC_ALLOWED_ORIGINS.has(origin)) return true;
  try {
    const parsedOrigin = new URL(origin);
    const forwardedHost = req.get('x-forwarded-host');
    const hostHeader = (forwardedHost ? forwardedHost.split(',')[0].trim() : '') || req.get('host') || '';
    return Boolean(hostHeader) && parsedOrigin.host === hostHeader;
  } catch {
    return false;
  }
}

function applyApiCors(req, res) {
  const origin = req.get('origin') || '';
  if (isOriginAllowed(req, origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Max-Age', '86400');
}

function sendJson(req, res, body, status = 200) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  applyApiCors(req, res);
  return res.status(status).json(body);
}

function readJsonBody(req, maxBytes) {
  return new Promise((resolve) => {
    const cl = Number(req.get('content-length') || 0);
    if (Number.isFinite(cl) && cl > maxBytes) {
      resolve({ error: 'Payload too large', status: 413 });
      return;
    }
    const chunks = [];
    let total = 0;
    let settled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        finish({ error: 'Payload too large', status: 413 });
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) {
        finish({ data: {} });
        return;
      }
      try {
        const data = JSON.parse(raw);
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
          finish({ error: 'Invalid JSON object', status: 400 });
          return;
        }
        finish({ data });
      } catch {
        finish({ error: 'Invalid JSON', status: 400 });
      }
    });

    req.on('error', () => {
      finish({ error: 'Invalid request stream', status: 400 });
    });
  });
}

function getAuthedSession(req) {
  const authHdr = req.get('authorization') || '';
  if (!authHdr.startsWith('Bearer ')) return null;
  const token = authHdr.slice(7).trim();
  if (!token || token.length < 32) return null;
  const tokenHash = sha256Hex(token);
  const now = Date.now();
  const idx = store.sessions.findIndex((s) => constantTimeEqualHex(s.tokenHash, tokenHash));
  if (idx === -1) return null;
  const session = store.sessions[idx];
  if (session.expiresAt <= now) {
    store.sessions.splice(idx, 1);
    void persistStore();
    return null;
  }
  const user = store.users.find((u) => u.id === session.userId);
  if (!user) return null;
  return {
    tokenHash: session.tokenHash,
    user,
  };
}

async function createSession(userId) {
  const token = randomHex(32);
  const tokenHash = sha256Hex(token);
  const now = Date.now();
  store.sessions.push({
    tokenHash,
    userId,
    expiresAt: now + SESSION_TTL_MS,
    createdAt: now,
  });
  await persistStore();
  return token;
}

function getClientIp(req) {
  return req.ip || req.socket.remoteAddress || 'unknown';
}

function applyStaticCacheHeader(res, reqPath) {
  if (
    (reqPath.startsWith('/assets/fonts/') && reqPath.endsWith('.woff2')) ||
    (reqPath.startsWith('/vendor/katex/fonts/') && reqPath.endsWith('.woff2'))
  ) {
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    return;
  }
  if (
    reqPath === '/assets/fonts/fonts.css' ||
    reqPath === '/vendor/katex/katex.min.css' ||
    reqPath === '/vendor/katex/katex.min.js'
  ) {
    res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
    return;
  }
  res.setHeader('Cache-Control', 'no-cache');
}

// ---- Express app ----
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

// Global security & cross-origin isolation headers (no X-Frame-Options so preview iframe works)
app.use((req, res, next) => {
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Embedder-Policy', 'credentialless');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (req.secure || req.get('x-forwarded-proto') === 'https') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});

// ---- API routes (/api/*) ----
app.options('/api/*', (req, res) => {
  applyApiCors(req, res);
  res.status(204).end();
});

app.get('/api/health', (req, res) => {
  return sendJson(req, res, { ok: true });
});

app.post('/api/auth/register', async (req, res) => {
  try {
    const ip = getClientIp(req);
    if (!checkPersistentRateLimit(`reg:${ip}`, 10, 60 * 60 * 1000)) {
      return sendJson(req, res, { ok: false, error: 'Too many signup attempts. Please try again later.' }, 429);
    }

    const parsed = await readJsonBody(req, MAX_AUTH_BYTES);
    if (parsed.error) return sendJson(req, res, { ok: false, error: parsed.error }, parsed.status);

    const u = validateUsername(parsed.data.username);
    if (u.error) return sendJson(req, res, { ok: false, error: u.error }, 400);
    const p = validatePassword(parsed.data.password);
    if (p.error) return sendJson(req, res, { ok: false, error: p.error }, 400);

    if (store.users.some((usr) => usr.usernameLower === u.lower)) {
      return sendJson(req, res, { ok: false, error: 'That username is already taken.' }, 409);
    }

    const userId = randomHex(16);
    const recoveryCode = generateRecoveryCode();
    const [passwordHash, recoveryHash] = await Promise.all([
      hashSecret(p.password),
      hashSecret(normalizeRecoveryCode(recoveryCode)),
    ]);
    const now = Date.now();

    if (store.users.some((usr) => usr.usernameLower === u.lower)) {
      return sendJson(req, res, { ok: false, error: 'That username is already taken.' }, 409);
    }

    store.users.push({
      id: userId,
      username: u.username,
      usernameLower: u.lower,
      passwordHash,
      recoveryHash,
      progressJson: '',
      updatedAt: now,
      createdAt: now,
    });
    pruneExpired(now);

    const token = await createSession(userId);
    return sendJson(
      req,
      res,
      {
        ok: true,
        token,
        user: { username: u.username },
        recoveryCode,
        lastSyncMs: now,
      },
      201
    );
  } catch (err) {
    console.error('Register error:', err && err.message ? err.message : err);
    return sendJson(req, res, { ok: false, error: 'Internal server error' }, 500);
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const ip = getClientIp(req);
    const parsed = await readJsonBody(req, MAX_AUTH_BYTES);
    if (parsed.error) return sendJson(req, res, { ok: false, error: parsed.error }, parsed.status);

    const u = validateUsername(parsed.data.username);
    if (u.error) return sendJson(req, res, { ok: false, error: 'Invalid username or password.' }, 401);
    const p = validatePassword(parsed.data.password);
    if (p.error) return sendJson(req, res, { ok: false, error: 'Invalid username or password.' }, 401);

    if (!checkPersistentRateLimit(`login:${ip}:${u.lower}`, 15, 15 * 60 * 1000)) {
      return sendJson(req, res, { ok: false, error: 'Too many login attempts. Wait 15 minutes and retry.' }, 429);
    }

    const user = store.users.find((usr) => usr.usernameLower === u.lower);
    if (!user) return sendJson(req, res, { ok: false, error: 'Invalid username or password.' }, 401);

    const valid = await verifySecret(p.password, user.passwordHash);
    if (!valid) return sendJson(req, res, { ok: false, error: 'Invalid username or password.' }, 401);

    pruneExpired(Date.now());
    const token = await createSession(user.id);
    return sendJson(req, res, {
      ok: true,
      token,
      user: { username: user.username },
      lastSyncMs: user.updatedAt || 0,
    });
  } catch (err) {
    console.error('Login error:', err && err.message ? err.message : err);
    return sendJson(req, res, { ok: false, error: 'Internal server error' }, 500);
  }
});

app.post('/api/auth/recover', async (req, res) => {
  try {
    const ip = getClientIp(req);
    const parsed = await readJsonBody(req, MAX_AUTH_BYTES);
    if (parsed.error) return sendJson(req, res, { ok: false, error: parsed.error }, parsed.status);

    const u = validateUsername(parsed.data.username);
    if (u.error) return sendJson(req, res, { ok: false, error: 'Invalid username or recovery code.' }, 400);
    const p = validatePassword(parsed.data.newPassword);
    if (p.error) return sendJson(req, res, { ok: false, error: p.error }, 400);
    const normCode = normalizeRecoveryCode(parsed.data.recoveryCode);
    if (normCode.length < 10) return sendJson(req, res, { ok: false, error: 'Invalid username or recovery code.' }, 400);

    if (!checkPersistentRateLimit(`recover:${ip}:${u.lower}`, 10, 15 * 60 * 1000)) {
      return sendJson(req, res, { ok: false, error: 'Too many recovery attempts. Wait 15 minutes and retry.' }, 429);
    }

    const user = store.users.find((usr) => usr.usernameLower === u.lower);
    if (!user) return sendJson(req, res, { ok: false, error: 'Invalid username or recovery code.' }, 401);

    const valid = await verifySecret(normCode, user.recoveryHash);
    if (!valid) return sendJson(req, res, { ok: false, error: 'Invalid username or recovery code.' }, 401);

    const newRecoveryCode = generateRecoveryCode();
    const [newPassHash, newRecoveryHash] = await Promise.all([
      hashSecret(p.password),
      hashSecret(normalizeRecoveryCode(newRecoveryCode)),
    ]);

    user.passwordHash = newPassHash;
    user.recoveryHash = newRecoveryHash;
    store.sessions = store.sessions.filter((s) => s.userId !== user.id);

    const token = await createSession(user.id);
    return sendJson(req, res, {
      ok: true,
      token,
      user: { username: user.username },
      recoveryCode: newRecoveryCode,
      lastSyncMs: user.updatedAt || 0,
    });
  } catch (err) {
    console.error('Recover error:', err && err.message ? err.message : err);
    return sendJson(req, res, { ok: false, error: 'Internal server error' }, 500);
  }
});

app.get('/api/auth/me', (req, res) => {
  const sess = getAuthedSession(req);
  if (!sess) return sendJson(req, res, { ok: false, error: 'Unauthorized' }, 401);
  return sendJson(req, res, {
    ok: true,
    user: { username: sess.user.username },
    lastSyncMs: sess.user.updatedAt || 0,
  });
});

app.post('/api/auth/logout', async (req, res) => {
  try {
    const authHdr = req.get('authorization') || '';
    if (authHdr.startsWith('Bearer ')) {
      const token = authHdr.slice(7).trim();
      if (token) {
        const tokenHash = sha256Hex(token);
        const before = store.sessions.length;
        store.sessions = store.sessions.filter((s) => !constantTimeEqualHex(s.tokenHash, tokenHash));
        if (store.sessions.length !== before) {
          await persistStore();
        }
      }
    }
    return sendJson(req, res, { ok: true });
  } catch (err) {
    console.error('Logout error:', err && err.message ? err.message : err);
    return sendJson(req, res, { ok: false, error: 'Internal server error' }, 500);
  }
});

app.get('/api/progress', (req, res) => {
  const sess = getAuthedSession(req);
  if (!sess) return sendJson(req, res, { ok: false, error: 'Unauthorized' }, 401);
  if (!checkMemRateLimit(`get:${sess.user.id}`, 30, 60000)) {
    return sendJson(req, res, { ok: false, error: 'Too many sync requests. Please wait a moment.' }, 429);
  }
  const gz = typeof sess.user.progressJson === 'string' && sess.user.progressJson.length > 0
    ? sess.user.progressJson
    : null;
  return sendJson(req, res, { ok: true, gz, updatedAt: sess.user.updatedAt || 0 });
});

app.put('/api/progress', async (req, res) => {
  try {
    const sess = getAuthedSession(req);
    if (!sess) return sendJson(req, res, { ok: false, error: 'Unauthorized' }, 401);
    if (!checkMemRateLimit(`put:${sess.user.id}`, 45, 60000)) {
      return sendJson(req, res, { ok: false, error: 'Too many sync requests. Please wait a moment.' }, 429);
    }

    const parsed = await readJsonBody(req, MAX_PROGRESS_BYTES);
    if (parsed.error) return sendJson(req, res, { ok: false, error: parsed.error }, parsed.status);

    const gz = typeof parsed.data.gz === 'string' ? parsed.data.gz : '';
    if (!gz) return sendJson(req, res, { ok: false, error: 'Missing compressed progress payload.' }, 400);
    if (!/^[A-Za-z0-9+/=]+$/.test(gz)) {
      return sendJson(req, res, { ok: false, error: 'Invalid compressed progress format.' }, 400);
    }

    try {
      const raw = Buffer.from(gz, 'base64');
      if (raw.length < 10 || raw[0] !== 0x1f || raw[1] !== 0x8b || raw[2] !== 0x08) {
        return sendJson(req, res, { ok: false, error: 'Invalid compressed progress format.' }, 400);
      }
      await gunzipAsync(raw, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
    } catch (err) {
      if (err && err.code === 'ERR_BUFFER_TOO_LARGE') {
        return sendJson(req, res, { ok: false, error: 'Decompressed progress exceeds limit.' }, 413);
      }
      return sendJson(req, res, { ok: false, error: 'Corrupt gzip progress payload.' }, 400);
    }

    const hasExpected = parsed.data && Object.prototype.hasOwnProperty.call(parsed.data, 'expectedUpdatedAt')
      && parsed.data.expectedUpdatedAt !== null
      && parsed.data.expectedUpdatedAt !== undefined;
    let expectedUpdatedAt = null;
    if (hasExpected) {
      const expNum = Number(parsed.data.expectedUpdatedAt);
      if (!Number.isFinite(expNum) || expNum < 0 || !Number.isInteger(expNum)) {
        return sendJson(req, res, { ok: false, error: 'Invalid expectedUpdatedAt value.' }, 400);
      }
      expectedUpdatedAt = expNum;
    }

    const curUpdatedAt = sess.user.updatedAt || 0;
    if (hasExpected && curUpdatedAt !== expectedUpdatedAt) {
      const latestGz = typeof sess.user.progressJson === 'string' && sess.user.progressJson.length > 0
        ? sess.user.progressJson
        : null;
      return sendJson(req, res, {
        ok: false,
        conflict: true,
        error: 'Cloud progress is newer.',
        gz: latestGz,
        updatedAt: curUpdatedAt,
      }, 409);
    }

    const now = Math.max(Date.now(), curUpdatedAt + 1);
    sess.user.progressJson = gz;
    sess.user.updatedAt = now;
    await persistStore();
    return sendJson(req, res, { ok: true, lastSyncMs: now });
  } catch (err) {
    console.error('Progress put error:', err && err.message ? err.message : err);
    return sendJson(req, res, { ok: false, error: 'Internal server error' }, 500);
  }
});

app.all('/api/*', (req, res) => {
  return sendJson(req, res, { ok: false, error: 'Not found' }, 404);
});

// ---- Allowlisted static file serving ----
app.get('/', (req, res) => {
  applyStaticCacheHeader(res, '/index.html');
  res.sendFile(path.join(__dirname, 'index.html'));
});

for (const [routePath, relFile] of PUBLIC_FILES) {
  app.get(routePath, (req, res) => {
    applyStaticCacheHeader(res, routePath);
    res.sendFile(path.join(__dirname, relFile));
  });
}

for (const dir of PUBLIC_DIRS) {
  const dirAbs = path.join(__dirname, dir);
  app.use(
    `/${dir}`,
    express.static(dirAbs, {
      dotfiles: 'deny',
      index: false,
      setHeaders: (res, filePath) => {
        const rel = '/' + path.relative(__dirname, filePath).split(path.sep).join('/');
        applyStaticCacheHeader(res, rel);
      },
    })
  );
}

app.use((req, res) => {
  res.status(404).type('text/plain').send('Not found');
});

async function start() {
  await loadStore();
  app.listen(PORT, HOST, () => {
    console.log(`DISCE server listening on http://${HOST}:${PORT}`);
  });
}

start().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
