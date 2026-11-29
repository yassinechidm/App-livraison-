// TEST accounts for the Cloudflare test copy only (used by make-seed.mjs, smoke-test.mjs and courier-claim.mjs).
// Copy this file to test-accounts.mjs (not committed) and choose your own passwords, then run `npm run seed:build`.
export const TEST_ACCOUNTS = [
  {id: '70000000-0000-0000-0000-000000000001', email: 'admin@quickly.test', password: 'change-me-admin', name: 'Admin Test', role: 'admin', phone: '+212600000001'},
  {id: '70000000-0000-0000-0000-000000000002', email: 'livreur@quickly.test', password: 'change-me-livreur', name: 'Livreur Test', role: 'delivery', phone: '+212600000002'},
  {id: '70000000-0000-0000-0000-000000000003', email: 'client@quickly.test', password: 'change-me-client', name: 'Client Test', role: 'client', phone: '+212600000003'},
];
