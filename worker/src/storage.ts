// File storage on Cloudflare R2, replacing the Supabase Storage bucket "prescriptions".
// Same rules as the storage policies: users upload only into their own folder (<user id>/...),
// and a file can be read by its owner, an admin, or the courier assigned to the order that uses it.
import {signToken, verifyToken} from './auth';
import {Ctx, isDelivery} from './db';
import {HttpError, json} from './util';

const BUCKETS = ['prescriptions'];
const ALLOWED_EXT = ['jpg', 'jpeg', 'png', 'webp', 'pdf'];
const MAX_BYTES = 10 * 1024 * 1024;

function checkPath(bucket: string, path: string) {
  if (!BUCKETS.includes(bucket)) throw new HttpError(404, 'Bucket not found');
  if (!path || path.includes('..') || path.startsWith('/') || !/^[\w\-./]+$/.test(path)) throw new HttpError(400, 'Chemin de fichier invalide.');
  return `${bucket}/${path}`;
}

async function canRead(ctx: Ctx, path: string) {
  if (ctx.role === 'admin') return true;
  if (ctx.uid && path.split('/')[0] === ctx.uid) return true;
  if (isDelivery(ctx) && ctx.courierId) {
    const order = await ctx.env.DB.prepare('SELECT 1 FROM orders WHERE prescription_storage_path = ? AND courier_id = ?').bind(path, ctx.courierId).first();
    return !!order;
  }
  return false;
}

const canWrite = (ctx: Ctx, path: string) => ctx.role === 'admin' || (!!ctx.uid && path.split('/')[0] === ctx.uid);

export async function handleStorage(ctx: Ctx, request: Request, action: string, url: URL) {
  const env = ctx.env;
  // Online without R2 turned on yet: everything else works, files are refused with a clear message.
  if (!env.FILES) throw new HttpError(503, "L'envoi d'ordonnances n'est pas encore activé sur ce serveur d'essai.");
  if (action === 'upload' && request.method === 'POST') {
    const bucket = url.searchParams.get('bucket') || '';
    const path = url.searchParams.get('path') || '';
    const key = checkPath(bucket, path);
    if (!canWrite(ctx, path)) throw new HttpError(403, 'new row violates row-level security policy', '42501');
    if (ctx.role !== 'admin' && !ALLOWED_EXT.includes((path.split('.').pop() || '').toLowerCase())) throw new HttpError(400, 'Type de fichier non autorisé.');
    const bytes = await request.arrayBuffer();
    if (bytes.byteLength > MAX_BYTES) throw new HttpError(413, 'Fichier trop volumineux (10 Mo maximum).');
    if (url.searchParams.get('upsert') !== 'true' && (await env.FILES.head(key))) throw new HttpError(409, 'The resource already exists', 'Duplicate');
    await env.FILES.put(key, bytes, {httpMetadata: {contentType: request.headers.get('Content-Type') || 'application/octet-stream'}});
    return json({path, id: key, fullPath: key});
  }
  if (action === 'sign' && request.method === 'POST') {
    const body: any = await request.json();
    const key = checkPath(body.bucket, body.path);
    if (!(await canRead(ctx, body.path))) throw new HttpError(400, 'Object not found');
    if (!(await env.FILES.head(key))) throw new HttpError(400, 'Object not found');
    const expiresIn = Math.min(Math.max(Number(body.expiresIn) || 3600, 60), 7 * 24 * 3600);
    const token = await signToken(env, {file: key, exp: Math.floor(Date.now() / 1000) + expiresIn});
    return json({signedUrl: `${url.origin}/storage/object?token=${encodeURIComponent(token)}`});
  }
  if (action === 'object' && request.method === 'GET') {
    const payload = await verifyToken(env, url.searchParams.get('token') || '');
    if (!payload?.file) throw new HttpError(403, 'Lien expiré ou invalide.');
    const object = await env.FILES.get(payload.file);
    if (!object) throw new HttpError(404, 'Object not found');
    return new Response(object.body, {headers: {'Content-Type': object.httpMetadata?.contentType || 'application/octet-stream', 'Cache-Control': 'private, max-age=300'}});
  }
  if (action === 'remove' && request.method === 'POST') {
    const body: any = await request.json();
    const removed = [];
    for (const path of Array.isArray(body.paths) ? body.paths : []) {
      const key = checkPath(body.bucket, path);
      if (!canWrite(ctx, path)) continue;
      await env.FILES.delete(key);
      removed.push({name: path});
    }
    return json(removed);
  }
  throw new HttpError(404, 'Action de stockage inconnue.');
}
