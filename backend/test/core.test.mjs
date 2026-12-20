import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  ApiError,
  adjustInventory,
  assignDelivery,
  addInventory,
  cancelDelivery,
  claimDelivery,
  createSeedState,
  overrideShelterNeeds,
  reportDeliveryException,
  resolveIssue,
  rerouteDelivery,
  updateDeliveryStatus,
  updateShelterNeeds,
  setShelterPriority,
  setVolunteerSuspension,
  transferInventory,
} from '../core.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const seed = JSON.parse(await readFile(path.join(here, '../local/data/seed.json'), 'utf8'));
const fresh = () => createSeedState(seed);
const deterministic = { now: () => new Date('2026-12-20T12:00:00.000Z'), idGenerator: () => 'DLV_TEST_1' };
const claim = (overrides = {}) => ({
  point_id: 'CP_01',
  shelter_id: 'SH_01',
  volunteer_name: 'Test Volunteer',
  blankets: 5,
  jackets: 2,
  request_id: 'REQ_TEST_1',
  ...overrides,
});

test('claim deducts inventory and shelter demand exactly once', () => {
  const state = fresh();
  const result = claimDelivery(state, claim(), deterministic);
  assert.equal(result.delivery.status, 'CLAIMED');
  assert.equal(state.collection_points[0].inventory.blankets, 115);
  assert.equal(state.shelters[0].needs.blankets, 75);
});

test('same request_id is idempotent and does not deduct stock twice', () => {
  const state = fresh();
  const first = claimDelivery(state, claim(), deterministic);
  const second = claimDelivery(state, claim(), deterministic);
  assert.equal(first.delivery_id, second.delivery_id);
  assert.equal(second.duplicate, true);
  assert.equal(state.deliveries.length, 1);
  assert.equal(state.collection_points[0].inventory.blankets, 115);
});

test('claim rejects stock shortage without partial mutation', () => {
  const state = fresh();
  assert.throws(() => claimDelivery(state, claim({ blankets: 999 }), deterministic), (error) => error instanceof ApiError && error.statusCode === 409);
  assert.equal(state.collection_points[0].inventory.blankets, 120);
  assert.equal(state.shelters[0].needs.blankets, 80);
});

test('claim rejects quantities above shelter demand', () => {
  const state = fresh();
  assert.throws(() => claimDelivery(state, claim({ blankets: 81, jackets: 0 }), deterministic), (error) => error.code === 'NEEDS_CHANGED');
});

test('claim rejects negative and zero quantities', () => {
  const state = fresh();
  assert.throws(() => claimDelivery(state, claim({ blankets: -1, jackets: 0 }), deterministic), (error) => error.code === 'INVALID_QUANTITY');
  assert.throws(() => claimDelivery(state, claim({ blankets: 0, jackets: 0 }), deterministic), (error) => error.code === 'EMPTY_DELIVERY');
});

test('delivery status follows the allowed state machine', () => {
  const state = fresh();
  claimDelivery(state, claim(), deterministic);
  updateDeliveryStatus(state, 'DLV_TEST_1', 'IN_TRANSIT', deterministic);
  updateDeliveryStatus(state, 'DLV_TEST_1', 'DELIVERED', { ...deterministic, receiver_name: 'Shelter manager' });
  assert.equal(state.deliveries[0].status, 'DELIVERED');
  assert.deepEqual(state.shelters[0].delivered_quantity, { blankets: 5, jackets: 2 });
  assert.throws(() => updateDeliveryStatus(state, 'DLV_TEST_1', 'IN_TRANSIT', deterministic), (error) => error.code === 'INVALID_STATUS_TRANSITION');
});

test('fulfilling a shelter flags active deliveries for rerouting', () => {
  const state = fresh();
  claimDelivery(state, claim(), deterministic);
  const result = updateShelterNeeds(state, 'SH_01', { blankets: 0, jackets: 0 }, deterministic);
  assert.equal(result.rerouted.length, 1);
  assert.equal(state.deliveries[0].status, 'NEEDS_REROUTE');
});

test('reroute moves a held bundle to another shelter with sufficient need', () => {
  const state = fresh();
  claimDelivery(state, claim(), deterministic);
  updateShelterNeeds(state, 'SH_01', { blankets: 0, jackets: 0 }, deterministic);
  const delivery = rerouteDelivery(state, 'DLV_TEST_1', { shelter_id: 'SH_02' }, deterministic);
  assert.equal(delivery.shelter_id, 'SH_02');
  assert.equal(delivery.status, 'CLAIMED');
  assert.equal(state.shelters[1].needs.blankets, 50);
});

test('inventory intake adds only non-negative whole quantities', () => {
  const state = fresh();
  addInventory(state, 'CP_01', { blankets: 10, jackets: 0, caps: 5 }, deterministic);
  assert.equal(state.collection_points[0].inventory.blankets, 130);
  assert.throws(() => addInventory(state, 'CP_01', { blankets: -1 }), (error) => error.code === 'INVALID_QUANTITY');
});

test('concurrent local claims cannot over-allocate one shelter request', async () => {
  const state = fresh();
  let writeQueue = Promise.resolve();
  const mutate = (input) => {
    const operation = writeQueue.then(() => claimDelivery(state, input, { ...deterministic, idGenerator: () => `DLV_${input.request_id}` }));
    writeQueue = operation.catch(() => undefined);
    return operation;
  };
  const results = await Promise.allSettled([
    mutate(claim({ blankets: 50, jackets: 0, request_id: 'RACE_A' })),
    mutate(claim({ blankets: 50, jackets: 0, request_id: 'RACE_B' })),
  ]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter((result) => result.status === 'rejected').length, 1);
  assert.equal(state.deliveries.length, 1);
  assert.equal(state.collection_points[0].inventory.blankets, 70);
  assert.equal(state.shelters[0].needs.blankets, 30);
});

test('reroute to a shelter with insufficient demand is rejected without moving the bundle', () => {
  const state = fresh();
  claimDelivery(state, claim({ blankets: 40, jackets: 0 }), deterministic);
  updateShelterNeeds(state, 'SH_01', { blankets: 0, jackets: 0 }, deterministic);
  assert.throws(() => rerouteDelivery(state, 'DLV_TEST_1', { shelter_id: 'SH_03' }, deterministic), (error) => error.code === 'NEEDS_CHANGED');
  assert.equal(state.deliveries[0].status, 'NEEDS_REROUTE');
  assert.equal(state.deliveries[0].shelter_id, 'SH_01');
  assert.equal(state.shelters[2].needs.blankets, 35);
});

test('inventory adjustment requires a reason and records before/after values', () => {
  const state = fresh();
  assert.throws(() => adjustInventory(state, 'CP_01', { item: 'blankets', delta: -2 }, deterministic), (error) => error.code === 'REASON_REQUIRED');
  const result = adjustInventory(state, 'CP_01', { item: 'blankets', delta: -2, reason: 'Damaged during storage' }, deterministic);
  assert.equal(result.audit.old_value, 120);
  assert.equal(result.audit.new_value, 118);
  assert.equal(state.audit_logs.length, 1);
});

test('shelter override preserves the NGO reported request and priority changes are audited', () => {
  const state = fresh();
  overrideShelterNeeds(state, 'SH_01', { blankets: 20, jackets: 10, reason: 'Verified urgent resurvey' }, deterministic);
  assert.deepEqual(state.shelters[0].reported_needs, { blankets: 80, jackets: 35 });
  assert.deepEqual(state.shelters[0].needs, { blankets: 20, jackets: 10 });
  setShelterPriority(state, 'SH_01', { priority: 'HIGH', reason: 'Severe weather alert' }, deterministic);
  assert.equal(state.audit_logs.length, 2);
});

test('coordinator can assign a pending delivery and cancel only before dispatch', () => {
  const state = fresh();
  state.volunteers = structuredClone(seed.volunteers);
  claimDelivery(state, claim(), deterministic);
  const assigned = assignDelivery(state, 'DLV_TEST_1', { volunteer_id: 'VOL_02' }, deterministic);
  assert.equal(assigned.delivery.volunteer_name, 'Aarav Singh');
  cancelDelivery(state, 'DLV_TEST_1', { reason: 'Shelter requested a hold' }, deterministic);
  assert.equal(state.deliveries[0].status, 'CANCELLED');
  assert.equal(state.shelters[0].needs.blankets, 80);
  assert.equal(state.collection_points[0].inventory.blankets, 120);
});

test('delivery cannot be marked delivered without a receiver or evidence', () => {
  const state = fresh();
  claimDelivery(state, claim(), deterministic);
  updateDeliveryStatus(state, 'DLV_TEST_1', 'IN_TRANSIT', deterministic);
  assert.throws(() => updateDeliveryStatus(state, 'DLV_TEST_1', 'DELIVERED', deterministic), (error) => error.code === 'DELIVERY_EVIDENCE_REQUIRED');
});

test('stock transfer updates both centres in one mutation and preserves totals', () => {
  const state = fresh();
  transferInventory(state, { from_point_id: 'CP_01', to_point_id: 'CP_02', item: 'blankets', quantity: 12, reason: 'Move stock closer to shelter' }, deterministic);
  assert.equal(state.collection_points[0].inventory.blankets, 108);
  assert.equal(state.collection_points[1].inventory.blankets, 87);
  assert.equal(state.audit_logs[0].action, 'INVENTORY_TRANSFER');
});

test('delivery exceptions create a resolvable issue and volunteer suspension is audited', () => {
  const state = fresh();
  state.volunteers = structuredClone(seed.volunteers);
  claimDelivery(state, claim(), deterministic);
  const report = reportDeliveryException(state, 'DLV_TEST_1', { reason: 'Route blocked by flooding' }, { ...deterministic, idGenerator: () => 'ISSUE_TEST_1', actorId: 'coord-1', actorRole: 'COORDINATOR' });
  assert.equal(report.issue.status, 'OPEN');
  resolveIssue(state, 'ISSUE_TEST_1', { reason: 'Alternate route confirmed' }, deterministic);
  setVolunteerSuspension(state, 'VOL_01', { suspended: true, reason: 'Safety review' }, deterministic);
  assert.equal(state.issues.find((issue) => issue.issue_id === 'ISSUE_TEST_1').status, 'RESOLVED');
  assert.equal(state.volunteers[0].suspended, true);
});
