// Test helper: the test courier accepts an order by its number (to watch the client screen update live).
// Usage: node scripts/courier-claim.mjs QK-xxxxxx-xxxx [DELIVERED]   (the second argument sets a status instead of accepting)
import {TEST_ACCOUNTS} from './test-accounts.mjs';

const [number, newStatus] = process.argv.slice(2);
const api = process.env.API_URL || 'http://127.0.0.1:8787';
const courier = TEST_ACCOUNTS[1];
const post = async (path, body, token) => (await fetch(api + path, {method: 'POST', headers: {'Content-Type': 'application/json', ...(token ? {Authorization: `Bearer ${token}`} : {})}, body: JSON.stringify(body)})).json();
const {session} = await post('/auth/token', {grant_type: 'password', email: courier.email, password: courier.password});
const found = await post('/rest', {table: 'orders', columns: 'id, status', filters: [{col: 'order_number', op: 'eq', val: number}], or: [], order: [], single: true}, session.access_token);
if (!found.data) { console.error('Commande introuvable :', found.error?.message); process.exit(1); }
const claimed = newStatus
  ? await post('/rpc/rpc_update_order_status', {p_order_id: found.data.id, p_new_status: newStatus}, session.access_token)
  : await post('/rpc/rpc_claim_order', {p_order_id: found.data.id}, session.access_token);
console.log(claimed.error ? `Erreur : ${claimed.error.message}` : `${number} : ${claimed.data.status} (livreur ${claimed.data.driver_name})`);
