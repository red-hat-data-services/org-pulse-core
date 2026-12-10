const { test, expect } = require('@playwright/test');

// The integration environment runs with DEMO_MODE=true, with no live LDAP.
// Exercise the deployed HTTP route rather than a simulated handler.
test('LDAP reporting tree fails closed in demo mode @people-teams', async ({ request }) => {
  const response = await request.get('/api/modules/team-tracker/ldap/reporting-tree?rootUid=leader');
  expect(response.status()).toBe(503);
  const body = await response.json();
  expect(body.error).toBeTruthy();
});
