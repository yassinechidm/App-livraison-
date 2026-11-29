// End-to-end check of the test backend, playing client, courier and admin like the app does.
// Run while `npm run dev` is running:  node scripts/smoke-test.mjs [http://127.0.0.1:8787]
import assert from 'node:assert/strict';
import {TEST_ACCOUNTS} from './test-accounts.mjs';

const API = (process.argv[2] || 'http://127.0.0.1:8787').replace(/\/+$/, '');
const [ADMIN, COURIER, CLIENT] = TEST_ACCOUNTS;
let passed = 0;
const step = (label) => { passed++; console.log(`  ok ${passed} - ${label}`); };

async function call(path, {token, body, method, raw, contentType} = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (raw) headers['Content-Type'] = contentType || 'application/octet-stream';
  else if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(API + path, {method: method || (body !== undefined || raw ? 'POST' : 'GET'), headers, body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined)});
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = text; }
  return {status: res.status, body: json};
}
const login = async (a) => {
  const r = await call('/auth/token', {body: {grant_type: 'password', email: a.email, password: a.password}});
  assert.equal(r.status, 200, `login ${a.email}: ${JSON.stringify(r.body)}`);
  return r.body.session;
};
const rest = (token, q) => call('/rest', {token, body: {filters: [], or: [], order: [], ...q}});
const rpc = (token, name, params) => call(`/rpc/${name}`, {token, body: params});

console.log(`Smoke test against ${API}`);

// --- Accounts ---
assert.equal((await call('/auth/token', {body: {grant_type: 'password', email: CLIENT.email, password: 'wrong-password'}})).status, 400);
step('wrong password is refused');
const client = await login(CLIENT), courier = await login(COURIER), admin = await login(ADMIN);
step('the three test accounts can sign in');
const refreshed = await call('/auth/token', {body: {grant_type: 'refresh_token', refresh_token: client.refresh_token}});
assert.equal(refreshed.status, 200);
client.access_token = refreshed.body.session.access_token;
step('a session can be refreshed');

// --- WhatsApp code sign-in (test mode) ---
const phone = '+2126' + String(Date.now()).slice(-8);
assert.equal((await call('/functions/whatsapp-otp', {body: {action: 'request-otp', phone, full_name: 'Nouveau Client'}})).body.success, true);
assert.equal((await call('/functions/whatsapp-otp', {body: {action: 'verify-otp', phone, otp: '000000'}})).body.success, false);
const otp = await call('/functions/whatsapp-otp', {body: {action: 'verify-otp', phone, otp: '123456'}});
assert.equal(otp.body.success, true);
assert.ok(otp.body.session.access_token);
const ensured = await rpc(otp.body.session.access_token, 'rpc_ensure_user_profile', {});
assert.equal(ensured.body.data.role, 'client');
step('WhatsApp code sign-in creates a client account (wrong code refused)');

// --- Catalogue ---
const restos = await rest(client.access_token, {table: 'restaurants', columns: '*, restaurant_menu_items(*)', filters: [{col: 'is_active', op: 'eq', val: true}], order: [{col: 'created_at', asc: false}]});
assert.equal(restos.status, 200);
assert.equal(restos.body.data.length, 50);
assert.ok(restos.body.data[0].restaurant_menu_items.length > 0);
assert.equal(typeof restos.body.data[0].is_active, 'boolean');
step('client sees the 50 restaurants with their dishes');
const blocked = await rest(client.access_token, {table: 'restaurants', action: 'insert', values: {name: 'Pirate', cuisine_type: 'x'}});
assert.equal(blocked.status, 403);
step('client cannot add a restaurant');
const head = await rest(admin.access_token, {table: 'products', columns: 'id', count: 'exact', head: true});
assert.equal(head.body.count, 8);
step('count / head queries work');

// --- Profile role protection ---
const escalate = await rest(client.access_token, {table: 'profiles', action: 'update', values: {role: 'admin'}, filters: [{col: 'id', op: 'eq', val: CLIENT.id}]});
assert.equal(escalate.status, 403);
step('client cannot make themself admin');

// --- Order: client creates it, prices come from the server ---
const dish = restos.body.data[0].restaurant_menu_items[0];
const created = await rpc(client.access_token, 'rpc_create_order', {
  p_items: [{item_type: 'restaurant_menu_item', menu_item_id: dish.id, quantity: 2, unit_price: 0.01, product_name: 'tampered'}],
  p_delivery_address_text: 'Boulevard Mohammed V, Oujda', p_payment_method: 'CASH', p_promo_code: 'bienvenue10',
});
assert.equal(created.status, 200, JSON.stringify(created.body));
const order = created.body.data;
assert.equal(order.subtotal, Math.round(dish.price * 2 * 100) / 100);
assert.equal(order.discount_amount, Math.round(order.subtotal * 10) / 100);
step(`order ${order.order_number} created with server prices and the promo code`);
const mine = await rest(client.access_token, {table: 'orders', columns: '*, order_items(*)', or: [`id.eq.${order.id},order_number.eq.${order.id}`], single: true});
assert.equal(mine.body.data.order_items.length, 1);
assert.equal(mine.body.data.order_items[0].product_name, dish.name);
step('client reads the order with its items (or + single)');
const tamper = await rest(client.access_token, {table: 'orders', action: 'update', values: {total: 1}, filters: [{col: 'id', op: 'eq', val: order.id}], returning: true});
assert.equal(tamper.body.data.length, 0);
step('client cannot change the order total');

// --- Live updates cursor ---
const cursor = (await call('/changes?after=-1', {token: client.access_token})).body.last;

// --- Courier flow ---
const visible = await rest(courier.access_token, {table: 'orders', columns: '*'});
assert.ok(visible.body.data.some(o => o.id === order.id));
step('courier sees the new unassigned order');
const claimed = await rpc(courier.access_token, 'rpc_claim_order', {p_order_id: order.id});
assert.equal(claimed.body.data.status, 'OUT_FOR_DELIVERY');
step('courier accepts the delivery');
const gps = await rpc(courier.access_token, 'rpc_update_courier_location', {p_order_id: order.id, p_courier_lat: 34.68, p_courier_lng: -1.91});
assert.equal(gps.body.data.courier_lat, 34.68);
assert.equal((await rpc(courier.access_token, 'rpc_update_courier_location', {p_order_id: order.id, p_courier_lat: 48.85, p_courier_lng: 2.35})).status, 400);
step('GPS position is saved (out-of-Morocco position refused)');
const delivered = await rpc(courier.access_token, 'rpc_update_order_status', {p_order_id: order.id, p_new_status: 'DELIVERED'});
assert.equal(delivered.body.data.status, 'DELIVERED');
step('courier marks the order delivered');

// --- What the client receives ---
const changes = (await call(`/changes?after=${cursor}`, {token: client.access_token})).body.changes;
assert.ok(changes.some(c => c.table === 'orders' && c.new.courier_lat === 34.68));
assert.ok(changes.some(c => c.table === 'notifications' && c.new.user_id === CLIENT.id));
assert.ok(!changes.some(c => c.table === 'notifications' && c.new.user_id !== CLIENT.id));
step('client gets live order updates and only their own notifications');
const notes = await rest(client.access_token, {table: 'notifications', columns: '*', filters: [{col: 'user_id', op: 'eq', val: CLIENT.id}], order: [{col: 'created_at', asc: false}], limit: 5});
assert.ok(notes.body.data.some(n => n.body.includes('livrée')));
const adminNotes = await rest(admin.access_token, {table: 'notifications', columns: '*', filters: [{col: 'order_id', op: 'eq', val: order.id}, {col: 'user_id', op: 'eq', val: ADMIN.id}]});
assert.ok(adminNotes.body.data.some(n => n.type === 'NEW_ORDER'));
step('notifications created for the client and the admin');

// --- Admin ---
const renamed = await rpc(admin.access_token, 'rpc_update_restaurant', {p_id: restos.body.data[0].id, p_promo_badge: 'Testé sur Cloudflare'});
assert.equal(renamed.body.data.promo_badge, 'Testé sur Cloudflare');
assert.equal((await rpc(client.access_token, 'rpc_update_restaurant', {p_id: restos.body.data[0].id, p_promo_badge: 'x'})).status, 403);
step('admin can edit a restaurant, client cannot');

// --- Prescription files on R2 ---
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jZf8AAAAASUVORK5CYII=', 'base64');
const filePath = `${CLIENT.id}/smoke-${Date.now()}.png`;
assert.equal((await call(`/storage/upload?bucket=prescriptions&path=${encodeURIComponent(filePath)}`, {token: client.access_token, raw: png, contentType: 'image/png'})).status, 200);
assert.equal((await call(`/storage/upload?bucket=prescriptions&path=${encodeURIComponent(ADMIN.id + '/x.png')}`, {token: client.access_token, raw: png, contentType: 'image/png'})).status, 403);
const signed = await call('/storage/sign', {token: client.access_token, body: {bucket: 'prescriptions', path: filePath, expiresIn: 600}});
const file = await fetch(signed.body.signedUrl);
assert.equal(file.status, 200);
assert.equal(Buffer.from(await file.arrayBuffer()).length, png.length);
assert.equal((await call('/storage/sign', {token: courier.access_token, body: {bucket: 'prescriptions', path: filePath}})).status, 400);
step('prescription upload, signed link and access rules work');

console.log(`\nPASS: ${passed} checks.`);
