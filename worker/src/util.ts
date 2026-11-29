// Small shared helpers for the Quickly test Worker.

export class HttpError extends Error {
  status: number;
  code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const now = () => new Date().toISOString();
export const uuid = () => crypto.randomUUID();

export const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Upsert',
  'Access-Control-Max-Age': '86400',
};

export function json(value: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...CORS_HEADERS, ...headers},
  });
}

export async function readJson(request: Request): Promise<any> {
  const text = await request.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, 'Données JSON invalides.');
  }
}

/** Same intent as the app's SQL clean_text(): trim, drop control characters and angle brackets, cap the length. */
export function cleanText(value: unknown, max: number): string | null {
  if (value === null || value === undefined) return null;
  const clean = String(value).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F<>]/g, '').trim();
  return clean.slice(0, max);
}

export const ACTIVE_STATUSES = ['PENDING', 'CONFIRMED', 'PREPARING', 'READY'];
export const ORDER_STATUSES = [...ACTIVE_STATUSES, 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED'];
