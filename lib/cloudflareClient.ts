/**
 * Quickly — client for the Cloudflare test backend (worker/), replacing @supabase/supabase-js.
 *
 * It exposes the part of the supabase-js API the app uses — from(), rpc(), auth, storage,
 * functions.invoke(), channel() — so the services keep working unchanged.
 * Live updates are fetched every few seconds instead of over a WebSocket.
 */
import Constants from 'expo-constants';
import * as SecureStore from 'expo-secure-store';
import { AppState, Platform } from 'react-native';
import type { Session, User } from '@/types/session.types';

// ---------- Where the backend is ----------
function resolveApiUrl(): string {
  const fromEnv = process.env.EXPO_PUBLIC_API_URL;
  if (fromEnv) return fromEnv.replace(/\/+$/, '');
  if (Platform.OS === 'web' && typeof window !== 'undefined' && window.location?.hostname) {
    return `${window.location.protocol === 'https:' ? 'https' : 'http'}://${window.location.hostname}:8787`;
  }
  // In Expo Go the phone reaches the computer through the same address as the Metro bundler.
  const hostUri = Constants.expoConfig?.hostUri || (Constants as any).manifest2?.extra?.expoGo?.debuggerHost || '';
  const host = hostUri.split(':')[0];
  return host ? `http://${host}:8787` : 'http://localhost:8787';
}
export const API_URL = resolveApiUrl();

// ---------- Session storage ----------
const SESSION_KEY = 'quickly-essai-session';
const store = {
  async get(): Promise<string | null> {
    try {
      if (Platform.OS === 'web') return typeof localStorage !== 'undefined' ? localStorage.getItem(SESSION_KEY) : null;
      return await SecureStore.getItemAsync(SESSION_KEY);
    } catch { return null; }
  },
  async set(value: string | null) {
    try {
      if (Platform.OS === 'web') {
        if (typeof localStorage === 'undefined') return;
        if (value === null) localStorage.removeItem(SESSION_KEY); else localStorage.setItem(SESSION_KEY, value);
        return;
      }
      if (value === null) await SecureStore.deleteItemAsync(SESSION_KEY); else await SecureStore.setItemAsync(SESSION_KEY, value);
    } catch { /* keychain unavailable: the session just won't survive a restart */ }
  },
};

type AuthEvent = 'INITIAL_SESSION' | 'SIGNED_IN' | 'SIGNED_OUT' | 'TOKEN_REFRESHED' | 'USER_UPDATED';
type AuthListener = (event: AuthEvent, session: Session | null) => void;

let session: Session | null = null;
let loaded: Promise<void> | null = null;
let refreshing: Promise<void> | null = null;
const authListeners = new Set<AuthListener>();

const loadSession = () => (loaded ??= store.get().then(raw => {
  try { session = raw ? JSON.parse(raw) : null; } catch { session = null; }
}));

async function saveSession(next: Session | null, event?: AuthEvent) {
  session = next;
  await store.set(next ? JSON.stringify(next) : null);
  if (event) authListeners.forEach(l => { try { l(event, next); } catch { /* listener errors stay local */ } });
}

const authError = (message: string, status = 400, code?: string) => ({ name: 'AuthApiError', message, status, code });

// ---------- HTTP ----------
async function call(path: string, init: { method?: string; body?: any; raw?: BodyInit; contentType?: string; auth?: boolean } = {}) {
  if (init.auth !== false) await ensureFreshToken();
  const headers: Record<string, string> = {};
  if (session?.access_token && init.auth !== false) headers.Authorization = `Bearer ${session.access_token}`;
  let body: BodyInit | undefined;
  if (init.raw !== undefined) { body = init.raw; headers['Content-Type'] = init.contentType || 'application/octet-stream'; }
  else if (init.body !== undefined) { body = JSON.stringify(init.body); headers['Content-Type'] = 'application/json'; }
  let response: Response;
  try {
    response = await fetch(API_URL + path, { method: init.method || (body ? 'POST' : 'GET'), headers, body });
  } catch {
    return { status: 0, body: { data: null, error: { message: `Failed to fetch: serveur Cloudflare injoignable (${API_URL})` } } };
  }
  let parsed: any = null;
  try { parsed = await response.json(); } catch { parsed = null; }
  return { status: response.status, body: parsed };
}

async function ensureFreshToken() {
  await loadSession();
  if (!session?.refresh_token) return;
  if (session.expires_at && session.expires_at - 60 > Math.floor(Date.now() / 1000)) return;
  refreshing ??= (async () => {
    const res = await call('/auth/token', { body: { grant_type: 'refresh_token', refresh_token: session!.refresh_token }, auth: false });
    if (res.status === 200 && res.body?.session) await saveSession(res.body.session, 'TOKEN_REFRESHED');
    else if (res.status !== 0) await saveSession(null, 'SIGNED_OUT');
  })().finally(() => { refreshing = null; });
  await refreshing;
}

async function authCall(path: string, body: any, method = 'POST', event: AuthEvent = 'SIGNED_IN') {
  const res = await call(path, { method, body, auth: path === '/auth/user' || path === '/auth/verify' || path === '/auth/logout' });
  if (res.status !== 200) {
    const message = res.body?.error?.message || res.body?.msg || 'Erreur de connexion.';
    return { data: { user: null, session: null }, error: authError(message, res.status, res.body?.error?.code) };
  }
  if (res.body?.session) await saveSession(res.body.session, event);
  return { data: { user: res.body?.user ?? res.body?.session?.user ?? null, session: res.body?.session ?? null }, error: null };
}

// ---------- Query builder (supabase.from) ----------
class QueryBuilder implements PromiseLike<any> {
  private q: any;
  private throwOnErrorFlag = false;
  constructor(table: string) {
    this.q = { table, action: 'select', columns: '*', filters: [], or: [], order: [], returning: false };
  }
  select(columns = '*', options: { count?: string; head?: boolean } = {}) {
    if (this.q.action !== 'select') this.q.returning = true;
    this.q.columns = columns;
    if (options.count) this.q.count = options.count;
    if (options.head) this.q.head = true;
    return this;
  }
  insert(values: any) { this.q.action = 'insert'; this.q.values = values; return this; }
  upsert(values: any, options: { onConflict?: string } = {}) { this.q.action = 'upsert'; this.q.values = values; this.q.onConflict = options.onConflict; return this; }
  update(values: any) { this.q.action = 'update'; this.q.values = values; return this; }
  delete() { this.q.action = 'delete'; return this; }
  private f(col: string, op: string, val: any) { this.q.filters.push({ col, op, val }); return this; }
  eq(col: string, val: any) { return this.f(col, 'eq', val); }
  neq(col: string, val: any) { return this.f(col, 'neq', val); }
  gt(col: string, val: any) { return this.f(col, 'gt', val); }
  gte(col: string, val: any) { return this.f(col, 'gte', val); }
  lt(col: string, val: any) { return this.f(col, 'lt', val); }
  lte(col: string, val: any) { return this.f(col, 'lte', val); }
  like(col: string, val: any) { return this.f(col, 'like', val); }
  ilike(col: string, val: any) { return this.f(col, 'ilike', val); }
  is(col: string, val: any) { return this.f(col, 'is', val); }
  in(col: string, val: any[]) { return this.f(col, 'in', val); }
  filter(col: string, op: string, val: any) { return this.f(col, op, val); }
  match(query: Record<string, any>) { Object.entries(query).forEach(([c, v]) => this.f(c, 'eq', v)); return this; }
  or(text: string) { this.q.or.push(text); return this; }
  order(col: string, options: { ascending?: boolean } = {}) { this.q.order.push({ col, asc: options.ascending !== false }); return this; }
  limit(n: number) { this.q.limit = n; return this; }
  range(from: number, to: number) { this.q.rangeFrom = from; this.q.rangeTo = to; return this; }
  single() { this.q.single = true; return this; }
  maybeSingle() { this.q.maybeSingle = true; return this; }
  abortSignal() { return this; }
  returns() { return this; }
  throwOnError() { this.throwOnErrorFlag = true; return this; }
  private async run() {
    const res = await call('/rest', { body: this.q });
    const out = { data: res.body?.data ?? null, error: res.body?.error ?? (res.status >= 400 ? { message: `Erreur ${res.status}` } : null), count: res.body?.count ?? null, status: res.status, statusText: '' };
    if (out.error && this.throwOnErrorFlag) throw out.error;
    return out;
  }
  then<A = any, B = never>(onfulfilled?: ((value: any) => A | PromiseLike<A>) | null, onrejected?: ((reason: any) => B | PromiseLike<B>) | null) {
    return this.run().then(onfulfilled, onrejected);
  }
}

// ---------- RPC ----------
function rpc(name: string, params: Record<string, any> = {}) {
  const promise = call(`/rpc/${name}`, { body: params }).then(res => ({
    data: res.body?.data ?? null,
    error: res.body?.error ?? (res.status >= 400 || res.status === 0 ? { message: res.body?.error?.message || `Erreur ${res.status}` } : null),
  }));
  return Object.assign(promise, { single: () => promise, maybeSingle: () => promise });
}

// ---------- Live updates (replaces Supabase Realtime) ----------
type Sub = { event: string; table: string; filter?: string; cb: (payload: any) => void };
class Channel {
  subs: Sub[] = [];
  constructor(public name: string) {}
  on(type: string, filter: any, cb: (payload: any) => void) {
    if (type === 'postgres_changes') this.subs.push({ event: filter?.event || '*', table: filter?.table, filter: filter?.filter, cb });
    return this;
  }
  subscribe(cb?: (status: string) => void) { channels.add(this); startPolling(); setTimeout(() => cb?.('SUBSCRIBED'), 0); return this; }
  unsubscribe() { channels.delete(this); return Promise.resolve('ok'); }
}
const channels = new Set<Channel>();
let cursor: number | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
let polling = false;

function matches(sub: Sub, change: any) {
  if (sub.table !== change.table) return false;
  if (sub.event !== '*' && sub.event !== change.eventType) return false;
  if (!sub.filter) return true;
  const m = /^(\w+)=eq\.(.*)$/.exec(sub.filter);
  if (!m) return true;
  const row = change.eventType === 'DELETE' ? change.old : change.new;
  return row && String(row[m[1]]) === m[2];
}

async function poll() {
  if (polling || !channels.size) return;
  polling = true;
  try {
    const res = await call(`/changes?after=${cursor ?? -1}`);
    if (res.status !== 200) return;
    if (cursor !== null) for (const change of res.body.changes || []) {
      const payload = { schema: 'public', table: change.table, eventType: change.eventType, new: change.new, old: change.old, commit_timestamp: change.commit_timestamp, errors: null };
      for (const ch of [...channels]) for (const sub of ch.subs) if (matches(sub, change)) { try { sub.cb(payload); } catch { /* app callback error */ } }
    }
    cursor = res.body.last ?? cursor;
  } finally {
    polling = false;
  }
}

// No polling while the app is in the background (saves battery and data); catch up as soon as it comes back.
let appActive = AppState.currentState !== 'background';
AppState.addEventListener('change', (state) => {
  const wasActive = appActive;
  appActive = state === 'active';
  if (appActive && !wasActive) poll();
});

function startPolling() {
  if (timer) return;
  poll();
  timer = setInterval(() => {
    if (!channels.size) { clearInterval(timer!); timer = null; return; }
    if (appActive) poll();
  }, 3000);
}

// ---------- Storage (R2) ----------
function storageBucket(bucket: string) {
  return {
    async upload(path: string, data: any, options: { contentType?: string; upsert?: boolean } = {}) {
      const res = await call(`/storage/upload?bucket=${encodeURIComponent(bucket)}&path=${encodeURIComponent(path)}&upsert=${options.upsert ? 'true' : 'false'}`,
        { method: 'POST', raw: data, contentType: options.contentType || 'application/octet-stream' });
      return res.status === 200 ? { data: res.body, error: null } : { data: null, error: { message: res.body?.error?.message || 'Envoi impossible.', statusCode: String(res.status) } };
    },
    async createSignedUrl(path: string, expiresIn: number) {
      const res = await call('/storage/sign', { body: { bucket, path, expiresIn } });
      return res.status === 200 ? { data: { signedUrl: res.body.signedUrl }, error: null } : { data: null, error: { message: res.body?.error?.message || 'Fichier introuvable.' } };
    },
    async remove(paths: string[]) {
      const res = await call('/storage/remove', { body: { bucket, paths } });
      return res.status === 200 ? { data: res.body, error: null } : { data: null, error: { message: res.body?.error?.message || 'Suppression impossible.' } };
    },
    getPublicUrl(path: string) { return { data: { publicUrl: `${API_URL}/storage/public/${bucket}/${path}` } }; },
  };
}

// ---------- The client ----------
export function createClient() {
  return {
    from: (table: string) => new QueryBuilder(table),
    rpc, // called unbound by the app: (supabase.rpc as any)(...)
    channel: (name: string) => new Channel(name),
    removeChannel: (ch: Channel) => ch?.unsubscribe?.() ?? Promise.resolve('ok'),
    removeAllChannels: () => { channels.clear(); return Promise.resolve([]); },
    storage: { from: storageBucket },
    functions: {
      async invoke(name: string, options: { body?: any } = {}) {
        const res = await call(`/functions/${name}`, { body: options.body ?? {} });
        if (res.status !== 200) return { data: null, error: { name: 'FunctionsHttpError', message: res.body?.error?.message || `Erreur ${res.status}` } };
        return { data: res.body, error: null };
      },
    },
    auth: {
      async getSession() { await ensureFreshToken(); return { data: { session }, error: null }; },
      async getUser() {
        await loadSession();
        if (!session) return { data: { user: null }, error: authError('Auth session missing!', 401) };
        const res = await call('/auth/user');
        if (res.status !== 200) return { data: { user: null }, error: authError(res.body?.error?.message || 'Session expirée.', res.status) };
        return { data: { user: res.body.user as User }, error: null };
      },
      signUp: (p: { email: string; password: string; options?: { data?: any } }) => authCall('/auth/signup', { email: p.email, password: p.password, data: p.options?.data }),
      signInWithPassword: (p: { email: string; password: string }) => authCall('/auth/token', { grant_type: 'password', email: p.email, password: p.password }),
      async signOut() { await call('/auth/logout', { body: {} }); await saveSession(null, 'SIGNED_OUT'); return { error: null }; },
      async resetPasswordForEmail() { return { data: {}, error: null }; },
      async resend() { return { data: {}, error: null }; },
      signInWithOtp: (p: { phone?: string; email?: string; options?: { data?: any } }) => authCall('/auth/otp', { phone: p.phone, email: p.email, data: p.options?.data }),
      verifyOtp: (p: { phone?: string; email?: string; token: string; type: string }) =>
        authCall('/auth/verify', p, 'POST', p.type === 'phone_change' || p.type === 'email_change' ? 'USER_UPDATED' : 'SIGNED_IN'),
      async signInWithOAuth() {
        return { data: { provider: null, url: null }, error: authError("La connexion Google / Apple n'est pas disponible dans l'essai Cloudflare. Utilisez l'e-mail ou le téléphone.", 400) };
      },
      async exchangeCodeForSession() { return { data: { session: null, user: null }, error: authError('Non disponible dans l’essai Cloudflare.') }; },
      async updateUser(attrs: { password?: string; email?: string; phone?: string; data?: any }) {
        const res = await call('/auth/user', { method: 'PUT', body: attrs });
        if (res.status !== 200) return { data: { user: null }, error: authError(res.body?.error?.message || 'Mise à jour impossible.', res.status) };
        if (session) await saveSession({ ...session, user: res.body.user }, 'USER_UPDATED');
        return { data: { user: res.body.user }, error: null };
      },
      async setSession(tokens: { access_token: string; refresh_token: string }) {
        await saveSession({ access_token: tokens.access_token, refresh_token: tokens.refresh_token, token_type: 'bearer', expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, user: session?.user as User });
        const res = await call('/auth/user');
        if (res.status !== 200) { await saveSession(null); return { data: { session: null, user: null }, error: authError('Session invalide.', 401) }; }
        await saveSession({ ...session!, user: res.body.user }, 'SIGNED_IN');
        return { data: { session, user: res.body.user }, error: null };
      },
      async refreshSession() { if (session) session.expires_at = 0; await ensureFreshToken(); return { data: { session, user: session?.user ?? null }, error: session ? null : authError('Session expirée.', 401) }; },
      onAuthStateChange(listener: AuthListener) {
        authListeners.add(listener);
        loadSession().then(() => listener('INITIAL_SESSION', session));
        return { data: { subscription: { unsubscribe: () => authListeners.delete(listener) } } };
      },
    },
  };
}
