-- Quickly — test database for Cloudflare D1 (SQLite), replacing Supabase/PostgreSQL.
-- Same tables and columns as the app's Supabase schema (supabase/migrations, branch new-A1).
-- Booleans are stored as 0/1 and JSON as text; the Worker converts them back for the app.

-- ---------- Accounts (replaces Supabase Auth) ----------
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE,
  phone TEXT UNIQUE,
  password_hash TEXT,
  password_salt TEXT,
  user_metadata TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS refresh_tokens (
  token TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS otp_challenges (
  target TEXT PRIMARY KEY,           -- phone or email
  code TEXT NOT NULL,
  metadata TEXT NOT NULL DEFAULT '{}',
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL
);

-- ---------- App tables (same as Supabase public schema) ----------
CREATE TABLE IF NOT EXISTS profiles (
  id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  email TEXT,
  full_name TEXT,
  phone TEXT,
  city TEXT,
  role TEXT NOT NULL DEFAULT 'client',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS couriers (
  id TEXT PRIMARY KEY,
  user_id TEXT UNIQUE REFERENCES profiles(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  phone TEXT NOT NULL,
  vehicle TEXT NOT NULL DEFAULT '🛵 Scooter Yamaha',
  license_plate TEXT,
  bio TEXT,
  profile_photo_url TEXT,
  is_available INTEGER NOT NULL DEFAULT 1,
  active_orders_count INTEGER NOT NULL DEFAULT 0,
  rating REAL NOT NULL DEFAULT 5.0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS categories (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  image_url TEXT,
  emoji TEXT DEFAULT '📦',
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS products (
  id TEXT PRIMARY KEY,
  category_id TEXT REFERENCES categories(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  description TEXT,
  price REAL NOT NULL CHECK (price >= 0),
  image_url TEXT,
  stock INTEGER NOT NULL DEFAULT 100 CHECK (stock >= 0),
  is_available INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS restaurants (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  cuisine_type TEXT NOT NULL,
  logo_url TEXT,
  cover_image TEXT,
  rating_percent INTEGER DEFAULT 95,
  rating_count TEXT DEFAULT '100+',
  delivery_time TEXT DEFAULT '20-35 min',
  delivery_fee REAL NOT NULL DEFAULT 15.00,
  free_delivery_threshold REAL DEFAULT 100.00,
  promo_badge TEXT,
  opening_hours TEXT DEFAULT '11:30 - 02:00',
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS restaurant_menu_items (
  id TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  category TEXT NOT NULL DEFAULT 'Top des ventes',
  name TEXT NOT NULL,
  description TEXT,
  price REAL NOT NULL CHECK (price >= 0),
  image_url TEXT,
  is_popular INTEGER NOT NULL DEFAULT 1,
  order_count_badge TEXT,
  is_available INTEGER NOT NULL DEFAULT 1,
  customization_groups TEXT DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS addresses (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  label TEXT NOT NULL DEFAULT 'Maison',
  address TEXT,
  street TEXT,
  city TEXT NOT NULL DEFAULT 'Oujda',
  latitude REAL,
  longitude REAL,
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS promo_codes (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  discount_type TEXT NOT NULL DEFAULT 'PERCENT',
  discount_value REAL NOT NULL DEFAULT 0,
  min_order_amount REAL NOT NULL DEFAULT 0,
  description TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  usage_count INTEGER NOT NULL DEFAULT 0,
  max_uses INTEGER,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  order_number TEXT NOT NULL UNIQUE,
  user_id TEXT REFERENCES profiles(id) ON DELETE CASCADE,
  address_id TEXT REFERENCES addresses(id) ON DELETE SET NULL,
  delivery_address_text TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING',
  subtotal REAL NOT NULL CHECK (subtotal >= 0),
  delivery_fee REAL NOT NULL DEFAULT 15.00,
  discount_amount REAL NOT NULL DEFAULT 0,
  total REAL NOT NULL CHECK (total >= 0),
  payment_method TEXT NOT NULL DEFAULT 'CASH',
  payment_status TEXT DEFAULT 'PENDING',
  promo_code TEXT,
  delivery_mode TEXT NOT NULL DEFAULT 'DELIVERY',
  notes TEXT,
  prescription_storage_path TEXT,
  courier_id TEXT REFERENCES couriers(id) ON DELETE SET NULL,
  driver_name TEXT,
  driver_phone TEXT,
  customer_name TEXT,
  customer_phone TEXT,
  customer_email TEXT,
  delivery_lat REAL DEFAULT 34.6867,
  delivery_lng REAL DEFAULT -1.9114,
  courier_lat REAL,
  courier_lng REAL,
  restaurant_lat REAL,
  restaurant_lng REAL,
  rating INTEGER,
  review_text TEXT,
  courier_rating INTEGER,
  courier_review_text TEXT,
  courier_tags TEXT,
  estimated_delivery_minutes INTEGER DEFAULT 25,
  is_package_delivery INTEGER NOT NULL DEFAULT 0,
  package_details TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS order_items (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  item_type TEXT NOT NULL DEFAULT 'product',
  product_id TEXT,
  menu_item_id TEXT,
  raw_item_id TEXT,
  product_name TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price REAL NOT NULL CHECK (unit_price >= 0),
  total_price REAL NOT NULL CHECK (total_price >= 0),
  selected_customizations TEXT,
  selected_customizations_text TEXT,
  special_instructions TEXT
);

CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'SYSTEM_ALERT',
  order_id TEXT,
  order_number TEXT,
  data TEXT NOT NULL DEFAULT '{}',
  is_read INTEGER NOT NULL DEFAULT 0,
  read_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS user_push_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expo_push_token TEXT NOT NULL,
  platform TEXT,
  device_name TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (user_id, expo_push_token)
);

-- ---------- Live updates (replaces Supabase Realtime): every write is logged, the app polls ----------
CREATE TABLE IF NOT EXISTS _changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tbl TEXT NOT NULL,
  event TEXT NOT NULL,              -- INSERT | UPDATE | DELETE
  new_row TEXT,
  old_row TEXT,
  created_at TEXT NOT NULL
);

-- Columns the Worker added on the fly because the app wrote a field the schema did not have.
CREATE TABLE IF NOT EXISTS _extra_columns (
  tbl TEXT NOT NULL,
  col TEXT NOT NULL,
  kind TEXT NOT NULL,               -- text | number | bool | json
  PRIMARY KEY (tbl, col)
);

CREATE INDEX IF NOT EXISTS idx_orders_user_id ON orders(user_id);
CREATE INDEX IF NOT EXISTS idx_orders_courier_id ON orders(courier_id);
CREATE INDEX IF NOT EXISTS idx_orders_created_at ON orders(created_at);
CREATE INDEX IF NOT EXISTS idx_order_items_order_id ON order_items(order_id);
CREATE INDEX IF NOT EXISTS idx_menu_items_restaurant_id ON restaurant_menu_items(restaurant_id);
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_addresses_user_id ON addresses(user_id);
