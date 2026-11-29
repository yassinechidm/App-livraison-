// Accounts and sessions, replacing Supabase Auth.
// Email + password, phone / WhatsApp codes (test mode: no SMS or WhatsApp is sent, the code comes from TEST_OTP_CODE),
// signed access tokens (HS256) and refresh tokens stored in D1.
import {HttpError, now, uuid} from './util';

export interface Env {
  DB: D1Database;
  FILES?: R2Bucket;
  JWT_SECRET: string;
  TEST_OTP_CODE?: string;
}

const ACCESS_TTL = 3600; // seconds
const REFRESH_TTL = 30 * 24 * 3600;
const encoder = new TextEncoder();

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64urlJson = (value: unknown) => b64url(encoder.encode(JSON.stringify(value)));
const fromB64url = (text: string) => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const hex = (bytes: ArrayBuffer | Uint8Array) => [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, '0')).join('');

async function hmacKey(secret: string) {
  return crypto.subtle.importKey('raw', encoder.encode(secret), {name: 'HMAC', hash: 'SHA-256'}, false, ['sign', 'verify']);
}

export async function signToken(env: Env, payload: Record<string, unknown>) {
  const head = b64urlJson({alg: 'HS256', typ: 'JWT'});
  const body = b64urlJson(payload);
  const signature = await crypto.subtle.sign('HMAC', await hmacKey(env.JWT_SECRET), encoder.encode(`${head}.${body}`));
  return `${head}.${body}.${b64url(new Uint8Array(signature))}`;
}

export async function verifyToken(env: Env, token: string): Promise<any | null> {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const ok = await crypto.subtle.verify('HMAC', await hmacKey(env.JWT_SECRET), fromB64url(parts[2]), encoder.encode(`${parts[0]}.${parts[1]}`));
  if (!ok) return null;
  try {
    const payload = JSON.parse(new TextDecoder().decode(fromB64url(parts[1])));
    if (typeof payload.exp === 'number' && payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch {
    return null;
  }
}

/** PBKDF2-SHA256, 100 000 iterations (the most Workers allow). The seed script uses the same parameters. */
export async function hashPassword(password: string, saltHex?: string) {
  const salt = saltHex ? Uint8Array.from(saltHex.match(/../g)!.map(h => parseInt(h, 16))) : crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 100000}, key, 256);
  return {hash: hex(bits), salt: hex(salt)};
}

function timingSafeEqualHex(a: string, b: string) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function publicUser(row: any) {
  if (!row) return null;
  return {
    id: row.id,
    aud: 'authenticated',
    role: 'authenticated',
    email: row.email || undefined,
    phone: row.phone || '',
    user_metadata: JSON.parse(row.user_metadata || '{}'),
    app_metadata: {provider: row.email ? 'email' : 'phone'},
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

async function issueSession(env: Env, user: any) {
  const exp = Math.floor(Date.now() / 1000) + ACCESS_TTL;
  const access_token = await signToken(env, {sub: user.id, email: user.email, phone: user.phone, role: 'authenticated', exp});
  const refresh_token = hex(crypto.getRandomValues(new Uint8Array(32)));
  await env.DB.prepare('INSERT INTO refresh_tokens (token, user_id, expires_at) VALUES (?, ?, ?)')
    .bind(refresh_token, user.id, Math.floor(Date.now() / 1000) + REFRESH_TTL).run();
  return {access_token, refresh_token, token_type: 'bearer', expires_in: ACCESS_TTL, expires_at: exp, user: publicUser(user)};
}

/** Same as the app's handle_new_user() trigger: every new account gets a client profile. */
async function createUser(env: Env, fields: {email?: string | null; phone?: string | null; password?: string; metadata?: any}) {
  const id = uuid();
  const time = now();
  const metadata = {...(fields.metadata || {})};
  delete metadata.role; // the role is never taken from the client
  let hash: string | null = null, salt: string | null = null;
  if (fields.password) ({hash, salt} = await hashPassword(fields.password));
  await env.DB.prepare('INSERT INTO users (id, email, phone, password_hash, password_salt, user_metadata, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(id, fields.email || null, fields.phone || null, hash, salt, JSON.stringify(metadata), time, time).run();
  const fullName = metadata.full_name || metadata.name || (fields.email ? fields.email.split('@')[0] : 'Client');
  await env.DB.prepare('INSERT INTO profiles (id, email, full_name, phone, city, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING')
    .bind(id, fields.email || null, fullName, metadata.phone || fields.phone || null, metadata.city || null, 'client', time, time).run();
  return env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(id).first();
}

const normalizeEmail = (email: unknown) => (typeof email === 'string' ? email.trim().toLowerCase() : '');
const normalizePhone = (phone: unknown) => {
  if (typeof phone !== 'string') return '';
  let digits = phone.replace(/[^\d+]/g, '');
  if (digits.startsWith('00')) digits = '+' + digits.slice(2);
  if (digits.startsWith('0')) digits = '+212' + digits.slice(1);
  if (!digits.startsWith('+')) digits = '+' + digits;
  return digits;
};

async function createChallenge(env: Env, target: string, metadata: any = {}) {
  const code = env.TEST_OTP_CODE || '123456';
  await env.DB.prepare('INSERT INTO otp_challenges (target, code, metadata, attempts, expires_at) VALUES (?, ?, ?, 0, ?) ON CONFLICT(target) DO UPDATE SET code = excluded.code, metadata = excluded.metadata, attempts = 0, expires_at = excluded.expires_at')
    .bind(target, code, JSON.stringify(metadata || {}), Math.floor(Date.now() / 1000) + 600).run();
}

async function consumeChallenge(env: Env, target: string, code: string) {
  const row: any = await env.DB.prepare('SELECT * FROM otp_challenges WHERE target = ?').bind(target).first();
  if (!row || row.expires_at < Math.floor(Date.now() / 1000)) throw new HttpError(400, 'Code incorrect ou expiré.', 'otp_expired');
  if (row.attempts >= 5) throw new HttpError(429, 'Trop de tentatives. Veuillez patienter avant de réessayer.');
  if (!timingSafeEqualHex(String(code || '').padEnd(6), String(row.code).padEnd(6))) {
    await env.DB.prepare('UPDATE otp_challenges SET attempts = attempts + 1 WHERE target = ?').bind(target).run();
    throw new HttpError(400, 'Code incorrect ou expiré.', 'otp_expired');
  }
  await env.DB.prepare('DELETE FROM otp_challenges WHERE target = ?').bind(target).run();
  return JSON.parse(row.metadata || '{}');
}

/** Signs in (or creates) the account behind a verified phone or email code. */
async function sessionForTarget(env: Env, kind: 'phone' | 'email', target: string, metadata: any) {
  let user: any = await env.DB.prepare(`SELECT * FROM users WHERE ${kind} = ?`).bind(target).first();
  if (!user) user = await createUser(env, {[kind]: target, metadata: {...metadata, [kind]: target}});
  return issueSession(env, user);
}

export async function userFromRequest(env: Env, request: Request) {
  const header = request.headers.get('Authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!token) return null;
  const payload = await verifyToken(env, token);
  if (!payload?.sub) return null;
  return env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(payload.sub).first<any>();
}

export async function handleAuth(env: Env, request: Request, action: string, body: any) {
  switch (action) {
    case 'signup': {
      const email = normalizeEmail(body.email);
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new HttpError(400, 'Adresse e-mail invalide.');
      if (typeof body.password !== 'string' || body.password.length < 6) throw new HttpError(400, 'Le mot de passe doit contenir au moins 6 caractères.');
      if (await env.DB.prepare('SELECT 1 FROM users WHERE email = ?').bind(email).first()) throw new HttpError(400, 'User already registered', 'user_already_exists');
      const user = await createUser(env, {email, password: body.password, metadata: body.data});
      const session = await issueSession(env, user); // test mode: no confirmation e-mail
      return {user: session.user, session};
    }
    case 'token': {
      if (body.grant_type === 'refresh_token') {
        const row: any = await env.DB.prepare('SELECT * FROM refresh_tokens WHERE token = ?').bind(body.refresh_token || '').first();
        if (!row || row.expires_at < Math.floor(Date.now() / 1000)) throw new HttpError(401, 'Invalid Refresh Token', 'refresh_token_not_found');
        await env.DB.prepare('DELETE FROM refresh_tokens WHERE token = ?').bind(row.token).run();
        const user = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(row.user_id).first();
        if (!user) throw new HttpError(401, 'Invalid Refresh Token');
        const session = await issueSession(env, user);
        return {user: session.user, session};
      }
      const email = normalizeEmail(body.email);
      const user: any = await env.DB.prepare('SELECT * FROM users WHERE email = ?').bind(email).first();
      if (!user || !user.password_hash) throw new HttpError(400, 'Invalid login credentials', 'invalid_credentials');
      const {hash} = await hashPassword(String(body.password || ''), user.password_salt);
      if (!timingSafeEqualHex(hash, user.password_hash)) throw new HttpError(400, 'Invalid login credentials', 'invalid_credentials');
      const session = await issueSession(env, user);
      return {user: session.user, session};
    }
    case 'otp': {
      if (body.phone) {
        const phone = normalizePhone(body.phone);
        if (phone.length < 10) throw new HttpError(400, 'Numéro de téléphone invalide.');
        await createChallenge(env, phone, body.data);
      } else {
        const email = normalizeEmail(body.email);
        if (!email) throw new HttpError(400, 'Adresse e-mail invalide.');
        await createChallenge(env, email, body.data);
      }
      return {user: null, session: null, messageId: null};
    }
    case 'verify': {
      const type = String(body.type || '');
      if (type === 'phone_change' || type === 'email_change') {
        const current: any = await userFromRequest(env, request);
        if (!current) throw new HttpError(401, 'Not authenticated');
        const kind = type === 'phone_change' ? 'phone' : 'email';
        const target = kind === 'phone' ? normalizePhone(body.phone) : normalizeEmail(body.email);
        await consumeChallenge(env, target, body.token);
        await env.DB.prepare(`UPDATE users SET ${kind} = ?, updated_at = ? WHERE id = ?`).bind(target, now(), current.id).run();
        await env.DB.prepare(`UPDATE profiles SET ${kind} = ?, updated_at = ? WHERE id = ?`).bind(target, now(), current.id).run();
        const session = await issueSession(env, await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(current.id).first());
        return {user: session.user, session};
      }
      if (body.phone) {
        const phone = normalizePhone(body.phone);
        const metadata = await consumeChallenge(env, phone, body.token);
        const session = await sessionForTarget(env, 'phone', phone, metadata);
        return {user: session.user, session};
      }
      const email = normalizeEmail(body.email);
      const metadata = await consumeChallenge(env, email, body.token);
      const session = await sessionForTarget(env, 'email', email, metadata);
      return {user: session.user, session};
    }
    case 'logout': {
      const user: any = await userFromRequest(env, request);
      if (user) await env.DB.prepare('DELETE FROM refresh_tokens WHERE user_id = ?').bind(user.id).run();
      return {};
    }
    case 'user': {
      const user: any = await userFromRequest(env, request);
      if (!user) throw new HttpError(401, 'Auth session missing!', 'session_not_found');
      if (request.method === 'GET') return {user: publicUser(user)};
      // PUT: change password, e-mail, phone or profile metadata
      if (typeof body.password === 'string') {
        if (body.password.length < 6) throw new HttpError(400, 'Le mot de passe doit contenir au moins 6 caractères.');
        const {hash, salt} = await hashPassword(body.password);
        await env.DB.prepare('UPDATE users SET password_hash = ?, password_salt = ?, updated_at = ? WHERE id = ?').bind(hash, salt, now(), user.id).run();
      }
      if (typeof body.email === 'string') {
        const email = normalizeEmail(body.email);
        await env.DB.prepare('UPDATE users SET email = ?, updated_at = ? WHERE id = ?').bind(email, now(), user.id).run();
        await env.DB.prepare('UPDATE profiles SET email = ?, updated_at = ? WHERE id = ?').bind(email, now(), user.id).run();
      }
      if (typeof body.phone === 'string') await createChallenge(env, normalizePhone(body.phone)); // confirmed later with verify(phone_change)
      if (body.data && typeof body.data === 'object') {
        const metadata = {...JSON.parse(user.user_metadata || '{}'), ...body.data};
        delete metadata.role;
        await env.DB.prepare('UPDATE users SET user_metadata = ?, updated_at = ? WHERE id = ?').bind(JSON.stringify(metadata), now(), user.id).run();
      }
      return {user: publicUser(await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(user.id).first())};
    }
    case 'recover':
    case 'resend':
      return {}; // test mode: no e-mail is sent
    default:
      throw new HttpError(404, 'Action de connexion inconnue.');
  }
}

/** Replaces the Supabase Edge Function "whatsapp-otp" (test mode: nothing is sent, the code is TEST_OTP_CODE). */
export async function handleWhatsAppOtp(env: Env, body: any) {
  const phone = normalizePhone(body.phone);
  if (phone.length < 10) return {success: false, error: 'Numéro de téléphone invalide.'};
  if (body.action === 'request-otp') {
    await createChallenge(env, phone, {full_name: body.full_name, city: body.city, phone});
    return {success: true, message: `Mode test : aucun WhatsApp n'est envoyé. Utilisez le code ${env.TEST_OTP_CODE || '123456'}.`, cooldownSeconds: 30};
  }
  if (body.action === 'verify-otp') {
    try {
      const metadata = await consumeChallenge(env, phone, body.otp);
      return {success: true, session: await sessionForTarget(env, 'phone', phone, metadata)};
    } catch (error: any) {
      return {success: false, error: error.message};
    }
  }
  return {success: false, error: 'Action inconnue.'};
}
