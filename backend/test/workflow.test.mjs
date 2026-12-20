import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  submitReliefRequest, reviewReliefRequest, allocateApprovedRequest, assignApprovedDelivery,
  answerAssignment, confirmPickup, startDeliveryRoute, beginReceiptConfirmation,
  confirmShelterReceipt, verifyReceivedDelivery, availableStock, cancelAllocatedDelivery,
  adjustStock, scopedRequests, scopedNotifications, markNotificationRead,
} from '../workflow.mjs';

const seed = JSON.parse(await readFile(new URL('../local/data/seed.json', import.meta.url), 'utf8'));
const scope = { regionId: 'AMETHI', organizationId: 'ORG_AMETHI_RELIEF' };
const ngo = { ...scope, role: 'NGO', email: 'ngo@jaisrelief.org', actorId: 'ngo' };
const distributor = { ...scope, role: 'DISTRIBUTOR', email: 'hub@rgipt-supplies.org', actorId: 'hub' };
const volunteer = { ...scope, role: 'VOLUNTEER', email: 'navneet@blanketrun.org', actorId: 'vol' };
const coordinator = { ...scope, role: 'COORDINATOR', email: 'coord@example.org', actorId: 'coord' };
const requestInput = { shelter_id: 'SH_01', affected_people: 80, severity: 'CRITICAL', reason: 'People exposed to freezing conditions', needs: { blankets: 20, jackets: 5 } };

test('approved relief progresses through reservation, acceptance, handover and verified receipt', () => {
  const state = structuredClone(seed);
  const request = submitReliefRequest(state, requestInput, ngo);
  assert.equal(request.priority, 'P0');
  assert.throws(() => reviewReliefRequest(state, request.request_id, { decision: 'APPROVED' }, ngo), { statusCode: 403 });
  reviewReliefRequest(state, request.request_id, { decision: 'APPROVED' }, coordinator);
  const { delivery } = allocateApprovedRequest(state, request.request_id, { point_id: 'CP_01', items: { blankets: 20, jackets: 5 } }, coordinator);
  const point = state.collection_points[0];
  assert.equal(point.inventory.blankets, 120);
  assert.equal(availableStock(point, 'blankets'), 100);
  assert.throws(() => allocateApprovedRequest(state, request.request_id, { point_id: 'CP_01', items: { blankets: 1 } }, coordinator), { statusCode: 409 });
  assignApprovedDelivery(state, delivery.delivery_id, { volunteer_id: 'VOL_01' }, coordinator);
  assert.throws(() => confirmPickup(state, delivery.delivery_id, {}, distributor), { statusCode: 409 });
  answerAssignment(state, delivery.delivery_id, true, {}, volunteer);
  confirmPickup(state, delivery.delivery_id, {}, distributor);
  assert.equal(point.inventory.blankets, 100);
  assert.equal(point.inventory.reserved.blankets, 0);
  assert.equal(point.inventory.in_transit.blankets, 20);
  startDeliveryRoute(state, delivery.delivery_id, volunteer);
  beginReceiptConfirmation(state, delivery.delivery_id, { evidence_ref: 'handover-photo-001' }, volunteer);
  const notification = scopedNotifications(state, ngo).find((n) => n.event_type === 'RECEIPT_CONFIRMATION');
  const otp = notification.message.match(/OTP (\d{6})/)[1];
  assert.throws(() => confirmShelterReceipt(state, delivery.delivery_id, { otp: '000000' }, ngo), { statusCode: 400 });
  confirmShelterReceipt(state, delivery.delivery_id, { otp }, ngo);
  assert.equal(point.inventory.in_transit.blankets, 0);
  verifyReceivedDelivery(state, delivery.delivery_id, {}, coordinator);
  assert.equal(delivery.status, 'COMPLETED');
  assert.equal(request.status, 'COMPLETED');
  assert.equal(scopedRequests(state, volunteer).length, 0);
  markNotificationRead(state, notification.notification_id, ngo);
  assert.equal(scopedNotifications(state, ngo).find((n) => n.notification_id === notification.notification_id).read, true);
  assert.ok(state.audit_logs.length >= 8);
});

test('cancellation releases only uncollected reservations and adjustments protect them', () => {
  const state = structuredClone(seed);
  const request = submitReliefRequest(state, requestInput, ngo);
  reviewReliefRequest(state, request.request_id, { decision: 'APPROVED' }, coordinator);
  const { delivery } = allocateApprovedRequest(state, request.request_id, { point_id: 'CP_01', items: { blankets: 20 } }, coordinator);
  assert.throws(() => adjustStock(state, { point_id: 'CP_01', item: 'blankets', delta: -110, reason: 'Count correction' }, coordinator), { statusCode: 409 });
  cancelAllocatedDelivery(state, delivery.delivery_id, { reason: 'Dispatch no longer needed' }, coordinator);
  assert.equal(availableStock(state.collection_points[0], 'blankets'), 120);
  assert.equal(request.allocated_needs.blankets, 0);
});

test('cross region and role access are rejected', () => {
  const state = structuredClone(seed);
  const request = submitReliefRequest(state, requestInput, ngo);
  assert.throws(() => reviewReliefRequest(state, request.request_id, { decision: 'APPROVED' }, { ...coordinator, regionId: 'PATNA' }), { statusCode: 403 });
  assert.throws(() => submitReliefRequest(state, requestInput, volunteer), { statusCode: 403 });
  assert.throws(() => submitReliefRequest(state, { ...requestInput, shelter_id: 'SH_02' }, ngo), { statusCode: 403 });
});
