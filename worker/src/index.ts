// Quickly — test backend on Cloudflare Workers (replaces Supabase for the test copy of the app).
//
//   POST /auth/<action>           accounts and sessions (auth.ts)
//   POST /functions/whatsapp-otp  WhatsApp code sign-in, test mode (auth.ts)
//   POST /rest                    table queries from supabase.from(...) (db.ts)
//   POST /rpc/<name>              database functions from supabase.rpc(...) (rpc.ts)
//   GET  /changes?after=<id>      live updates, polled by the app (db.ts)
//   /storage/<action>             prescription files on R2 (storage.ts)
import {Env, handleAuth, handleWhatsAppOtp, userFromRequest} from './auth';
import {changesSince, makeCtx, runQuery} from './db';
import {callRpc} from './rpc';
import {handleStorage} from './storage';
import {CORS_HEADERS, HttpError, json, readJson} from './util';

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === 'OPTIONS') return new Response(null, {status: 204, headers: CORS_HEADERS});
    const url = new URL(request.url);
    const [, section = '', action = ''] = url.pathname.split('/');
    try {
      if (!env.JWT_SECRET || env.JWT_SECRET.length < 32) throw new HttpError(500, 'JWT_SECRET manquant : voir ESSAI-CLOUDFLARE.md.');

      if (section === '') return json({ok: true, service: 'quickly-essai-cloudflare'});

      if (section === 'auth') {
        const body = request.method === 'GET' ? {} : await readJson(request);
        return json(await handleAuth(env, request, action, body));
      }

      if (section === 'functions' && action === 'whatsapp-otp') return json(await handleWhatsAppOtp(env, await readJson(request)));

      const ctx = await makeCtx(env, await userFromRequest(env, request));

      if (section === 'rest' && request.method === 'POST') return json(await runQuery(ctx, await readJson(request)));

      if (section === 'rpc' && request.method === 'POST') {
        try {
          return json({data: await callRpc(ctx, action, await readJson(request)), error: null});
        } catch (error: any) {
          if (error instanceof HttpError) return json({data: null, error: {message: error.message, code: error.code || String(error.status)}}, error.status);
          throw error;
        }
      }

      if (section === 'changes') return json(await changesSince(ctx, Number(url.searchParams.get('after') ?? -1)));

      if (section === 'storage') return await handleStorage(ctx, request, action, url);

      throw new HttpError(404, 'Route inconnue.');
    } catch (error: any) {
      const status = error instanceof HttpError ? error.status : 500;
      if (status === 500) console.error(error?.stack || error);
      const message = status === 500 && !(error instanceof HttpError) ? 'Erreur serveur.' : error.message;
      // Same error shape as Supabase, so the app's error handling keeps working.
      return json({data: null, error: {message, code: error.code || String(status)}, error_description: message, msg: message}, status);
    }
  },
};
