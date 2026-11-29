// Test copy (essai Cloudflare): Supabase is replaced by the Cloudflare Worker in worker/.
// The export keeps its name so the services that import `supabase` work unchanged.
import { createClient } from './cloudflareClient';

export const supabase: any = createClient();
