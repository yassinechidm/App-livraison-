/** Session and user shapes returned by the Cloudflare test backend (same fields the app used from supabase-js). */
export interface User {
  id: string;
  aud: string;
  role?: string;
  email?: string;
  phone?: string;
  user_metadata: Record<string, any>;
  app_metadata: Record<string, any>;
  created_at: string;
  updated_at?: string;
}

export interface Session {
  access_token: string;
  refresh_token: string;
  token_type: string;
  expires_in: number;
  expires_at?: number;
  user: User;
}
