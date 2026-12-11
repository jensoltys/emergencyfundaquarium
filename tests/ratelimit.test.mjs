// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 the Emergency Fund Aquarium authors. See LICENSE.
// Rate limits hold under parallel requests, the wrong-password lockout can't be
// used to lock a real owner out, signup codes have a wrong-guess budget, and one
// used reset link ends all of them.
// Run: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/worker.js';
import { withAuthHits, loginAllKey } from './_auth-hits.mjs';
import { overLimit } from '../src/lib/ratelimit.js';
import { netKey } from '../src/lib/auth-kit.js';

const ORIGIN = 'https://emergencyfundaquarium.com';
const SECRET = 'test-secret-test-secret-test-secret-1234';

async function hashPw(pw) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(pw), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' }, key, 256);
  const hex = (u) => [...u].map(b => b.toString(16).padStart(2, '0')).join('');
  return `pbkdf2:${hex(salt)}:${hex(new Uint8Array(bits))}`;
}
async function sha256Hex(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}
// One hash of 'correct-horse-1', shared by tests that don't care about a fresh salt.
const PW_HASH = await hashPw('correct-horse-1');
const b64 = (s) => Buffer.from(s).toString('base64url');
async function hs256(payload, secret) {
  const data = `${b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))}.${b64(JSON.stringify(payload))}`;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data));
  return `${data}.${Buffer.from(sig).toString('base64url')}`;
}

// Stateful D1 stand-in. Single statements answer after a tick, like a real
// round trip, so parallel requests interleave. A batch runs as one unit, the
// way a D1 batch (one transaction) does.
// auth-kit counters (table auth_hits) need their own little store in a fake D1.
const memDB = (...a) => withAuthHits(memDBRaw(...a));
function memDBRaw({ user = null, codeHash = null, resetHash = null } = {}) {
  const rl = [];
  const log = [];
  let resetUsed = false;
  const db = { codeLive: true, failRateLimits: false };
  const handle = (sql, a) => {
    log.push({ sql, args: a });
    if (db.failRateLimits && /rate_limits/.test(sql)) throw new Error('D1 down');
    if (db.failDaily && /email_daily/.test(sql)) throw new Error('D1 down');
    if (/COUNT\(\*\) AS n FROM rate_limits/.test(sql)) return { results: [{ n: rl.filter(r => r.key === a[0] && r.created_at >= a[1]).length }] };
    if (/COUNT\(\*\) as c FROM rate_limits/.test(sql)) return { c: rl.filter(r => r.key === a[0] && r.created_at > a[1]).length };
    if (/^INSERT INTO rate_limits/.test(sql)) { rl.push({ key: a[0], created_at: a[1] }); return { meta: { changes: 1 } }; }
    if (/^DELETE FROM rate_limits WHERE key IN \(\?, \?\)$/.test(sql)) { for (let i = rl.length - 1; i >= 0; i--) if (a.includes(rl[i].key)) rl.splice(i, 1); return { meta: { changes: 1 } }; }
    if (/^DELETE FROM rate_limits WHERE key = \?$/.test(sql)) { for (let i = rl.length - 1; i >= 0; i--) if (rl[i].key === a[0]) rl.splice(i, 1); return { meta: { changes: 1 } }; }
    if (/^UPDATE email_verification_tokens SET used=1 WHERE user_id=\? AND used=0$/.test(sql)) { db.codeLive = false; return { meta: { changes: 1 } }; }
    if (/^UPDATE email_verification_tokens SET used=1 WHERE user_id=\? AND used=0 AND \?=1$/.test(sql)) { if (a[1] === 1) db.codeLive = false; return { meta: { changes: a[1] === 1 ? 1 : 0 } }; }
    if (/^INSERT INTO email_verification_tokens/.test(sql)) { codeHash = a[0]; db.codeLive = true; return { meta: { changes: 1 } }; }
    if (/^DELETE FROM rate_limits WHERE rowid IN/.test(sql)) { const i = rl.map(r => r.key).lastIndexOf(a[0]); if (i >= 0) rl.splice(i, 1); return { meta: { changes: i >= 0 ? 1 : 0 } }; }
    if (/^DELETE FROM rate_limits WHERE substr\(key/.test(sql)) { for (let i = rl.length - 1; i >= 0; i--) if (rl[i].key.startsWith(a[1]) || rl[i].key === a[2]) rl.splice(i, 1); return { meta: { changes: 1 } }; }
    if (/^DELETE FROM rate_limits/.test(sql)) return { meta: { changes: 0 } };
    if (/INSERT INTO email_daily/.test(sql)) return { n: 1 };
    if (/^SELECT .* FROM users WHERE email/.test(sql)) return user && a[0] === user.email ? { ...user } : null;
    if (/^SELECT .* FROM users WHERE id/.test(sql)) return user ? { ...user } : null;
    if (/^SELECT token FROM email_verification_tokens WHERE user_id/.test(sql)) return db.codeLive && codeHash && a.includes(codeHash) ? { token: codeHash } : null;
    if (/^SELECT token, user_id, expires_at, used FROM reset_tokens/.test(sql)) return resetHash && a[0] === resetHash && !resetUsed ? { token: resetHash, user_id: user.id, expires_at: new Date(Date.now() + 3600000).toISOString(), used: 0 } : null;
    if (/^UPDATE reset_tokens SET used=1 WHERE token=\? AND used=0/.test(sql)) { const ok = !resetUsed && a[0] === resetHash; if (ok) resetUsed = true; return { meta: { changes: ok ? 1 : 0 } }; }
    if (/^UPDATE users SET password_hash/.test(sql)) { user.password_hash = a[0]; if (/token_version/.test(sql)) user.token_version = (user.token_version || 0) + 1; if (/email_verified=1/.test(sql)) user.email_verified = 1; return { meta: { changes: 1 } }; }
    // auth-kit tokenVersionBumpStmt (rides in the same batch as the password write)
    if (/^UPDATE users SET token_version = COALESCE\(token_version, 0\) \+ 1 WHERE id = \?$/.test(sql)) { if (user && a[0] === user.id) user.token_version = (user.token_version || 0) + 1; return { meta: { changes: 1 } }; }
    return undefined;
  };
  const tick = () => new Promise(r => setTimeout(r, 0));
  return {
    log, rl, db,
    prepare(sql) {
      let args = [];
      const stmt = {
        bind(...x) { args = x; return stmt; },
        async first() { await tick(); const v = handle(sql, args); return v && v.results ? v.results[0] : (v ?? null); },
        async all() { await tick(); return handle(sql, args) ?? { results: [] }; },
        async run() { await tick(); return handle(sql, args) ?? { meta: { changes: 1 } }; },
        exec() { return handle(sql, args) ?? { meta: { changes: 1 } }; },
      };
      return stmt;
    },
    async batch(stmts) { await tick(); return stmts.map(s => s.exec()); },
  };
}
function post(path, body, { ip = '203.0.113.5', method = 'POST', cookie } = {}) {
  return new Request(ORIGIN + path, {
    method,
    headers: { 'Content-Type': 'application/json', Origin: ORIGIN, 'CF-Connecting-IP': ip, ...(cookie ? { Cookie: cookie } : {}) },
    body: JSON.stringify(body),
  });
}
async function call(req, env) {
  const r = await worker.fetch(req, { AUTH_MAIL_MIN_MS: '0', ...env }, { waitUntil() {} });
  return { status: r.status, headers: r.headers, body: await r.json().catch(() => null) };
}
const quiet = async (fn) => { const o = console.log; console.log = () => {}; try { return await fn(); } finally { console.log = o; } };

test('overLimit: 20 parallel hits on a cap of 5 let exactly 5 through', async () => {
  const env = { DB: memDB() };
  const out = await Promise.all(Array.from({ length: 20 }, () => overLimit(env, 'k', 5, 60)));
  assert.equal(out.filter(x => x === false).length, 5);
  // Refused hits are taken back out, so the key holds only the 5 that counted.
  assert.equal(env.DB.rl.filter(r => r.key === 'k').length, 5);
});

test('a burst of 20 parallel feedback posts from one network: exactly 5 get through, no 500', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('{}', { status: 200 });
  try {
    const env = { JWT_SECRET: SECRET, FEEDBACK_WEBHOOK_URL: 'https://hooks.example.com/fb', DB: memDB() };
    const rs = await Promise.all(Array.from({ length: 20 }, () => call(post('/api/feedback', { type: 'bug', message: 'The tank is blank' }), env)));
    const count = (s) => rs.filter(r => r.status === s).length;
    assert.equal(count(200), 5);
    assert.equal(count(429), 15);
  } finally { globalThis.fetch = realFetch; }
});

test('netKey (auth-kit): IPv6 addresses in one /64 share a key, IPv4 is kept apart, no raw address', async () => {
  const env = { JWT_SECRET: SECRET };
  const k = (ip) => netKey(env, new Request(ORIGIN, { headers: { 'CF-Connecting-IP': ip } }));
  assert.equal(await k('2001:db8:1:2:aaaa::1'), await k('2001:db8:1:2:bbbb:cccc:dddd:eeee'));
  assert.notEqual(await k('2001:db8:1:2::1'), await k('2001:db8:1:3::1'));
  assert.notEqual(await k('198.51.100.7'), await k('198.51.100.8'));
  assert.doesNotMatch(await k('198.51.100.7'), /198/);
});

test('login lockout: 5 wrong tries lock that network only, the owner still gets in from another', async () => {
  const user = { id: 'u1', email: 'owner@example.com', password_hash: await hashPw('correct-horse-1'), token_version: 0, email_verified: 1, newsletter_consent: 0 };
  const env = { JWT_SECRET: SECRET, DB: memDB({ user }) };
  await quiet(async () => {
    const login = (password, ip) => call(post('/api/auth/login', { email: user.email, password }, { ip }), env);
    for (let i = 0; i < 5; i++) assert.equal((await login('wrong-password-1', '203.0.113.9')).status, 401);
    const locked = await login('correct-horse-1', '203.0.113.9');
    assert.equal(locked.status, 429, 'the guessing network is locked, even with the right password');
    assert.equal(locked.headers.get('Set-Cookie'), null);
    const owner = await login('correct-horse-1', '198.51.100.20');
    assert.equal(owner.status, 200, 'the owner on another network is not locked out');
    assert.match(owner.headers.get('Set-Cookie') || '', /efa_session=/);
    // No raw address in any stored key.
    assert.ok([...env.DB.rl, ...env.DB.authHits].every(r => !/203\.0\.113\.9|198\.51\.100\.20/.test(r.key)));
  });
});

test('login lockout: a right password hands its try back, so normal use never locks', async () => {
  const user = { id: 'u1', email: 'owner@example.com', password_hash: await hashPw('correct-horse-1'), token_version: 0, email_verified: 1, newsletter_consent: 0 };
  const env = { JWT_SECRET: SECRET, DB: memDB({ user }) };
  await quiet(async () => {
    for (let i = 0; i < 8; i++) assert.equal((await call(post('/api/auth/login', { email: user.email, password: 'correct-horse-1' }, { ip: '203.0.113.50' }), env)).status, 200);
    assert.equal(env.DB.authHits.filter(r => r.key.startsWith('failed-login')).length, 0);
  });
});

test('login lockout: 10 parallel wrong passwords from one network, exactly 5 are checked', async () => {
  const user = { id: 'u1', email: 'owner@example.com', password_hash: await hashPw('correct-horse-1'), token_version: 0, email_verified: 1, newsletter_consent: 0 };
  const env = { JWT_SECRET: SECRET, DB: memDB({ user }) };
  await quiet(async () => {
    const rs = await Promise.all(Array.from({ length: 10 }, () => call(post('/api/auth/login', { email: user.email, password: 'wrong-password-1' }, { ip: '203.0.113.77' }), env)));
    assert.equal(rs.filter(r => r.status === 401).length, 5);
    assert.equal(rs.filter(r => r.status === 429).length, 5);
    assert.equal(rs.filter(r => r.status >= 500).length, 0);
  });
});

test('change password: a signed-in session cannot guess the current password past the lockout', async () => {
  const user = { id: 'u1', email: 'owner@example.com', password_hash: await hashPw('correct-horse-1'), token_version: 0, email_verified: 1 };
  const env = { JWT_SECRET: SECRET, DB: memDB({ user }) };
  const cookie = 'efa_session=' + await hs256({ sub: 'u1', tv: 0, exp: Math.floor(Date.now() / 1000) + 3600 }, SECRET);
  const tryPw = (current_password) => call(post('/api/auth/password', { current_password, password: 'brand-new-pass-1' }, { method: 'PUT', cookie }), env);
  for (let i = 0; i < 5; i++) assert.equal((await tryPw('wrong-password-' + i)).status, 401);
  assert.equal((await tryPw('correct-horse-1')).status, 429);
  assert.equal(user.token_version, 0, 'password unchanged');
});

test('a session token with no version is refused', async () => {
  const env = { JWT_SECRET: SECRET, DB: memDB({ user: { id: 'u1', email: 'a@example.com', token_version: 0 } }) };
  const cookie = 'efa_session=' + await hs256({ sub: 'u1', exp: Math.floor(Date.now() / 1000) + 3600 }, SECRET);
  const r = await worker.fetch(new Request(ORIGIN + '/api/me', { headers: { Cookie: cookie } }), env, { waitUntil() {} });
  assert.equal(r.status, 401);
});

test('verify-code: a guessing network runs out of tries, and the owner on another network still verifies', async () => {
  const user = { id: 'u1', email: 'new@example.com', password_hash: await hashPw('correct-horse-1'), token_version: 0, email_verified: 0, newsletter_consent: 0 };
  const env = { JWT_SECRET: SECRET, DB: memDB({ user, codeHash: await sha256Hex('u1:123456') }) };
  const guess = (code, ip, password = 'correct-horse-1') => call(post('/api/auth/verify-code', { email: user.email, code, password }, { ip }), env);
  const lookups = () => env.DB.log.filter(l => /^SELECT token FROM email_verification_tokens/.test(l.sql)).length;
  // The stranger doesn't know the password (one who does burns the code after 5, see below).
  for (let i = 0; i < 5; i++) assert.equal((await guess('00000' + i, '203.0.113.10', 'not-the-password')).status, 400);
  assert.equal(lookups(), 5);
  // 6th try from the same network: refused before the code is even looked up, right code or not.
  assert.equal((await guess('123456', '203.0.113.10')).status, 400);
  assert.equal(lookups(), 5);
  // Nobody's code was burned by the stranger.
  assert.equal(env.DB.db.codeLive, true);
  // The owner, on their own network, still gets in with the real code.
  // No clearing needed: the stranger's per-minute tries are counted against the stranger's network only.
  const owner = await guess('123456', '198.51.100.44');
  assert.equal(owner.status, 200);
  assert.match(owner.headers.get('Set-Cookie') || '', /efa_session=/);
});

test('verify-code: one account gets 30 tries a day from all networks, right password or not, then every try is refused', async () => {
  const user = { id: 'u1', email: 'new@example.com', password_hash: await hashPw('correct-horse-1'), token_version: 0, email_verified: 0, newsletter_consent: 0 };
  const env = { JWT_SECRET: SECRET, DB: memDB({ user, codeHash: await sha256Hex('u1:123456') }) };
  // 30 wrong-password tries, each from its own network (no network near its own cap).
  for (let i = 0; i < 30; i++) assert.equal((await call(post('/api/auth/verify-code', { email: user.email, code: '00' + String(4000 + i), password: 'not-the-password' }, { ip: `203.0.113.${i + 1}` }), env)).status, 400);
  assert.equal(env.DB.rl.filter(r => r.key === 'verify-try:u1').length, 30, 'every try charged, none handed back');
  const lookups = () => env.DB.log.filter(l => /^SELECT token FROM email_verification_tokens/.test(l.sql)).length;
  const before = lookups();
  // The 31st, even with the right code and password, is refused before anything is checked.
  const r = await call(post('/api/auth/verify-code', { email: user.email, code: '123456', password: 'correct-horse-1' }, { ip: '198.51.100.44' }), env);
  assert.equal(r.status, 400);
  assert.equal(r.headers.get('Set-Cookie'), null);
  assert.equal(lookups(), before);
  assert.equal(env.DB.db.codeLive, true, 'refused, not burned');
});

test('verify-code: wrong-password and right-password misses do the same database work', async () => {
  const user = () => ({ id: 'u1', email: 'new@example.com', password_hash: PW_HASH, token_version: 0, email_verified: 0, newsletter_consent: 0 });
  const shape = async (code, password) => {
    const env = { JWT_SECRET: SECRET, DB: memDB({ user: user(), codeHash: await sha256Hex('u1:123456') }) };
    const r = await call(post('/api/auth/verify-code', { email: 'new@example.com', code, password }), env);
    assert.equal(r.status, 400);
    return env.DB.log.map(l => l.sql);
  };
  assert.deepEqual(await shape('123456', 'not-the-password'), await shape('654321', 'correct-horse-1'));
});

test('verify-code: wrong-password guesses from many networks never burn the owner\'s code', async () => {
  const user = { id: 'u1', email: 'new@example.com', password_hash: await hashPw('correct-horse-1'), token_version: 0, email_verified: 0, newsletter_consent: 0 };
  const env = { JWT_SECRET: SECRET, DB: memDB({ user, codeHash: await sha256Hex('u1:123456') }) };
  for (let i = 0; i < 25; i++) assert.equal((await call(post('/api/auth/verify-code', { email: user.email, code: '00' + String(3000 + i), password: 'not-the-password' }, { ip: `203.0.113.${i + 1}` }), env)).status, 400);
  assert.equal(env.DB.db.codeLive, true, 'still live');
  assert.equal(env.DB.rl.filter(r => r.key === 'verify-miss-code:u1' || r.key === 'verify-miss-all:u1').length, 0, 'burn counters untouched');
  const owner = await call(post('/api/auth/verify-code', { email: user.email, code: '123456', password: 'correct-horse-1' }, { ip: '198.51.100.44' }), env);
  assert.equal(owner.status, 200);
});

test('verify-code: unknown and already-verified addresses still run one password check', async () => {
  const realDerive = crypto.subtle.deriveBits.bind(crypto.subtle);
  let derives = 0;
  crypto.subtle.deriveBits = async (...a) => { derives++; return realDerive(...a); };
  try {
    const verified = { id: 'u2', email: 'done@example.com', password_hash: await hashPw('correct-horse-1'), token_version: 0, email_verified: 1, newsletter_consent: 0 };
    for (const [db, email] of [[memDB(), 'nobody@example.com'], [memDB({ user: verified }), verified.email]]) {
      derives = 0;
      const r = await call(post('/api/auth/verify-code', { email, code: '123456', password: 'correct-horse-1' }), { JWT_SECRET: SECRET, DB: db });
      assert.equal(r.status, 400);
      assert.equal(derives, 1, `${email}: one PBKDF2`);
    }
  } finally { crypto.subtle.deriveBits = realDerive; }
});

test('login: 50 misses across all networks refuse the account outright, and a finished reset clears it', async () => {
  const user = { id: 'u1', email: 'owner@example.com', password_hash: await hashPw('correct-horse-1'), token_version: 0, email_verified: 1, newsletter_consent: 0 };
  const raw = 'b'.repeat(64);
  const env = { JWT_SECRET: SECRET, DB: memDB({ user, resetHash: await sha256Hex(raw) }) };
  env.DB.seedAuthHits(await loginAllKey(env, 'owner@example.com'), 50);
  await quiet(async () => {
    const t0 = Date.now();
    const r = await call(post('/api/auth/login', { email: user.email, password: 'correct-horse-1' }, { ip: '198.51.100.20' }), env);
    assert.equal(r.status, 429, 'refused, even with the right password');
    assert.equal(r.headers.get('Set-Cookie'), null);
    assert.ok(Date.now() - t0 < 1000, 'refused at once, no waiting');
    assert.equal((await call(post('/api/auth/reset-confirm', { token: raw, password: 'brand-new-pass-1' }), env)).status, 200);
    assert.equal((await call(post('/api/auth/login', { email: user.email, password: 'brand-new-pass-1' }, { ip: '198.51.100.20' }), env)).status, 200, 'reset clears the count');
  });
});

test('login: 60 parallel wrong passwords from 60 networks, at most 50 are checked', async () => {
  const user = { id: 'u1', email: 'owner@example.com', password_hash: PW_HASH, token_version: 0, email_verified: 1, newsletter_consent: 0 };
  const env = { JWT_SECRET: SECRET, DB: memDB({ user }) };
  await quiet(async () => {
    const rs = await Promise.all(Array.from({ length: 60 }, (_, i) => call(post('/api/auth/login', { email: user.email, password: 'wrong-password-1' }, { ip: `203.0.${Math.floor(i / 200)}.${(i % 200) + 1}` }), env)));
    assert.ok(rs.filter(r => r.status === 401).length <= 50);
    assert.equal(rs.filter(r => r.status === 429).length, 60 - rs.filter(r => r.status === 401).length);
  });
});

test('change password: strangers failing logins elsewhere never block the signed-in owner', async () => {
  const user = { id: 'u1', email: 'owner@example.com', password_hash: await hashPw('correct-horse-1'), token_version: 0, email_verified: 1 };
  const env = { JWT_SECRET: SECRET, DB: memDB({ user }) };
  env.DB.seedAuthHits(await loginAllKey(env, 'owner@example.com'), 50);
  const cookie = 'efa_session=' + await hs256({ sub: 'u1', tv: 0, exp: Math.floor(Date.now() / 1000) + 3600 }, SECRET);
  await quiet(async () => {
    const r = await call(post('/api/auth/password', { current_password: 'correct-horse-1', password: 'brand-new-pass-1' }, { method: 'PUT', cookie }), env);
    assert.equal(r.status, 200, 'the account-wide login count does not apply to a signed-in check');
  });
  assert.equal(user.token_version, 1, 'password changed');
  const allKey = await loginAllKey(env, 'owner@example.com');
  assert.equal(env.DB.authHits.filter(r => r.key === allKey).length, 50, 'the signed-in check never touches the account-wide count');
});

test('delete account: the account-wide login count never blocks it, the per-network cap still does', async () => {
  const user = { id: 'u1', email: 'owner@example.com', password_hash: await hashPw('correct-horse-1'), token_version: 0, email_verified: 1 };
  const env = { JWT_SECRET: SECRET, DB: memDB({ user }) };
  env.DB.seedAuthHits(await loginAllKey(env, 'owner@example.com'), 50);
  const cookie = 'efa_session=' + await hs256({ sub: 'u1', tv: 0, exp: Math.floor(Date.now() / 1000) + 3600 }, SECRET);
  await quiet(async () => {
    const del = (current_password, ip) => call(post('/api/auth/account', { current_password }, { method: 'DELETE', cookie, ip }), env);
    for (let i = 0; i < 5; i++) assert.equal((await del('wrong-password-' + i, '203.0.113.31')).status, 401, 'checked despite 50 account-wide misses');
    assert.equal((await del('correct-horse-1', '203.0.113.31')).status, 429, 'the per-network cap still refuses');
    const allKey = await loginAllKey(env, 'owner@example.com');
    assert.equal(env.DB.authHits.filter(r => r.key === allKey).length, 50, 'account-wide count untouched');
  });
});

test('verify-code: a resend does NOT reset the day of tries, so resending cannot buy more guesses', async () => {
  const realFetch = globalThis.fetch;
  let lastCode = null;
  globalThis.fetch = async (url, init) => { const m = /code is (\d{6})/.exec(JSON.parse(init.body).subject || ''); if (m) lastCode = m[1]; return new Response('{}', { status: 200 }); };
  try {
    const user = { id: 'u1', email: 'new@example.com', password_hash: await hashPw('correct-horse-1'), token_version: 0, email_verified: 0, newsletter_consent: 0 };
    const env = { JWT_SECRET: SECRET, RESEND_API_KEY: 'test', DB: memDB({ user, codeHash: await sha256Hex('u1:123456') }) };
    for (let i = 0; i < 30; i++) env.DB.rl.push({ key: 'verify-try:u1', created_at: Math.floor(Date.now() / 1000) });
    env.DB.rl.push({ key: 'verify-miss-code:u1', created_at: Math.floor(Date.now() / 1000) });
    await quiet(async () => {
      assert.equal((await call(post('/api/auth/resend-verification', { email: user.email }, { ip: '198.51.100.44' }), env)).status, 200);
    });
    assert.ok(lastCode, 'a new code was mailed');
    assert.equal(env.DB.rl.filter(r => r.key === 'verify-try:u1').length, 30, 'the day of tries is kept');
    assert.equal(env.DB.rl.filter(r => r.key === 'verify-miss-code:u1').length, 0, 'the per-code miss count starts fresh');
    const lookups = () => env.DB.log.filter(l => /^SELECT token FROM email_verification_tokens/.test(l.sql)).length;
    const before = lookups();
    const owner = await call(post('/api/auth/verify-code', { email: user.email, code: lastCode, password: 'correct-horse-1' }, { ip: '198.51.100.44' }), env);
    assert.equal(owner.status, 400, 'still out of tries for the day');
    assert.equal(lookups(), before, 'no code checked past the day cap');
  } finally { globalThis.fetch = realFetch; }
});

test('codes issued: at most 5 codes a day per account, and the 6th resend answers the same while sending nothing', async () => {
  const realFetch = globalThis.fetch; const sent = [];
  globalThis.fetch = async (url) => { sent.push(String(url)); return new Response('{}', { status: 200 }); };
  try {
    const user = { id: 'u1', email: 'new@example.com', password_hash: await hashPw('correct-horse-1'), token_version: 0, email_verified: 0, newsletter_consent: 0 };
    const env = { JWT_SECRET: SECRET, RESEND_API_KEY: 'test', DB: memDB({ user }) };
    const answers = [];
    await quiet(async () => {
      for (let i = 0; i < 7; i++) {
        // Clear every other cap (resend per minute, mail per address/network): this test is about codes issued.
        env.DB.rl.splice(0, env.DB.rl.length, ...env.DB.rl.filter(r => r.key.startsWith('verify-codes-issued:')));
        env.DB.authHits.splice(0, env.DB.authHits.length); // route caps live in auth-kit's table
        const r = await call(post('/api/auth/resend-verification', { email: user.email }, { ip: `203.0.113.${i + 1}` }), env);
        answers.push({ status: r.status, body: r.body });
      }
    });
    const mails = sent.filter(u => u.includes('api.resend.com')).length;
    assert.equal(mails, 5, 'only 5 codes went out');
    assert.equal(env.DB.log.filter(l => /^INSERT INTO email_verification_tokens/.test(l.sql)).length, 5, 'only 5 codes were made');
    for (const a of answers) assert.deepEqual(a, answers[0], 'every answer is identical');
    assert.equal(env.DB.rl.filter(r => r.key === 'verify-codes-issued:u1').length, 5, 'refused issues are handed back, the cap holds');
  } finally { globalThis.fetch = realFetch; }
});

test('codes issued: a counting error sends no code (fail closed) and the answer does not change', async () => {
  const realFetch = globalThis.fetch; const sent = [];
  globalThis.fetch = async (url) => { sent.push(String(url)); return new Response('{}', { status: 200 }); };
  try {
    const user = { id: 'u1', email: 'new@example.com', password_hash: await hashPw('correct-horse-1'), token_version: 0, email_verified: 0, newsletter_consent: 0 };
    const env = { JWT_SECRET: SECRET, RESEND_API_KEY: 'test', DB: memDB({ user }) };
    const base = env.DB.prepare.bind(env.DB);
    env.DB.prepare = (sql) => {
      const st = base(sql);
      const b = st.bind;
      st.bind = (...a) => { if (a.some(x => typeof x === 'string' && x.startsWith('verify-codes-issued:'))) { st.exec = () => { throw new Error('D1 down'); }; st.run = async () => { throw new Error('D1 down'); }; } return b(...a); };
      return st;
    };
    const e = console.error; console.error = () => {};
    let r;
    try { r = await quiet(() => call(post('/api/auth/resend-verification', { email: user.email }), env)); } finally { console.error = e; }
    assert.equal(r.status, 200);
    assert.equal(r.body.email_sent, true);
    assert.equal(sent.filter(u => u.includes('api.resend.com')).length, 0, 'nothing sent');
  } finally { globalThis.fetch = realFetch; }
});

test('AUTH_MAIL_MIN_MS is ignored outside the test runner', async () => {
  const saved = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  try {
    const t0 = Date.now();
    const r = await call(post('/api/auth/reset-request', { email: 'nobody@example.com' }), { JWT_SECRET: SECRET, AUTH_MAIL_MIN_MS: '0', DB: memDB() });
    assert.equal(r.status, 200);
    assert.ok(Date.now() - t0 >= 1150, 'the full wait still applies');
  } finally { if (saved !== undefined) process.env.NODE_TEST_CONTEXT = saved; }
});

test('reset-request: a D1 error answers the same generic success, not a 500', async () => {
  const user = { id: 'u1', email: 'owner@example.com', password_hash: 'x', token_version: 0, email_verified: 1 };
  const env = { JWT_SECRET: SECRET, RESEND_API_KEY: 'test', DB: memDB({ user }) };
  env.DB.db.failDaily = true;
  const e = console.error; console.error = () => {};
  try {
    const r = await quiet(() => call(post('/api/auth/reset-request', { email: user.email }), env));
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { success: true });
  } finally { console.error = e; }
});

test('verify-code: right-password guesses spread across many networks burn the code after 5, and a resend brings a working one', async () => {
  const realFetch = globalThis.fetch;
  let lastCode = null;
  globalThis.fetch = async (url, init) => { const m = /code is (\d{6})/.exec(JSON.parse(init.body).subject || ''); if (m) lastCode = m[1]; return new Response('{}', { status: 200 }); };
  try {
    const user = { id: 'u1', email: 'new@example.com', password_hash: await hashPw('correct-horse-1'), token_version: 0, email_verified: 0, newsletter_consent: 0 };
    const env = { JWT_SECRET: SECRET, RESEND_API_KEY: 'test', DB: memDB({ user, codeHash: await sha256Hex('u1:123456') }) };
    const guess = (code, ip) => call(post('/api/auth/verify-code', { email: user.email, code, password: 'correct-horse-1' }, { ip }), env);
    // 4 wrong guesses from 4 networks leave the code live; the 5th burns it.
    for (let i = 0; i < 4; i++) assert.equal((await guess('00' + String(1000 + i), `203.0.113.${i + 1}`)).status, 400);
    assert.equal(env.DB.db.codeLive, true, '4 misses: still live');
    assert.equal((await guess('001004', '203.0.113.5')).status, 400);
    assert.equal(env.DB.db.codeLive, false, 'the 5th miss burned the code');
    // Even the right code is dead now, from any network.
    const lookupsBefore = env.DB.log.filter(l => /^SELECT token FROM email_verification_tokens/.test(l.sql)).length;
    assert.equal((await guess('123456', '198.51.100.44')).status, 400);
    assert.ok(env.DB.log.filter(l => /^SELECT token FROM email_verification_tokens/.test(l.sql)).length <= lookupsBefore + 1);
    // The owner asks for a new code; it starts with a fresh count and works.
    assert.equal((await call(post('/api/auth/resend-verification', { email: user.email }, { ip: '198.51.100.44' }), env)).status, 200);
    assert.equal(env.DB.rl.filter(r => r.key === 'verify-miss-code:u1').length, 0, 'fresh code, fresh count');
    assert.ok(lastCode, 'a new code was mailed');
    const owner = await guess(lastCode, '198.51.100.44');
    assert.equal(owner.status, 200, 'the fresh code verifies the owner');
    assert.match(owner.headers.get('Set-Cookie') || '', /efa_session=/);
  } finally { globalThis.fetch = realFetch; }
});

test('verify-code: 40 parallel wrong guesses from 40 networks: at most 30 codes are checked and the code burns', async () => {
  const user = { id: 'u1', email: 'new@example.com', password_hash: await hashPw('correct-horse-1'), token_version: 0, email_verified: 0, newsletter_consent: 0 };
  const env = { JWT_SECRET: SECRET, DB: memDB({ user, codeHash: await sha256Hex('u1:123456') }) };
  await quiet(() => Promise.all(Array.from({ length: 40 }, (_, i) => call(post('/api/auth/verify-code', { email: user.email, code: '00' + String(2000 + i), password: 'correct-horse-1' }, { ip: `203.0.113.${i + 1}` }), env))));
  assert.ok(env.DB.log.filter(l => /^SELECT token FROM email_verification_tokens/.test(l.sql)).length <= 30);
  assert.equal(env.DB.rl.filter(r => r.key === 'verify-try:u1').length, 30);
  assert.equal(env.DB.db.codeLive, false);
});

test('verify-code: a wrong password with the right code answers exactly like a wrong code, and stays counted', async () => {
  const user = { id: 'u1', email: 'new@example.com', password_hash: await hashPw('correct-horse-1'), token_version: 0, email_verified: 0, newsletter_consent: 0 };
  const env = { JWT_SECRET: SECRET, DB: memDB({ user, codeHash: await sha256Hex('u1:123456') }) };
  const wrongPw = await call(post('/api/auth/verify-code', { email: user.email, code: '123456', password: 'not-the-password' }), env);
  const wrongCode = await call(post('/api/auth/verify-code', { email: user.email, code: '654321', password: 'correct-horse-1' }), env);
  assert.deepEqual([wrongPw.status, wrongPw.body], [wrongCode.status, wrongCode.body]);
  assert.equal(wrongPw.headers.get('Set-Cookie'), null);
  // Both tries stay on the per-network budget: a wrong password is no refund.
  assert.equal(env.DB.rl.filter(r => r.key.startsWith('verify-miss:u1|')).length, 2);
});

test('limits fail closed on a D1 error: overLimit refuses unless the caller opts into failing open', async () => {
  const env = { DB: memDB() };
  env.DB.db.failRateLimits = true;
  const out = await quiet(async () => {
    const e = console.error; console.error = () => {};
    try { return [await overLimit(env, 'k', 5, 60), await overLimit(env, 'k', 5, 60, { failOpen: true })]; } finally { console.error = e; }
  });
  assert.deepEqual(out, [true, false]);
});

test('login with D1 rate limits down: refused, never let through unmetered', async () => {
  const user = { id: 'u1', email: 'owner@example.com', password_hash: await hashPw('correct-horse-1'), token_version: 0, email_verified: 1, newsletter_consent: 0 };
  const env = { JWT_SECRET: SECRET, DB: memDB({ user }) };
  env.DB.db.failRateLimits = true;
  env.DB.authHitsFail = () => true; // auth-kit's table down too
  const e = console.error; console.error = () => {};
  try {
    const r = await quiet(() => call(post('/api/auth/login', { email: user.email, password: 'correct-horse-1' }), env));
    assert.equal(r.status, 429);
    assert.equal(r.headers.get('Set-Cookie'), null);
    const v = await quiet(() => call(post('/api/auth/verify-code', { email: user.email, code: '123456', password: 'correct-horse-1' }), env));
    assert.ok(v.status === 429 || v.status === 400);
    assert.equal(v.headers.get('Set-Cookie'), null);
  } finally { console.error = e; }
});

test('email_sent reads the same whether the address is unknown, verified, capped or really sent', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('{}', { status: 200 });
  try {
    const user = { id: 'u1', email: 'pending@example.com', password_hash: await hashPw('correct-horse-1'), token_version: 0, email_verified: 0, newsletter_consent: 0 };
    const env = { JWT_SECRET: SECRET, RESEND_API_KEY: 'test', DB: memDB({ user }) };
    // The 1-a-minute resend cap is cleared between calls: this test is about the answer, not that cap.
    const resend = async (email, ip) => {
      env.DB.authHits.splice(0, env.DB.authHits.length, ...env.DB.authHits.filter(r => !r.key.startsWith('verify-resend')));
      return (await call(post('/api/auth/resend-verification', { email }, { ip }), env)).body;
    };
    const sent = await resend(user.email, '198.51.100.1');
    const unknown = await resend('nobody@example.com', '198.51.100.2');
    // Fill this network's daily mail cap so the next real send is skipped.
    const netRows = env.DB.rl.filter(r => r.key.startsWith('verify-mail-net:'));
    const capKey = netRows[0].key;
    for (let i = 0; i < 10; i++) env.DB.rl.push({ key: capKey, created_at: Math.floor(Date.now() / 1000) });
    const capped = await resend(user.email, '198.51.100.1');
    user.email_verified = 1;
    const verified = await resend(user.email, '198.51.100.3');
    assert.deepEqual(new Set([sent, unknown, capped, verified].map(b => JSON.stringify(b))).size, 1);
  } finally { globalThis.fetch = realFetch; }
});

test('verify-code: the right code is not charged to the wrong-guess budget', async () => {
  const user = { id: 'u1', email: 'new@example.com', password_hash: await hashPw('correct-horse-1'), token_version: 0, email_verified: 0, newsletter_consent: 0 };
  const env = { JWT_SECRET: SECRET, DB: memDB({ user, codeHash: await sha256Hex('u1:123456') }) };
  await call(post('/api/auth/verify-code', { email: user.email, code: '123456', password: 'correct-horse-1' }), env);
  assert.equal(env.DB.rl.filter(r => r.key.startsWith('verify-miss')).length, 0);
});

test('reset-confirm: one used link ends every reset link, verifies the account and cannot be replayed', async () => {
  const user = { id: 'u1', email: 'owner@example.com', password_hash: await hashPw('old-password-11'), token_version: 0, email_verified: 0, newsletter_consent: 0 };
  const raw = 'a'.repeat(64);
  const env = { JWT_SECRET: SECRET, DB: memDB({ user, resetHash: await sha256Hex(raw) }) };
  env.DB.seedAuthHits(await loginAllKey(env, 'owner@example.com'), 1);
  await quiet(async () => {
    const [a, b] = await Promise.all([1, 2].map(() => call(post('/api/auth/reset-confirm', { token: raw, password: 'brand-new-pass-1' }), env)));
    assert.deepEqual([a.status, b.status].sort(), [200, 400], 'two requests racing with one link: one wins');
  });
  assert.equal(user.email_verified, 1);
  assert.equal(user.token_version, 1);
  assert.ok(env.DB.log.some(l => l.sql === 'UPDATE reset_tokens SET used=1 WHERE user_id=?'));
  assert.equal(env.DB.authHits.filter(r => r.key.startsWith('failed-login')).length, 0, 'wrong-password counts cleared');
  assert.equal((await call(post('/api/auth/reset-confirm', { token: 'short', password: 'brand-new-pass-1' }), env)).status, 400);
});

test('JSON answers are never cached', async () => {
  const r = await worker.fetch(new Request(ORIGIN + '/api/pro-status'), { JWT_SECRET: SECRET, DB: memDB() }, { waitUntil() {} });
  assert.equal(r.headers.get('Cache-Control'), 'no-store');
});

test('mail: one network naming many addresses stops at 10 verification mails a day', async () => {
  const realFetch = globalThis.fetch; const sent = [];
  globalThis.fetch = async (url) => { sent.push(String(url)); return new Response('{}', { status: 200 }); };
  try {
    const env = { JWT_SECRET: SECRET, RESEND_API_KEY: 'test', DB: memDB() };
    for (let i = 0; i < 14; i++) {
      // Clear the per-network auth cap between calls: this test is about mail, not the 10-per-5-minutes cap.
      env.DB.authHits.splice(0, env.DB.authHits.length, ...env.DB.authHits.filter(r => !r.key.startsWith('auth:')));
      const r = await call(post('/api/auth/signup', { email: `person${i}@example.com`, password: 'correct-horse-1' }, { ip: '203.0.113.200' }), env);
      assert.equal(r.status, 200);
      assert.equal(r.body.email_sent, true, 'the answer never changes');
    }
    assert.equal(sent.filter(u => u.includes('api.resend.com')).length, 10);
    // Another network still gets its mail.
    await call(post('/api/auth/signup', { email: 'other@example.com', password: 'correct-horse-1' }, { ip: '198.51.100.1' }), env);
    assert.equal(sent.filter(u => u.includes('api.resend.com')).length, 11);
  } finally { globalThis.fetch = realFetch; }
});

test('deposits: the per-account cap answers 400, not a write', async () => {
  const env = { JWT_SECRET: SECRET, DB: memDB({ user: { id: 'u1', email: 'a@example.com', token_version: 0 } }) };
  const base = env.DB.prepare.bind(env.DB);
  env.DB.prepare = (sql) => {
    const st = base(sql);
    if (/^SELECT id FROM goals/.test(sql)) st.first = async () => ({ id: 'g1' });
    if (/^INSERT INTO deposits/.test(sql)) { assert.match(sql, /WHERE \(SELECT COUNT\(\*\) FROM deposits WHERE user_id=\?\) < \?/); st.run = async () => ({ meta: { changes: 0 } }); }
    return st;
  };
  const cookie = 'efa_session=' + await hs256({ sub: 'u1', tv: 0, exp: Math.floor(Date.now() / 1000) + 3600 }, SECRET);
  const r = await call(post('/api/deposits', { amount: 5 }, { cookie }), env);
  assert.equal(r.status, 400);
  assert.match(r.body.error, /5,000 deposits/);
});

test('signup, resend and reset answer no sooner than the set wait, whether or not the address has an account', async () => {
  const user = { id: 'u1', email: 'owner@example.com', password_hash: await hashPw('correct-horse-1'), token_version: 0, email_verified: 1, newsletter_consent: 0 };
  const timed = async (path, body) => {
    const env = { JWT_SECRET: SECRET, AUTH_MAIL_MIN_MS: '150', DB: memDB({ user }) };
    const t0 = Date.now();
    const r = await worker.fetch(post(path, body), env, { waitUntil() {} });
    return { ms: Date.now() - t0, status: r.status };
  };
  for (const [path, body] of [
    ['/api/auth/reset-request', { email: 'nobody@example.com' }], ['/api/auth/reset-request', { email: user.email }], ['/api/auth/reset-request', { email: 'not-an-email' }],
    ['/api/auth/resend-verification', { email: 'nobody@example.com' }], ['/api/auth/signup', { email: user.email, password: 'correct-horse-1' }], ['/api/auth/signup', { email: 'bad', password: 'x' }],
  ]) {
    const r = await timed(path, body);
    assert.ok(r.ms >= 145, `${path} ${JSON.stringify(body)} answered in ${r.ms}ms`);
  }
});

test('readJson: a body over 64 KB with no Content-Length is refused without a server error', async () => {
  const big = new ReadableStream({ start(c) { for (let i = 0; i < 40; i++) c.enqueue(new TextEncoder().encode('x'.repeat(4096))); c.close(); } });
  const req = new Request(ORIGIN + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: ORIGIN }, body: big, duplex: 'half' });
  const r = await call(req, { JWT_SECRET: SECRET, DB: memDB() });
  assert.equal(r.status, 400);
});

test('goals and achievements: one account cannot grow without limit', async () => {
  const env = { JWT_SECRET: SECRET, DB: memDB({ user: { id: 'u1', email: 'a@example.com', token_version: 0 } }) };
  const base = env.DB.prepare.bind(env.DB);
  let achSql = '';
  env.DB.prepare = (sql) => {
    const st = base(sql);
    if (/^SELECT COUNT\(\*\) AS n FROM goals WHERE user_id=\?$/.test(sql)) st.first = async () => ({ n: 200 });
    if (/INTO achievements/.test(sql)) achSql = sql;
    return st;
  };
  const cookie = 'efa_session=' + await hs256({ sub: 'u1', tv: 0, exp: Math.floor(Date.now() / 1000) + 3600 }, SECRET);
  const g = await call(post('/api/goals', { name: 'One more', target_amount: 100 }, { cookie }), env);
  assert.equal(g.status, 400);
  assert.match(g.body.error, /200 goals/);
  await call(post('/api/achievements', { keys: ['creature:clownfish'] }, { cookie }), env);
  assert.match(achSql, /WHERE \(SELECT COUNT\(\*\) FROM achievements WHERE user_id=\?\) < \?/);
});

test('pages carry HSTS', async () => {
  const ASSETS = { async fetch() { return new Response('<html></html>', { headers: { 'Content-Type': 'text/html' } }); } };
  const r = await worker.fetch(new Request(ORIGIN + '/'), { JWT_SECRET: SECRET, ASSETS, DB: memDB() }, { waitUntil() {} });
  assert.match(r.headers.get('Strict-Transport-Security') || '', /max-age=31536000/);
});
