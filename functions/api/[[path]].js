const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const PBKDF2_ITERS = 100000;
const MAX_PROGRESS_BYTES = 1024 * 1024;
const MAX_DECOMPRESSED_PROGRESS_BYTES = 2 * 1024 * 1024;
const MAX_MEM_RATES = 4000;
const USERNAME_RE = /^[A-Za-z0-9]{3,20}$/;
const HEX_RE = /^[0-9a-fA-F]*$/;
const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const DUMMY_SECRET_HASH = `${PBKDF2_ITERS}:${'00'.repeat(16)}:${'00'.repeat(32)}`;

const memRates = new Map();

function checkMemRateLimit(key, limit, windowMs) {
  const now = Date.now();
  const existing = memRates.get(key);
  if (existing && existing.resetAt > now) {
    if (existing.count >= limit) return false;
    existing.count++;
    return true;
  }

  if (memRates.size >= MAX_MEM_RATES) {
    for (const [k, v] of memRates) {
      if (v.resetAt <= now) memRates.delete(k);
    }
    if (memRates.size >= MAX_MEM_RATES) {
      const targetSize = Math.floor(MAX_MEM_RATES * 0.75);
      for (const k of memRates.keys()) {
        memRates.delete(k);
        if (memRates.size <= targetSize) break;
      }
    }
  }

  memRates.set(key, { count: 1, resetAt: now + windowMs });
  return true;
}

const PROD_ORIGINS = new Set([
  'https://disce.pages.dev',
]);

const LOCAL_ORIGINS = new Set([
  'http://127.0.0.1:8765',
  'http://localhost:8765',
  'http://127.0.0.1:8788',
  'http://localhost:8788',
]);

function isLocalHost(hostname) {
  return hostname === 'localhost' || hostname === '127.0.0.1';
}

function corsHeaders(request) {
  const origin = request.headers.get('Origin') || '';
  let reqHost = '';
  try {
    reqHost = new URL(request.url).hostname;
  } catch (_) {
    reqHost = '';
  }
  const isAllowed = PROD_ORIGINS.has(origin)
    || (isLocalHost(reqHost) && LOCAL_ORIGINS.has(origin));
  const allowOrigin = isAllowed ? origin : 'https://disce.pages.dev';
  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}

function json(request, body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...corsHeaders(request),
    },
  });
}

function toHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function fromHex(hex) {
  if (typeof hex !== 'string' || hex.length % 2 !== 0 || !HEX_RE.test(hex)) {
    return null;
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function randomHex(byteLen) {
  const buf = new Uint8Array(byteLen);
  crypto.getRandomValues(buf);
  return toHex(buf);
}

function constantTimeEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function sha256Hex(str) {
  const data = new TextEncoder().encode(str);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return toHex(new Uint8Array(digest));
}

async function deriveHash(secret, saltHex, iterations = PBKDF2_ITERS) {
  const salt = fromHex(saltHex);
  if (!salt || salt.length === 0) {
    throw new Error('Invalid hex salt');
  }
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt,
      iterations,
      hash: 'SHA-256',
    },
    key,
    256
  );
  return toHex(new Uint8Array(bits));
}

async function hashSecret(secret) {
  const saltHex = randomHex(16);
  const hashHex = await deriveHash(secret, saltHex, PBKDF2_ITERS);
  return `${PBKDF2_ITERS}:${saltHex}:${hashHex}`;
}

async function verifySecret(secret, stored) {
  if (typeof stored !== 'string') return false;
  const parts = stored.split(':');
  if (parts.length !== 3) return false;
  const iters = Number.parseInt(parts[0], 10);
  if (!Number.isFinite(iters) || iters < 1000 || iters > 1000000) return false;
  const saltHex = parts[1];
  const expectedHex = parts[2];
  const saltBytes = fromHex(saltHex);
  const expectedBytes = fromHex(expectedHex);
  if (!saltBytes || saltBytes.length === 0 || !expectedBytes || expectedBytes.length !== 32) {
    return false;
  }
  const actualHex = await deriveHash(secret, saltHex, iters);
  const actualBytes = fromHex(actualHex);
  if (!actualBytes) return false;
  return constantTimeEqual(actualBytes, expectedBytes);
}

function normalizeRecoveryCode(raw) {
  return String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function generateRecoveryCode() {
  const buf = new Uint8Array(12);
  crypto.getRandomValues(buf);
  let raw = '';
  for (let i = 0; i < 12; i++) {
    raw += RECOVERY_ALPHABET[buf[i] % RECOVERY_ALPHABET.length];
  }
  return `DISCE-${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
}

async function readJsonBody(request, maxBytes = 16384) {
  const clHeader = request.headers.get('Content-Length');
  if (clHeader !== null) {
    const cl = Number(clHeader);
    if (Number.isFinite(cl) && cl > maxBytes) {
      return { error: 'Payload too large', status: 413 };
    }
  }
  if (!request.body) {
    return { data: {} };
  }

  const reader = request.body.getReader();
  const chunks = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        return { error: 'Payload too large', status: 413 };
      }
      chunks.push(value);
    }
  } catch (_) {
    return { error: 'Failed to read request body', status: 400 };
  }

  if (totalBytes === 0) return { data: {} };

  const buf = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    buf.set(chunk, offset);
    offset += chunk.byteLength;
  }

  let raw;
  try {
    raw = new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch (_) {
    return { error: 'Invalid UTF-8 body', status: 400 };
  }
  if (!raw.trim()) return { data: {} };

  try {
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { error: 'Invalid JSON object', status: 400 };
    }
    return { data };
  } catch (_) {
    return { error: 'Invalid JSON', status: 400 };
  }
}

async function validateCompressedProgress(gz) {
  let raw;
  try {
    const bin = atob(gz);
    raw = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) raw[i] = bin.charCodeAt(i);
  } catch (_) {
    return { error: 'Invalid compressed progress format.', status: 400 };
  }

  if (raw.length < 10 || raw[0] !== 0x1f || raw[1] !== 0x8b || raw[2] !== 0x08) {
    return { error: 'Invalid compressed progress format.', status: 400 };
  }

  const ds = new DecompressionStream('gzip');
  const writer = ds.writable.getWriter();
  const reader = ds.readable.getReader();

  let writeErr = null;
  const writeDone = (async () => {
    try {
      await writer.write(raw);
      await writer.close();
    } catch (err) {
      writeErr = err;
    }
  })();

  const chunks = [];
  let total = 0;
  let exceeded = false;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_DECOMPRESSED_PROGRESS_BYTES) {
        exceeded = true;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
    }
  } catch (_) {
    await reader.cancel().catch(() => {});
    await writeDone;
    return { error: 'Corrupt gzip progress payload.', status: 400 };
  }

  await writeDone;
  if (exceeded) {
    return { error: 'Decompressed progress exceeds limit.', status: 413 };
  }
  if (writeErr) {
    return { error: 'Corrupt gzip progress payload.', status: 400 };
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(combined);
  } catch (_) {
    return { error: 'Decompressed progress is not valid UTF-8.', status: 400 };
  }

  try {
    const parsedJson = JSON.parse(text);
    if (!parsedJson || typeof parsedJson !== 'object' || Array.isArray(parsedJson)) {
      return { error: 'Decompressed progress must be a JSON object.', status: 400 };
    }
  } catch (_) {
    return { error: 'Decompressed progress is not valid JSON.', status: 400 };
  }

  return { ok: true };
}

async function checkRateLimit(db, key, limit, windowMs) {
  const now = Date.now();
  const nextReset = now + windowMs;
  const row = await db.prepare(
    `INSERT INTO rate_limits (key, count, reset_at) VALUES (?, 1, ?)
     ON CONFLICT(key) DO UPDATE SET
       count = CASE WHEN rate_limits.reset_at <= ? THEN 1 ELSE rate_limits.count + 1 END,
       reset_at = CASE WHEN rate_limits.reset_at <= ? THEN excluded.reset_at ELSE rate_limits.reset_at END
     RETURNING count`
  ).bind(key, nextReset, now, now).first();
  return Boolean(row && row.count <= limit);
}

async function getAuthedSession(request, db) {
  const authHdr = request.headers.get('Authorization') || '';
  if (!authHdr.startsWith('Bearer ')) return null;
  const token = authHdr.slice(7).trim();
  if (!token || token.length < 32 || token.length > 256) return null;
  const tokenHash = await sha256Hex(token);
  const now = Date.now();
  const row = await db.prepare(
    `SELECT s.token_hash, s.expires_at, u.id AS user_id, u.username, u.updated_at
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ?`
  ).bind(tokenHash).first();
  if (!row) return null;
  if (row.expires_at <= now) {
    await db.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(tokenHash).run();
    return null;
  }
  return {
    tokenHash,
    userId: row.user_id,
    username: row.username,
    updatedAt: row.updated_at || 0,
  };
}

async function createSession(db, userId) {
  const token = randomHex(32);
  const tokenHash = await sha256Hex(token);
  const now = Date.now();
  await db.prepare(
    'INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)'
  ).bind(tokenHash, userId, now + SESSION_TTL_MS, now).run();
  return token;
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

async function handleHealth(request) {
  return json(request, { ok: true });
}

async function handleGuestPing(request, db, env, ip) {
  if (!checkMemRateLimit(`guest:${ip}`, 60, 60000)) {
    return json(request, { ok: false, error: 'Too many requests' }, 429);
  }
  const parsed = await readJsonBody(request, 1024);
  if (parsed.error) return json(request, { ok: false, error: parsed.error }, parsed.status);
  const guestId = parsed.data && typeof parsed.data.guestId === 'string' ? parsed.data.guestId.trim().toLowerCase() : '';
  if (!/^[0-9a-f]{16,64}$/.test(guestId)) {
    return json(request, { ok: false, error: 'Invalid guest id' }, 400);
  }
  const ipSalt = (env && typeof env.IP_HASH_SALT === 'string' && env.IP_HASH_SALT) || 'disce-ip:';
  const ipTag = ip !== 'unknown' ? (await sha256Hex(ipSalt + ip)).slice(0, 16) : 'unknown';
  const now = Date.now();
  await db.prepare(
    `INSERT INTO sessions (token_hash, user_id, expires_at, created_at, visit_count)
     VALUES (?, ?, ?, ?, 1)
     ON CONFLICT(token_hash) DO UPDATE SET
       user_id = excluded.user_id,
       expires_at = excluded.expires_at,
       created_at = excluded.created_at,
       visit_count = COALESCE(sessions.visit_count, 1) + 1`
  ).bind('guest:' + guestId, 'guest:' + ipTag, now + SESSION_TTL_MS, now).run();
  return json(request, { ok: true });
}

async function handleRegister(request, db, ip, waitUntil) {
  const okRate = await checkRateLimit(db, `reg:${ip}`, 10, 60 * 60 * 1000);
  if (!okRate) return json(request, { ok: false, error: 'Too many signup attempts. Please try again later.' }, 429);

  const parsed = await readJsonBody(request);
  if (parsed.error) return json(request, { ok: false, error: parsed.error }, parsed.status);

  const u = validateUsername(parsed.data.username);
  if (u.error) return json(request, { ok: false, error: u.error }, 400);
  const p = validatePassword(parsed.data.password);
  if (p.error) return json(request, { ok: false, error: p.error }, 400);

  const existing = await db.prepare('SELECT id FROM users WHERE username_lower = ?').bind(u.lower).first();
  if (existing) return json(request, { ok: false, error: 'That username is already taken.' }, 409);

  const userId = randomHex(16);
  const recoveryCode = generateRecoveryCode();
  const [passwordHash, recoveryHash] = await Promise.all([
    hashSecret(p.password),
    hashSecret(normalizeRecoveryCode(recoveryCode)),
  ]);
  const now = Date.now();

  try {
    await db.prepare(
      `INSERT INTO users (id, username, username_lower, password_hash, recovery_hash, progress_json, updated_at, created_at)
       VALUES (?, ?, ?, ?, ?, '', ?, ?)`
    ).bind(userId, u.username, u.lower, passwordHash, recoveryHash, now, now).run();
  } catch (e) {
    if (String(e && e.message || e).includes('UNIQUE')) {
      return json(request, { ok: false, error: 'That username is already taken.' }, 409);
    }
    throw e;
  }

  // Opportunistically prune expired sessions and rate limits in the background
  waitUntil(
    Promise.all([
      db.prepare('DELETE FROM sessions WHERE expires_at <= ?').bind(now).run(),
      db.prepare('DELETE FROM rate_limits WHERE reset_at <= ?').bind(now).run(),
    ]).catch(() => {})
  );

  const token = await createSession(db, userId);
  return json(request, {
    ok: true,
    token,
    user: { username: u.username },
    recoveryCode,
    lastSyncMs: now,
  }, 201);
}

async function handleLogin(request, db, ip, waitUntil) {
  const okIpRate = await checkRateLimit(db, `login-ip:${ip}`, 60, 15 * 60 * 1000);
  if (!okIpRate) return json(request, { ok: false, error: 'Too many login attempts. Wait 15 minutes and retry.' }, 429);

  const parsed = await readJsonBody(request);
  if (parsed.error) return json(request, { ok: false, error: parsed.error }, parsed.status);

  const u = validateUsername(parsed.data.username);
  if (u.error) return json(request, { ok: false, error: 'Invalid username or password.' }, 401);
  const p = validatePassword(parsed.data.password);
  if (p.error) return json(request, { ok: false, error: 'Invalid username or password.' }, 401);

  const okUserRate = await checkRateLimit(db, `login:${ip}:${u.lower}`, 15, 15 * 60 * 1000);
  if (!okUserRate) return json(request, { ok: false, error: 'Too many login attempts. Wait 15 minutes and retry.' }, 429);

  const user = await db.prepare(
    'SELECT id, username, password_hash, updated_at FROM users WHERE username_lower = ?'
  ).bind(u.lower).first();
  if (!user) {
    await verifySecret(p.password, DUMMY_SECRET_HASH);
    return json(request, { ok: false, error: 'Invalid username or password.' }, 401);
  }

  const valid = await verifySecret(p.password, user.password_hash);
  if (!valid) return json(request, { ok: false, error: 'Invalid username or password.' }, 401);

  waitUntil(
    db.prepare('DELETE FROM sessions WHERE user_id = ? AND expires_at <= ?')
      .bind(user.id, Date.now()).run().catch(() => {})
  );
  const token = await createSession(db, user.id);
  return json(request, {
    ok: true,
    token,
    user: { username: user.username },
    lastSyncMs: user.updated_at || 0,
  });
}

async function handleRecover(request, db, ip) {
  const okIpRate = await checkRateLimit(db, `recover-ip:${ip}`, 30, 15 * 60 * 1000);
  if (!okIpRate) return json(request, { ok: false, error: 'Too many recovery attempts. Wait 15 minutes and retry.' }, 429);

  const parsed = await readJsonBody(request);
  if (parsed.error) return json(request, { ok: false, error: parsed.error }, parsed.status);

  const u = validateUsername(parsed.data.username);
  if (u.error) return json(request, { ok: false, error: 'Invalid username or recovery code.' }, 400);
  const p = validatePassword(parsed.data.newPassword);
  if (p.error) return json(request, { ok: false, error: p.error }, 400);
  const normCode = normalizeRecoveryCode(parsed.data.recoveryCode);
  if (normCode.length < 10) return json(request, { ok: false, error: 'Invalid username or recovery code.' }, 400);

  const okUserRate = await checkRateLimit(db, `recover:${ip}:${u.lower}`, 10, 15 * 60 * 1000);
  if (!okUserRate) return json(request, { ok: false, error: 'Too many recovery attempts. Wait 15 minutes and retry.' }, 429);

  const user = await db.prepare(
    'SELECT id, username, recovery_hash, updated_at FROM users WHERE username_lower = ?'
  ).bind(u.lower).first();
  if (!user) {
    await verifySecret(normCode, DUMMY_SECRET_HASH);
    return json(request, { ok: false, error: 'Invalid username or recovery code.' }, 401);
  }

  const valid = await verifySecret(normCode, user.recovery_hash);
  if (!valid) return json(request, { ok: false, error: 'Invalid username or recovery code.' }, 401);

  const newRecoveryCode = generateRecoveryCode();
  const [newPassHash, newRecoveryHash] = await Promise.all([
    hashSecret(p.password),
    hashSecret(normalizeRecoveryCode(newRecoveryCode)),
  ]);

  await db.prepare('UPDATE users SET password_hash = ?, recovery_hash = ? WHERE id = ?')
    .bind(newPassHash, newRecoveryHash, user.id).run();
  await db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(user.id).run();

  const token = await createSession(db, user.id);
  return json(request, {
    ok: true,
    token,
    user: { username: user.username },
    recoveryCode: newRecoveryCode,
    lastSyncMs: user.updated_at || 0,
  });
}

async function handleMe(request, db) {
  const sess = await getAuthedSession(request, db);
  if (!sess) return json(request, { ok: false, error: 'Unauthorized' }, 401);
  return json(request, {
    ok: true,
    user: { username: sess.username },
    lastSyncMs: sess.updatedAt,
  });
}

async function handleLogout(request, db, ip) {
  if (!checkMemRateLimit(`logout:${ip}`, 30, 60000)) {
    return json(request, { ok: false, error: 'Too many requests' }, 429);
  }
  const authHdr = request.headers.get('Authorization') || '';
  if (authHdr.startsWith('Bearer ')) {
    const token = authHdr.slice(7).trim();
    if (token.length >= 32 && token.length <= 256) {
      const tokenHash = await sha256Hex(token);
      await db.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(tokenHash).run();
    }
  }
  return json(request, { ok: true });
}

async function handleGetProgress(request, db) {
  const sess = await getAuthedSession(request, db);
  if (!sess) return json(request, { ok: false, error: 'Unauthorized' }, 401);
  if (!checkMemRateLimit(`get:${sess.userId}`, 30, 60000)) {
    return json(request, { ok: false, error: 'Too many sync requests. Please wait a moment.' }, 429);
  }
  const row = await db.prepare('SELECT progress_json, updated_at FROM users WHERE id = ?')
    .bind(sess.userId).first();
  if (!row) return json(request, { ok: false, error: 'Unauthorized' }, 401);
  const gz = (typeof row.progress_json === 'string' && row.progress_json.length > 0) ? row.progress_json : null;
  return json(request, { ok: true, gz, updatedAt: row.updated_at || 0 });
}

async function handlePutProgress(request, db) {
  const sess = await getAuthedSession(request, db);
  if (!sess) return json(request, { ok: false, error: 'Unauthorized' }, 401);
  if (!checkMemRateLimit(`put:${sess.userId}`, 45, 60000)) {
    return json(request, { ok: false, error: 'Too many sync requests. Please wait a moment.' }, 429);
  }
  const parsed = await readJsonBody(request, MAX_PROGRESS_BYTES);
  if (parsed.error) return json(request, { ok: false, error: parsed.error }, parsed.status);
  const gz = parsed.data && typeof parsed.data.gz === 'string' ? parsed.data.gz : '';
  if (!gz) return json(request, { ok: false, error: 'Missing compressed progress payload.' }, 400);
  if (!/^[A-Za-z0-9+/=]+$/.test(gz)) {
    return json(request, { ok: false, error: 'Invalid compressed progress format.' }, 400);
  }

  const check = await validateCompressedProgress(gz);
  if (check.error) return json(request, { ok: false, error: check.error }, check.status);

  const hasExpected = parsed.data && Object.prototype.hasOwnProperty.call(parsed.data, 'expectedUpdatedAt')
    && parsed.data.expectedUpdatedAt !== null
    && parsed.data.expectedUpdatedAt !== undefined;
  let expectedUpdatedAt = null;
  if (hasExpected) {
    const expNum = Number(parsed.data.expectedUpdatedAt);
    if (!Number.isFinite(expNum) || expNum < 0 || !Number.isInteger(expNum)) {
      return json(request, { ok: false, error: 'Invalid expectedUpdatedAt value.' }, 400);
    }
    expectedUpdatedAt = expNum;
  }

  if (hasExpected) {
    const candidateNow = Math.max(Date.now(), expectedUpdatedAt + 1);
    const upd = await db.prepare(
      'UPDATE users SET progress_json = ?, updated_at = ? WHERE id = ? AND updated_at = ?'
    ).bind(gz, candidateNow, sess.userId, expectedUpdatedAt).run();
    const changed = upd && upd.meta ? Number(upd.meta.changes || 0) : 0;
    if (changed === 0) {
      const latest = await db.prepare(
        'SELECT progress_json, updated_at FROM users WHERE id = ?'
      ).bind(sess.userId).first();
      if (!latest) return json(request, { ok: false, error: 'Unauthorized' }, 401);
      const latestGz = (typeof latest.progress_json === 'string' && latest.progress_json.length > 0)
        ? latest.progress_json
        : null;
      return json(request, {
        ok: false,
        conflict: true,
        error: 'Cloud progress is newer.',
        gz: latestGz,
        updatedAt: latest.updated_at || 0,
      }, 409);
    }
    return json(request, { ok: true, lastSyncMs: candidateNow });
  }

  // Legacy fallback for cached clients that omit expectedUpdatedAt: ensure updated_at never regresses.
  const candidateNow = Math.max(Date.now(), (sess.updatedAt || 0) + 1);
  const updatedRow = await db.prepare(
    'UPDATE users SET progress_json = ?, updated_at = MAX(?, COALESCE(updated_at, 0) + 1) WHERE id = ? RETURNING updated_at'
  ).bind(gz, candidateNow, sess.userId).first();
  const finalUpdatedAt = (updatedRow && Number.isFinite(updatedRow.updated_at)) ? updatedRow.updated_at : candidateNow;
  return json(request, { ok: true, lastSyncMs: finalUpdatedAt });
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders(request) });
  }

  const db = env && env.DB;
  if (!db) {
    return json(request, { ok: false, error: 'Database binding missing' }, 500);
  }

  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '');
  const ip = request.headers.get('CF-Connecting-IP')
    || (request.headers.get('X-Forwarded-For') || '').split(',')[0].trim()
    || 'unknown';
  const waitUntil = (promise) => {
    if (typeof context.waitUntil === 'function') {
      context.waitUntil(promise);
    }
  };

  try {
    if (request.method === 'GET' && path === '/api/health') {
      return await handleHealth(request);
    }
    if (request.method === 'POST' && path === '/api/guest/ping') {
      return await handleGuestPing(request, db, env, ip);
    }
    if (request.method === 'POST' && path === '/api/auth/register') {
      return await handleRegister(request, db, ip, waitUntil);
    }
    if (request.method === 'POST' && path === '/api/auth/login') {
      return await handleLogin(request, db, ip, waitUntil);
    }
    if (request.method === 'POST' && path === '/api/auth/recover') {
      return await handleRecover(request, db, ip);
    }
    if (request.method === 'GET' && path === '/api/auth/me') {
      return await handleMe(request, db);
    }
    if (request.method === 'POST' && path === '/api/auth/logout') {
      return await handleLogout(request, db, ip);
    }
    if (request.method === 'GET' && path === '/api/progress') {
      return await handleGetProgress(request, db);
    }
    if (request.method === 'PUT' && path === '/api/progress') {
      return await handlePutProgress(request, db);
    }

    return json(request, { ok: false, error: 'Not found' }, 404);
  } catch (err) {
    console.error(JSON.stringify({ path, method: request.method, err: String(err && err.message || err) }));
    return json(request, { ok: false, error: 'Internal server error' }, 500);
  }
}
