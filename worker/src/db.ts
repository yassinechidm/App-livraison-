// Database access for the app, replacing Supabase's REST API (PostgREST) and its row-level security.
// The app sends the same query it built with supabase-js (table, filters, order, limit, values);
// this file runs it on D1 and applies, in code, the access rules of the Supabase migrations.
import {Env} from './auth';
import {ACTIVE_STATUSES, HttpError, now, uuid} from './util';

// ---------- Table metadata ----------
type Meta = {bool?: string[]; json?: string[]; updatedAt?: boolean; createdAt?: boolean};
export const TABLES: Record<string, Meta> = {
  profiles: {updatedAt: true, createdAt: true},
  couriers: {bool: ['is_available'], updatedAt: true, createdAt: true},
  categories: {bool: ['is_active'], updatedAt: true, createdAt: true},
  products: {bool: ['is_available'], updatedAt: true, createdAt: true},
  restaurants: {bool: ['is_active'], updatedAt: true, createdAt: true},
  restaurant_menu_items: {bool: ['is_popular', 'is_available'], json: ['customization_groups'], updatedAt: true, createdAt: true},
  addresses: {bool: ['is_default'], createdAt: true},
  promo_codes: {bool: ['is_active'], createdAt: true},
  orders: {bool: ['is_package_delivery'], json: ['package_details', 'courier_tags'], updatedAt: true, createdAt: true},
  order_items: {json: ['selected_customizations']},
  notifications: {bool: ['is_read'], json: ['data'], createdAt: true},
  user_push_tokens: {bool: ['is_active'], updatedAt: true, createdAt: true},
};

// Embedded selects the app uses, e.g. select('*, order_items(*)'): child table -> foreign key column.
const RELATIONS: Record<string, Record<string, string>> = {
  orders: {order_items: 'order_id'},
  restaurants: {restaurant_menu_items: 'restaurant_id'},
};

const IDENT = /^[a-z_][a-z0-9_]*$/;
const columnCache = new Map<string, Map<string, string>>(); // table -> column -> kind

async function columns(env: Env, table: string) {
  let cols = columnCache.get(table);
  if (cols) return cols;
  cols = new Map();
  const meta = TABLES[table] || {};
  const info = await env.DB.prepare(`PRAGMA table_info("${table}")`).all<any>();
  for (const c of info.results) {
    const kind = meta.bool?.includes(c.name) ? 'bool' : meta.json?.includes(c.name) ? 'json' : 'plain';
    cols.set(c.name, kind);
  }
  const extra = await env.DB.prepare('SELECT col, kind FROM _extra_columns WHERE tbl = ?').bind(table).all<any>();
  for (const c of extra.results) cols.set(c.col, c.kind === 'bool' || c.kind === 'json' ? c.kind : 'plain');
  columnCache.set(table, cols);
  return cols;
}

/** The app sometimes writes fields the schema lacks (e.g. addresses.street). Add them instead of failing (test copy only). */
async function ensureColumns(env: Env, table: string, row: Record<string, unknown>) {
  const cols = await columns(env, table);
  for (const [key, value] of Object.entries(row)) {
    if (cols.has(key)) continue;
    if (!IDENT.test(key)) throw new HttpError(400, `Colonne invalide : ${key}`);
    if (cols.size >= 80) throw new HttpError(400, `Colonne inconnue : ${key}`);
    const kind = typeof value === 'boolean' ? 'bool' : value !== null && typeof value === 'object' ? 'json' : typeof value === 'number' ? 'number' : 'text';
    const sqlType = kind === 'bool' ? 'INTEGER' : kind === 'number' ? 'REAL' : 'TEXT';
    await env.DB.prepare(`ALTER TABLE "${table}" ADD COLUMN "${key}" ${sqlType}`).run();
    await env.DB.prepare('INSERT OR REPLACE INTO _extra_columns (tbl, col, kind) VALUES (?, ?, ?)').bind(table, key, kind).run();
    cols.set(key, kind === 'bool' || kind === 'json' ? kind : 'plain');
  }
  return cols;
}

function encode(kind: string | undefined, value: unknown) {
  if (value === undefined) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (kind === 'json' || (value !== null && typeof value === 'object')) return value === null ? null : JSON.stringify(value);
  return value as any;
}

export async function decodeRow(env: Env, table: string, row: any) {
  if (!row) return row;
  const cols = await columns(env, table);
  const out: any = {};
  for (const [key, value] of Object.entries(row)) {
    const kind = cols.get(key);
    if (kind === 'bool') out[key] = value === null ? null : !!value;
    else if (kind === 'json' && typeof value === 'string') {
      try { out[key] = JSON.parse(value); } catch { out[key] = value; }
    } else out[key] = value;
  }
  return out;
}

// ---------- Who is calling ----------
export interface Ctx {
  env: Env;
  uid: string | null;
  role: string; // 'anon' | 'client' | 'admin' | 'delivery' ...
  courierId: string | null;
  system?: boolean; // server-side work (RPCs, notifications): rules do not apply, like SECURITY DEFINER
  cache: Map<string, any>;
}

export async function makeCtx(env: Env, user: any | null): Promise<Ctx> {
  const ctx: Ctx = {env, uid: user?.id || null, role: 'anon', courierId: null, cache: new Map()};
  if (ctx.uid) {
    const profile: any = await env.DB.prepare('SELECT role FROM profiles WHERE id = ?').bind(ctx.uid).first();
    ctx.role = String(profile?.role || 'client').toLowerCase();
    const courier: any = await env.DB.prepare('SELECT id FROM couriers WHERE user_id = ?').bind(ctx.uid).first();
    ctx.courierId = courier?.id || null;
  }
  return ctx;
}

export const systemCtx = (ctx: Ctx): Ctx => ({...ctx, system: true});
const isAdmin = (ctx: Ctx) => ctx.system || ctx.role === 'admin';
export const isDelivery = (ctx: Ctx) => ['delivery', 'courier', 'driver'].includes(ctx.role);

// ---------- Access rules (ported from the RLS policies in supabase/migrations) ----------
function orderVisible(ctx: Ctx, o: any) {
  return o.user_id === ctx.uid || isAdmin(ctx) ||
    (isDelivery(ctx) && ((ACTIVE_STATUSES.includes(o.status) && !o.courier_id) || (o.courier_id && o.courier_id === ctx.courierId)));
}

async function clientCourierIds(ctx: Ctx): Promise<Set<string>> {
  if (!ctx.cache.has('courierIds')) {
    const rows = ctx.uid ? (await ctx.env.DB.prepare("SELECT courier_id FROM orders WHERE user_id = ? AND courier_id IS NOT NULL AND status IN ('OUT_FOR_DELIVERY', 'DELIVERED')").bind(ctx.uid).all<any>()).results : [];
    ctx.cache.set('courierIds', new Set(rows.map(r => r.courier_id)));
  }
  return ctx.cache.get('courierIds');
}

async function parentOrder(ctx: Ctx, orderId: string) {
  const key = 'order:' + orderId;
  if (!ctx.cache.has(key)) ctx.cache.set(key, await ctx.env.DB.prepare('SELECT * FROM orders WHERE id = ?').bind(orderId).first());
  return ctx.cache.get(key);
}

export async function canSelect(ctx: Ctx, table: string, r: any): Promise<boolean> {
  if (isAdmin(ctx)) return true;
  switch (table) {
    case 'profiles': return r.id === ctx.uid;
    case 'couriers': return (!!ctx.uid && r.user_id === ctx.uid) || (await clientCourierIds(ctx)).has(r.id);
    case 'categories': case 'restaurants': case 'promo_codes': return r.is_active === true || r.is_active === 1;
    case 'products': case 'restaurant_menu_items': return r.is_available === true || r.is_available === 1;
    case 'addresses': case 'notifications': case 'user_push_tokens': return !!ctx.uid && r.user_id === ctx.uid;
    case 'orders': return orderVisible(ctx, r);
    case 'order_items': { const o = await parentOrder(ctx, r.order_id); return !!o && orderVisible(ctx, o); }
    default: return false;
  }
}

async function canInsert(ctx: Ctx, table: string, r: any): Promise<boolean> {
  if (isAdmin(ctx)) return true;
  switch (table) {
    case 'profiles':
      if (r.id !== ctx.uid) return false;
      r.role = 'client'; // a user can never create their own profile with another role
      return true;
    case 'addresses': case 'user_push_tokens': return !!ctx.uid && r.user_id === ctx.uid;
    default: return false; // catalogue, promo codes, couriers: admins only; orders and order items: only through rpc_create_order
  }
}

const ORDER_LOCKED = ['subtotal', 'delivery_fee', 'discount_amount', 'total', 'user_id', 'order_number', 'payment_method'];

async function canUpdate(ctx: Ctx, table: string, old: any, patch: any): Promise<boolean> {
  if (isAdmin(ctx)) return true;
  switch (table) {
    case 'profiles':
      if (old.id !== ctx.uid) return false;
      if ('role' in patch && String(patch.role).toLowerCase() !== String(old.role).toLowerCase())
        throw new HttpError(403, 'Privilege Escalation Blocked: You are not authorized to modify user roles.');
      return true;
    case 'couriers': return !!ctx.uid && old.user_id === ctx.uid;
    case 'addresses': case 'notifications': case 'user_push_tokens':
      return !!ctx.uid && old.user_id === ctx.uid && (!('user_id' in patch) || patch.user_id === ctx.uid);
    case 'orders': {
      if (!(isDelivery(ctx) && old.courier_id && old.courier_id === ctx.courierId)) return false;
      for (const col of ORDER_LOCKED) if (col in patch && patch[col] !== old[col])
        throw new HttpError(403, 'Security Alert: Tampering with financial or identity columns of an order is strictly forbidden.');
      return true;
    }
    default: return false;
  }
}

async function canDelete(ctx: Ctx, table: string, old: any): Promise<boolean> {
  if (isAdmin(ctx)) return true;
  return ['addresses', 'notifications', 'user_push_tokens'].includes(table) && !!ctx.uid && old.user_id === ctx.uid;
}

// ---------- Query building ----------
type Filter = {col: string; op: string; val: any};

function parseOr(text: string): Filter[] {
  const parts: string[] = [];
  let depth = 0, cur = '';
  for (const ch of text) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; } else cur += ch;
  }
  if (cur) parts.push(cur);
  return parts.map(p => {
    const [col, op, ...rest] = p.split('.');
    let val: any = rest.join('.');
    if (op === 'in') val = val.replace(/^\(|\)$/g, '').split(',');
    if (op === 'is') val = val === 'null' ? null : val === 'true';
    return {col, op, val};
  });
}

function filterSql(f: Filter, cols: Map<string, string>, params: any[]): string {
  if (!IDENT.test(f.col)) throw new HttpError(400, `Colonne invalide : ${f.col}`);
  if (!cols.has(f.col)) throw new HttpError(400, `column "${f.col}" does not exist`, '42703');
  const c = `"${f.col}"`;
  const v = (x: any) => { params.push(typeof x === 'boolean' ? (x ? 1 : 0) : x); return '?'; };
  switch (f.op) {
    case 'eq': return f.val === null ? `${c} IS NULL` : `${c} = ${v(f.val)}`;
    case 'neq': return f.val === null ? `${c} IS NOT NULL` : `${c} != ${v(f.val)}`;
    case 'gt': return `${c} > ${v(f.val)}`;
    case 'gte': return `${c} >= ${v(f.val)}`;
    case 'lt': return `${c} < ${v(f.val)}`;
    case 'lte': return `${c} <= ${v(f.val)}`;
    case 'like': return `${c} LIKE ${v(f.val)}`;
    case 'ilike': return `lower(${c}) LIKE lower(${v(f.val)})`;
    case 'is': return f.val === null ? `${c} IS NULL` : `${c} = ${v(f.val)}`;
    case 'in': {
      const list = Array.isArray(f.val) ? f.val : [];
      if (!list.length) return '0';
      return `${c} IN (${list.map(x => v(x)).join(', ')})`;
    }
    default: throw new HttpError(400, `Filtre non pris en charge : ${f.op}`);
  }
}

function whereClause(q: any, cols: Map<string, string>, params: any[]) {
  const clauses = (q.filters || []).map((f: Filter) => filterSql(f, cols, params));
  for (const orText of q.or || []) clauses.push('(' + parseOr(orText).map(f => filterSql(f, cols, params)).join(' OR ') + ')');
  return clauses.length ? ' WHERE ' + clauses.join(' AND ') : '';
}

function orderClause(q: any, cols: Map<string, string>) {
  const parts = (q.order || []).filter((o: any) => IDENT.test(o.col) && cols.has(o.col)).map((o: any) =>
    // PostgreSQL puts NULLs last when ascending and first when descending; SQLite does the opposite.
    o.asc === false ? `("${o.col}" IS NULL) DESC, "${o.col}" DESC` : `("${o.col}" IS NULL) ASC, "${o.col}" ASC`);
  return parts.length ? ' ORDER BY ' + parts.join(', ') : '';
}

/** Parses "*, order_items(*)" or "id, role" into plain columns and embedded child tables. */
function parseSelect(text: string | undefined) {
  const out = {all: false, cols: [] as string[], embeds: [] as {table: string; cols: string}[]};
  const source = (text || '*').replace(/\s+/g, '');
  let depth = 0, cur = '';
  const tokens: string[] = [];
  for (const ch of source) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) { tokens.push(cur); cur = ''; } else cur += ch;
  }
  if (cur) tokens.push(cur);
  for (const t of tokens) {
    const m = /^(?:\w+:)?(\w+)(?:!\w+)?\((.*)\)$/.exec(t);
    if (m) out.embeds.push({table: m[1], cols: m[2]});
    else if (t === '*') out.all = true;
    else if (t) out.cols.push(t.split(':').pop()!.split('::')[0]);
  }
  return out;
}

function project(row: any, sel: ReturnType<typeof parseSelect>) {
  if (sel.all) return row;
  const out: any = {};
  for (const c of sel.cols) out[c] = row[c] ?? null;
  for (const e of sel.embeds) out[e.table] = row[e.table];
  return out;
}

async function attachEmbeds(ctx: Ctx, table: string, rows: any[], sel: ReturnType<typeof parseSelect>) {
  for (const e of sel.embeds) {
    const fk = RELATIONS[table]?.[e.table];
    if (!fk) throw new HttpError(400, `Could not find a relationship between '${table}' and '${e.table}'`, 'PGRST200');
    const ids = rows.map(r => r.id);
    const children: any[] = [];
    for (let i = 0; i < ids.length; i += 90) {
      const chunk = ids.slice(i, i + 90);
      if (!chunk.length) continue;
      const res = await ctx.env.DB.prepare(`SELECT * FROM "${e.table}" WHERE "${fk}" IN (${chunk.map(() => '?').join(',')})`).bind(...chunk).all<any>();
      children.push(...res.results);
    }
    const childSel = parseSelect(e.cols);
    const byParent = new Map<string, any[]>();
    for (const raw of children) {
      const child = await decodeRow(ctx.env, e.table, raw);
      if (!(await canSelect(ctx, e.table, child))) continue;
      if (!byParent.has(child[fk])) byParent.set(child[fk], []);
      byParent.get(child[fk])!.push(project(child, childSel));
    }
    for (const r of rows) r[e.table] = byParent.get(r.id) || [];
  }
}

// ---------- Change log (live updates) and order side effects ----------
export async function logChange(env: Env, table: string, event: string, newRow: any, oldRow: any) {
  await env.DB.prepare('INSERT INTO _changes (tbl, event, new_row, old_row, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(table, event, newRow ? JSON.stringify(newRow) : null, oldRow ? JSON.stringify(oldRow) : null, now()).run();
}

type Hook = (ctx: Ctx, table: string, event: string, newRow: any, oldRow: any) => Promise<void>;
let afterWriteHook: Hook | null = null;
export const setAfterWriteHook = (hook: Hook) => { afterWriteHook = hook; };

async function afterWrite(ctx: Ctx, table: string, event: string, newRow: any, oldRow: any) {
  await logChange(ctx.env, table, event, newRow, oldRow);
  if (afterWriteHook) await afterWriteHook(ctx, table, event, newRow, oldRow);
}

// ---------- Row writes used by the query endpoint and by RPCs ----------
function withDefaults(table: string, row: any) {
  const meta = TABLES[table];
  const time = now();
  const out = {...row};
  if (!out.id) out.id = uuid();
  if (meta.createdAt && !out.created_at) out.created_at = time;
  if (meta.updatedAt && !out.updated_at) out.updated_at = time;
  return out;
}

export async function insertRow(ctx: Ctx, table: string, input: any) {
  const row = withDefaults(table, input);
  if (!(await canInsert(ctx, table, row))) throw new HttpError(403, `new row violates row-level security policy for table "${table}"`, '42501');
  const cols = await ensureColumns(ctx.env, table, row);
  const keys = Object.keys(row);
  try {
    await ctx.env.DB.prepare(`INSERT INTO "${table}" (${keys.map(k => `"${k}"`).join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`)
      .bind(...keys.map(k => encode(cols.get(k), row[k]))).run();
  } catch (error: any) {
    throw sqlError(error);
  }
  const saved = await decodeRow(ctx.env, table, await ctx.env.DB.prepare(`SELECT * FROM "${table}" WHERE id = ?`).bind(row.id).first());
  await afterWrite(ctx, table, 'INSERT', saved, null);
  return saved;
}

export async function updateRow(ctx: Ctx, table: string, old: any, patchInput: any) {
  const patch = {...patchInput};
  delete patch.id;
  if (TABLES[table].updatedAt) patch.updated_at = now();
  if (!(await canUpdate(ctx, table, old, patch))) return null; // like RLS: rows you cannot change are skipped silently
  const cols = await ensureColumns(ctx.env, table, patch);
  const keys = Object.keys(patch);
  if (keys.length) {
    try {
      await ctx.env.DB.prepare(`UPDATE "${table}" SET ${keys.map(k => `"${k}" = ?`).join(', ')} WHERE id = ?`)
        .bind(...keys.map(k => encode(cols.get(k), patch[k])), old.id).run();
    } catch (error: any) {
      throw sqlError(error);
    }
  }
  const saved = await decodeRow(ctx.env, table, await ctx.env.DB.prepare(`SELECT * FROM "${table}" WHERE id = ?`).bind(old.id).first());
  await afterWrite(ctx, table, 'UPDATE', saved, old);
  return saved;
}

export async function getRow(ctx: Ctx, table: string, id: string) {
  return decodeRow(ctx.env, table, await ctx.env.DB.prepare(`SELECT * FROM "${table}" WHERE id = ?`).bind(id).first());
}

function sqlError(error: any) {
  const msg = String(error?.message || error);
  if (msg.includes('UNIQUE')) return new HttpError(409, 'duplicate key value violates unique constraint', '23505');
  if (msg.includes('FOREIGN KEY')) return new HttpError(409, 'insert or update violates foreign key constraint', '23503');
  if (msg.includes('NOT NULL')) return new HttpError(400, 'null value violates not-null constraint: ' + msg.split(':').pop()?.trim(), '23502');
  if (msg.includes('CHECK')) return new HttpError(400, 'new row violates check constraint', '23514');
  return new HttpError(500, msg);
}

// ---------- The query endpoint (what supabase.from(...) calls) ----------
export async function runQuery(ctx: Ctx, q: any) {
  const table = String(q.table || '');
  if (!TABLES[table]) throw new HttpError(404, `relation "public.${table}" does not exist`, '42P01');
  const cols = await columns(ctx.env, table);
  const sel = parseSelect(q.columns);
  const action = q.action || 'select';

  const finish = async (rows: any[] | null, count: number | null = null) => {
    if (rows && sel.embeds.length) await attachEmbeds(ctx, table, rows, sel);
    let data: any = rows ? rows.map(r => project(r, sel)) : null;
    if (q.head) data = null;
    if (q.single || q.maybeSingle) {
      const list = data || [];
      if (list.length > 1 || (q.single && list.length === 0))
        return {data: null, count, error: {message: 'JSON object requested, multiple (or no) rows returned', code: 'PGRST116', details: `The result contains ${list.length} rows`}};
      data = list[0] ?? null;
    }
    return {data, count, error: null};
  };

  // Rows matching the filters, before access rules.
  const candidates = async (withOrder: boolean) => {
    const params: any[] = [];
    const sql = `SELECT * FROM "${table}"${whereClause(q, cols, params)}${withOrder ? orderClause(q, cols) : ''}`;
    const res = await ctx.env.DB.prepare(sql).bind(...params).all<any>();
    const rows = [];
    for (const raw of res.results) rows.push(await decodeRow(ctx.env, table, raw));
    return rows;
  };

  if (action === 'select') {
    let rows = [];
    for (const r of await candidates(true)) if (await canSelect(ctx, table, r)) rows.push(r);
    const count = q.count ? rows.length : null;
    const from = Number.isInteger(q.rangeFrom) ? q.rangeFrom : 0;
    const to = Number.isInteger(q.rangeTo) ? q.rangeTo + 1 : Number.isInteger(q.limit) ? from + q.limit : undefined;
    rows = rows.slice(from, to);
    return finish(rows, count);
  }

  if (action === 'insert' || action === 'upsert') {
    const list = Array.isArray(q.values) ? q.values : [q.values];
    const conflict = String(q.onConflict || 'id').split(',').map(s => s.trim()).filter(Boolean);
    const saved = [];
    for (const input of list) {
      if (!input || typeof input !== 'object') throw new HttpError(400, 'Données invalides.');
      if (action === 'upsert' && conflict.every(c => input[c] !== undefined && input[c] !== null)) {
        for (const c of conflict) if (!IDENT.test(c) || !cols.has(c)) throw new HttpError(400, `column "${c}" does not exist`);
        const existing = await ctx.env.DB.prepare(`SELECT * FROM "${table}" WHERE ${conflict.map(c => `"${c}" = ?`).join(' AND ')}`)
          .bind(...conflict.map(c => encode(cols.get(c), input[c]))).first();
        if (existing) {
          const updated = await updateRow(ctx, table, await decodeRow(ctx.env, table, existing), input);
          if (!updated) throw new HttpError(403, `new row violates row-level security policy for table "${table}"`, '42501');
          saved.push(updated);
          continue;
        }
      }
      saved.push(await insertRow(ctx, table, input));
    }
    return finish(q.returning ? saved : null);
  }

  if (action === 'update') {
    if (!q.values || typeof q.values !== 'object') throw new HttpError(400, 'Données invalides.');
    const saved = [];
    for (const old of await candidates(false)) {
      if (!(await canSelect(ctx, table, old))) continue;
      const row = await updateRow(ctx, table, old, q.values);
      if (row) saved.push(row);
    }
    return finish(q.returning ? saved : null);
  }

  if (action === 'delete') {
    const removed = [];
    for (const old of await candidates(false)) {
      if (!(await canSelect(ctx, table, old)) || !(await canDelete(ctx, table, old))) continue;
      await ctx.env.DB.prepare(`DELETE FROM "${table}" WHERE id = ?`).bind(old.id).run();
      await afterWrite(ctx, table, 'DELETE', null, old);
      removed.push(old);
    }
    return finish(q.returning ? removed : null);
  }

  throw new HttpError(400, `Action inconnue : ${action}`);
}

// ---------- Live updates: changes the caller is allowed to see ----------
export async function changesSince(ctx: Ctx, after: number) {
  const last: any = await ctx.env.DB.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM _changes').first();
  if (!(after >= 0)) return {last: last.id, changes: []};
  const res = await ctx.env.DB.prepare('SELECT * FROM _changes WHERE id > ? ORDER BY id LIMIT 200').bind(after).all<any>();
  const changes = [];
  for (const c of res.results) {
    const newRow = c.new_row ? JSON.parse(c.new_row) : null;
    const oldRow = c.old_row ? JSON.parse(c.old_row) : null;
    const probe = newRow || oldRow;
    if (!probe || !(await canSelect(ctx, c.tbl, probe))) continue;
    changes.push({id: c.id, table: c.tbl, eventType: c.event, new: newRow || {}, old: oldRow || {}, commit_timestamp: c.created_at});
  }
  const cursor = res.results.length ? res.results[res.results.length - 1].id : Math.max(after, 0);
  // keep the log small
  if (cursor > 5000 && cursor % 50 === 0) await ctx.env.DB.prepare('DELETE FROM _changes WHERE id < ?').bind(cursor - 5000).run();
  return {last: cursor, changes};
}
