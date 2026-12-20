import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

test('local API enforces roles and serializes competing allocations', { timeout: 20000 }, async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'blanket-run-test-'));
  const serverPath = fileURLToPath(new URL('../local/server.mjs', import.meta.url));
  const child = spawn(process.execPath, [serverPath], { env: { ...process.env, API_PORT: '0', API_DATA_DIR: dir }, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    const base = await new Promise((resolve, reject) => {
      let output = '';
      child.stdout.on('data', (chunk) => { output += chunk; const match = output.match(/listening at (http:\/\/[^\s]+)/); if (match) resolve(match[1]); });
      child.once('error', reject);
      child.once('exit', (code) => reject(new Error(`API exited before startup: ${code}`)));
    });
    const identities = {
      NGO: 'ngo@jaisrelief.org', DISTRIBUTOR: 'hub@rgipt-supplies.org',
      VOLUNTEER: 'navneet@blanketrun.org', COORDINATOR: 'coordinator@blanketrun.org',
    };
    const call = async (route, role, method = 'GET', body) => {
      const headers = role ? { 'x-demo-role': role, 'x-demo-email': identities[role], 'content-type': 'application/json' } : {};
      const response = await fetch(`${base}/api${route}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }).catch((error) => { throw error.cause ?? error; });
      return { status: response.status, data: await response.json() };
    };
    assert.equal((await call('/dashboard')).status, 401);
    assert.equal((await call('/audit-logs', 'COORDINATOR', 'DELETE')).status, 403);
    assert.equal((await call('/inventory/adjustments', 'COORDINATOR', 'POST', { point_id: 'CP_01', item: 'blankets', delta: -1 })).status, 400);
    assert.equal((await call('/deliveries/claim', 'VOLUNTEER', 'POST', {})).status, 410);
    const ngoView = await call('/dashboard', 'NGO');
    assert.equal(ngoView.data.collection_points.length, 0);
    assert.equal(ngoView.data.shelters.length, 1);
    assert.equal((await call('/inventory/adjustments', 'VOLUNTEER', 'POST', { point_id: 'CP_01', item: 'blankets', delta: 1, reason: 'test' })).status, 403);
    const submitted = await call('/requests', 'NGO', 'POST', { shelter_id: 'SH_01', affected_people: 60, severity: 'CRITICAL', reason: 'Cold exposure at shelter', needs: { blankets: 10 } });
    assert.equal(submitted.status, 201);
    const id = submitted.data.request.request_id;
    assert.equal((await call(`/requests/${id}/review`, 'NGO', 'POST', { decision: 'APPROVED' })).status, 403);
    assert.equal((await call(`/requests/${id}/review`, 'COORDINATOR', 'POST', { decision: 'APPROVED' })).status, 200);
    const allocations = await Promise.all([1, 2].map(() => call(`/requests/${id}/allocate`, 'COORDINATOR', 'POST', { point_id: 'CP_01', items: { blankets: 10 } })));
    assert.deepEqual(allocations.map((r) => r.status).sort(), [201, 409]);
    const delivery = allocations.find((r) => r.status === 201).data.delivery.delivery_id;
    assert.equal((await call(`/deliveries/${delivery}/assign`, 'NGO', 'POST', { volunteer_id: 'VOL_01' })).status, 403);
    assert.equal((await call(`/deliveries/${delivery}/assign`, 'COORDINATOR', 'POST', { volunteer_id: 'VOL_01' })).status, 200);
    assert.equal((await call(`/deliveries/${delivery}/accept`, 'VOLUNTEER', 'POST', {})).status, 200);
    assert.equal((await call(`/deliveries/${delivery}/pickup`, 'DISTRIBUTOR', 'POST', {})).status, 200);
    assert.equal((await call(`/deliveries/${delivery}/cancel`, 'COORDINATOR', 'POST', { reason: 'Already dispatched' })).status, 409);
    assert.equal((await call(`/deliveries/${delivery}/status`, 'VOLUNTEER', 'PATCH', { status: 'IN_TRANSIT' })).status, 200);
    assert.equal((await call(`/deliveries/${delivery}/delivered`, 'VOLUNTEER', 'POST', { evidence_ref: 'handover-photo-001' })).status, 200);
    const notifications = await call('/notifications', 'NGO');
    const otp = notifications.data.notifications.find((n) => n.event_type === 'RECEIPT_CONFIRMATION').message.match(/OTP (\d{6})/)[1];
    assert.equal((await call(`/deliveries/${delivery}/receipt`, 'NGO', 'POST', { otp })).status, 200);
    assert.equal((await call(`/deliveries/${delivery}/verify`, 'COORDINATOR', 'POST', {})).status, 200);
  } catch (error) {
    if (error.code === 'EACCES' || error.code === 'EPERM') t.skip('Loopback connections are denied by this environment.');
    else throw error;
  } finally {
    child.kill();
    if (child.exitCode === null) await once(child, 'exit').catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
});
