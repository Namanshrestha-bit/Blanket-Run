import { createHash, randomInt, randomUUID } from 'node:crypto';
import { ApiError } from './core.mjs';

const ITEMS = ['blankets', 'jackets', 'caps', 'socks', 'gloves'];
const PRIORITIES = ['P0', 'P1', 'P2', 'P3'];
const id = (prefix) => `${prefix}_${randomUUID()}`;
const now = () => new Date().toISOString();
const normalize = (value) => String(value ?? '').trim();

function requireRole(identity, roles) {
  if (!roles.includes(identity.role)) throw new ApiError(403, 'Your role cannot perform this action.', 'FORBIDDEN_ROLE');
}
function requireQuantity(value, name, allowZero = true) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < (allowZero ? 0 : 1)) throw new ApiError(400, `${name} must be a ${allowZero ? 'non-negative' : 'positive'} whole number.`, 'INVALID_QUANTITY');
  return number;
}
function find(items, field, value, label) {
  const found = (items ?? []).find((item) => item[field] === value);
  if (!found) throw new ApiError(404, `${label} not found.`, 'NOT_FOUND');
  return found;
}
function owned(entity, identity, ownerField = 'owner_emails') {
  return entity.region_id === identity.regionId && entity.organization_id === identity.organizationId && (identity.role === 'COORDINATOR' || entity[ownerField]?.includes(identity.email));
}
function ensureScope(entity, identity) {
  if (entity.region_id !== identity.regionId || entity.organization_id !== identity.organizationId) throw new ApiError(403, 'Record is outside your assigned operational scope.', 'OUT_OF_SCOPE');
}
function audit(state, identity, action, targetId, details = {}) {
  const entry = { event_id: id('AUDIT'), actor_id: identity.actorId ?? identity.email, actor_name: identity.actorName ?? identity.email, actor_role: identity.role, action, target_id: targetId, timestamp: now(), region_id: identity.regionId, organization_id: identity.organizationId, ...details };
  state.audit_logs ??= [];
  state.audit_logs.push(entry);
  return entry;
}
function notify(state, identity, recipientRole, recipientEmail, eventType, title, message, priority, targetId, dedupeKey) {
  state.notifications ??= [];
  if (dedupeKey && state.notifications.some((notification) => notification.dedupe_key === dedupeKey)) return null;
  const notificationId = dedupeKey ? 'NOTIF_' + createHash('sha256').update(dedupeKey).digest('hex') : id('NOTIF');
  const notification = { notification_id: notificationId, recipient_role: recipientRole, recipient_email: recipientEmail ?? null, event_type: eventType, title, message, priority, related_entity_id: targetId, read: false, created_at: now(), region_id: identity.regionId, organization_id: identity.organizationId, dedupe_key: dedupeKey ?? id('EVENT') };
  state.notifications.push(notification);
  return notification;
}
function notifyCoordinators(state, identity, eventType, title, message, priority, targetId) {
  return notify(state, identity, 'COORDINATOR', null, eventType, title, message, priority, targetId, `${eventType}:${targetId}`);
}
function inventoryMaps(point) {
  point.inventory.reserved ??= Object.fromEntries(ITEMS.map((item) => [item, 0]));
  point.inventory.damaged ??= Object.fromEntries(ITEMS.map((item) => [item, 0]));
  point.inventory.in_transit ??= Object.fromEntries(ITEMS.map((item) => [item, 0]));
  for (const item of ITEMS) {
    point.inventory[item] ??= 0;
    point.inventory.reserved[item] ??= 0;
    point.inventory.damaged[item] ??= 0;
    point.inventory.in_transit[item] ??= 0;
  }
  return point.inventory;
}
export function availableStock(point, item) {
  const inventory = inventoryMaps(point);
  return inventory[item] - inventory.reserved[item] - inventory.damaged[item];
}
export function receiveDonation(state, pointId, input, identity) {
  requireRole(identity, ['DISTRIBUTOR', 'COORDINATOR']);
  const point = find(state.collection_points, 'point_id', pointId, 'Collection centre');
  ensureScope(point, identity);
  if (identity.role === 'DISTRIBUTOR' && !point.assigned_emails?.includes(identity.email)) throw new ApiError(403, 'This centre is not assigned to your account.', 'POINT_NOT_ASSIGNED');
  if (input.verified !== true) throw new ApiError(400, 'Confirm the donated stock was physically verified.', 'VERIFICATION_REQUIRED');
  const quantities = Object.fromEntries(ITEMS.map((item) => [item, requireQuantity(input[item] ?? 0, item)]));
  if (Object.values(quantities).every((quantity) => quantity === 0)) throw new ApiError(400, 'Record at least one donated item.', 'EMPTY_INVENTORY_UPDATE');
  const inventory = inventoryMaps(point);
  for (const item of ITEMS) {
    if (!Number.isSafeInteger(inventory[item] + quantities[item])) throw new ApiError(400, 'Stock quantity exceeds the safe limit.', 'INVALID_QUANTITY');
  }
  for (const item of ITEMS) inventory[item] += quantities[item];
  point.updated_at = now();
  audit(state, identity, 'DONATION_VERIFIED', pointId, { new_value: quantities, reason: normalize(input.reason) || 'Physical donation verified' });
  return point;
}
export function adjustStock(state, input, identity) {
  requireRole(identity, ['COORDINATOR']);
  const point = find(state.collection_points, 'point_id', normalize(input.point_id), 'Collection centre');
  ensureScope(point, identity);
  const item = normalize(input.item); const reason = normalize(input.reason); const delta = Number(input.delta);
  const category = input.category === 'damaged' ? 'damaged' : 'physical';
  if (!ITEMS.includes(item) || !Number.isSafeInteger(delta) || delta === 0) throw new ApiError(400, 'Choose an item and a nonzero whole quantity.', 'INVALID_ADJUSTMENT');
  if (reason.length < 4 || reason.length > 500) throw new ApiError(400, 'A reason of 4 to 500 characters is required.', 'REASON_REQUIRED');
  const inventory = inventoryMaps(point); const target = category === 'damaged' ? inventory.damaged : inventory;
  const previousAvailable = availableStock(point, item);
  const old = target[item]; const next = old + delta;
  if (!Number.isSafeInteger(next) || next < 0 || (category === 'physical' ? next < inventory.reserved[item] + inventory.damaged[item] : next + inventory.reserved[item] > inventory[item])) throw new ApiError(409, 'Adjustment conflicts with reserved or damaged stock.', 'INVALID_STOCK_ADJUSTMENT');
  target[item] = next; point.updated_at = now();
  const entry = audit(state, identity, 'INVENTORY_ADJUSTMENT', point.point_id, { item, category, old_value: old, new_value: next, reason, evidence: normalize(input.evidence) || null });
  notifyLowStock(state, identity, point, item, previousAvailable, entry.event_id);
  return { collection_point: point, audit: entry };
}
export function transferStock(state, input, identity) {
  requireRole(identity, ['COORDINATOR']);
  const from = find(state.collection_points, 'point_id', normalize(input.from_point_id), 'Source centre');
  const to = find(state.collection_points, 'point_id', normalize(input.to_point_id), 'Destination centre');
  ensureScope(from, identity); ensureScope(to, identity);
  const item = normalize(input.item); const quantity = requireQuantity(input.quantity, 'quantity', false); const reason = normalize(input.reason);
  if (from === to || !ITEMS.includes(item) || reason.length < 4 || reason.length > 500) throw new ApiError(400, 'Choose distinct centres, an item and a reason.', 'INVALID_TRANSFER');
  if (availableStock(from, item) < quantity) throw new ApiError(409, 'Source centre has insufficient available stock.', 'INSUFFICIENT_STOCK');
  const old = { [from.point_id]: from.inventory[item], [to.point_id]: to.inventory[item] };
  from.inventory[item] -= quantity; to.inventory[item] += quantity; from.updated_at = to.updated_at = now();
  const entry = audit(state, identity, 'INVENTORY_TRANSFER', `${from.point_id}->${to.point_id}`, { item, quantity, old_value: old, new_value: { [from.point_id]: from.inventory[item], [to.point_id]: to.inventory[item] }, reason });
  return { from, to, audit: entry };
}
function requestRemaining(request, item) {
  return (request.approved_needs?.[item] ?? 0) - (request.allocated_needs?.[item] ?? 0) - (request.delivered_quantity?.[item] ?? 0);
}

export function recommendPriority({ severity, affected_people, waiting_hours, stock_shortfall }) {
  const severityPoints = { CRITICAL: 50, HIGH: 35, MODERATE: 20, LOW: 5 }[severity] ?? 5;
  const peoplePoints = Math.min(30, Math.ceil(affected_people / 10));
  const waitPoints = Math.min(20, Math.floor(waiting_hours / 2));
  const shortfallPoints = stock_shortfall ? 10 : 0;
  const score = severityPoints + peoplePoints + waitPoints + shortfallPoints;
  const priority = severity === 'CRITICAL' && affected_people > 0 || score >= 75 ? 'P0' : score >= 45 ? 'P1' : score >= 20 ? 'P2' : 'P3';
  return { priority, score, factors: { severity: severityPoints, affected_people: peoplePoints, waiting: waitPoints, stock_shortfall: shortfallPoints } };
}
function currentRecommendation(request) {
  return recommendPriority({
    severity: request.severity, affected_people: request.affected_people,
    waiting_hours: Math.max(0, (Date.now() - Date.parse(request.created_at)) / 3600000),
    stock_shortfall: Boolean(request.priority_factors?.stock_shortfall),
  });
}
function notifyLowStock(state, identity, point, item, previous, eventId) {
  const available = availableStock(point, item);
  if (previous <= 10 || available > 10) return;
  const message = `${point.name}: ${available} ${item} available.`;
  notify(state, identity, 'COORDINATOR', null, 'LOW_STOCK', 'Inventory running low', message, 'HIGH', point.point_id, `LOW_STOCK:${eventId}:COORD`);
  for (const email of point.assigned_emails ?? []) notify(state, identity, 'DISTRIBUTOR', email, 'LOW_STOCK', 'Inventory running low', message, 'HIGH', point.point_id, `LOW_STOCK:${eventId}:${email}`);
}

export function submitReliefRequest(state, input, identity) {
  requireRole(identity, ['NGO']);
  const shelter = find(state.shelters, 'shelter_id', normalize(input.shelter_id), 'Shelter');
  if (!owned(shelter, identity)) throw new ApiError(403, 'You may request relief only for your registered shelters.', 'SHELTER_NOT_OWNED');
  const affectedPeople = requireQuantity(input.affected_people, 'affected_people', false);
  const severity = normalize(input.severity).toUpperCase();
  if (!['CRITICAL', 'HIGH', 'MODERATE', 'LOW'].includes(severity)) throw new ApiError(400, 'Choose a valid exposure severity.', 'INVALID_SEVERITY');
  const reason = normalize(input.reason);
  if (reason.length < 8 || reason.length > 1000) throw new ApiError(400, 'Explain the need in 8 to 1000 characters.', 'REASON_REQUIRED');
  const requested = Object.fromEntries(ITEMS.map((item) => [item, requireQuantity(input.needs?.[item] ?? 0, item)]));
  if (Object.values(requested).every((quantity) => quantity === 0)) throw new ApiError(400, 'Request at least one item.', 'EMPTY_REQUEST');
  if ((state.relief_requests ?? []).some((request) => request.shelter_id === shelter.shelter_id && !['REJECTED', 'COMPLETED', 'CANCELLED'].includes(request.status) && ITEMS.every((item) => request.requested_needs[item] === requested[item]))) throw new ApiError(409, 'An open request already contains these needs for this shelter.', 'DUPLICATE_REQUEST');
  const stockOnSite = Object.fromEntries(ITEMS.map((item) => [item, requireQuantity(input.stock_on_site?.[item] ?? shelter.stock_on_site?.[item] ?? 0, `${item} on site`)]));
  const shortfall = ITEMS.some((item) => requested[item] > (stockOnSite[item] ?? 0));
  const recommendation = recommendPriority({ severity, affected_people: affectedPeople, waiting_hours: 0, stock_shortfall: shortfall });
  const request = { request_id: id('REQ'), shelter_id: shelter.shelter_id, requester_email: identity.email, requester_id: identity.actorId, organization_id: identity.organizationId, region_id: identity.regionId, requested_needs: requested, stock_on_site: stockOnSite, approved_needs: null, allocated_needs: Object.fromEntries(ITEMS.map((item) => [item, 0])), delivered_quantity: Object.fromEntries(ITEMS.map((item) => [item, 0])), affected_people: affectedPeople, severity, reason, recommended_priority: recommendation.priority, priority_score: recommendation.score, priority_factors: recommendation.factors, priority: recommendation.priority, status: 'SUBMITTED', created_at: now(), updated_at: now() };
  state.relief_requests ??= [];
  state.relief_requests.push(request);
  shelter.request_revision = (shelter.request_revision ?? 0) + 1;
  audit(state, identity, 'RELIEF_REQUEST_SUBMITTED', request.request_id, { new_value: { needs: requested, priority: request.priority }, reason });
  notifyCoordinators(state, identity, 'RELIEF_REQUEST_SUBMITTED', `${request.priority} request from ${shelter.name}`, `${affectedPeople} people · ${Object.entries(requested).filter(([, qty]) => qty).map(([item, qty]) => `${qty} ${item}`).join(', ')}`, request.priority === 'P0' ? 'CRITICAL' : 'HIGH', request.request_id);
  if (request.priority === 'P0') notifyCoordinators(state, identity, 'EMERGENCY_REQUEST', `Emergency at ${shelter.name}`, reason, 'CRITICAL', request.request_id);
  return request;
}

export function reviewReliefRequest(state, requestId, input, identity) {
  requireRole(identity, ['COORDINATOR']);
  const request = find(state.relief_requests, 'request_id', requestId, 'Relief request');
  ensureScope(request, identity);
  const recommendation = currentRecommendation(request);
  request.recommended_priority = recommendation.priority;
  request.priority_score = recommendation.score;
  request.priority_factors = recommendation.factors;
  if (!['SUBMITTED', 'UNDER_REVIEW', 'INFO_REQUIRED'].includes(request.status)) throw new ApiError(409, 'This request is not awaiting a review decision.', 'INVALID_REQUEST_STATUS');
  const decision = normalize(input.decision).toUpperCase();
  if (!['APPROVED', 'PARTIALLY_APPROVED', 'REJECTED', 'INFO_REQUIRED'].includes(decision)) throw new ApiError(400, 'Choose an approval, partial approval, rejection or information request.', 'INVALID_DECISION');
  const reason = normalize(input.reason);
  if (decision !== 'APPROVED' && reason.length < 4) throw new ApiError(400, 'A reason is required for this decision.', 'REASON_REQUIRED');
  const requestedPriority = normalize(input.priority || request.recommended_priority).toUpperCase();
  if (!PRIORITIES.includes(requestedPriority)) throw new ApiError(400, 'priority must be P0, P1, P2 or P3.', 'INVALID_PRIORITY');
  if (requestedPriority !== request.recommended_priority && reason.length < 4) throw new ApiError(400, 'A reason is required to override the recommended priority.', 'REASON_REQUIRED');
  let approved = Object.fromEntries(ITEMS.map((item) => [item, 0]));
  if (decision === 'APPROVED') approved = { ...request.requested_needs };
  if (decision === 'PARTIALLY_APPROVED') {
    approved = Object.fromEntries(ITEMS.map((item) => [item, requireQuantity(input.approved_needs?.[item] ?? 0, item)]));
    if (Object.values(approved).every((quantity) => quantity === 0) || ITEMS.some((item) => approved[item] > request.requested_needs[item])) throw new ApiError(400, 'Partial approval must approve a positive quantity within the request.', 'INVALID_APPROVAL');
  }
  const previousStatus = request.status;
  request.status = decision;
  request.approved_needs = approved;
  request.priority = requestedPriority;
  request.reviewed_by = identity.actorId;
  request.reviewed_at = now();
  request.review_reason = reason || null;
  request.updated_at = request.reviewed_at;
  audit(state, identity, `REQUEST_${decision}`, requestId, { old_value: previousStatus, new_value: { decision, approved, priority: requestedPriority }, reason });
  const shelter = find(state.shelters, 'shelter_id', request.shelter_id, 'Shelter');
  for (const email of shelter.owner_emails ?? [request.requester_email]) notify(state, identity, 'NGO', email, `REQUEST_${decision}`, `Request ${decision.toLowerCase().replace('_', ' ')}`, `${shelter.name}: ${reason || 'Your request was approved.'}`, requestedPriority === 'P0' ? 'CRITICAL' : 'NORMAL', requestId);
  return request;
}

export function respondToRequest(state, requestId, input, identity) {
  requireRole(identity, ['NGO']);
  const request = find(state.relief_requests, 'request_id', requestId, 'Relief request');
  ensureScope(request, identity);
  if (request.requester_email !== identity.email) throw new ApiError(403, 'Only the requesting NGO can respond.', 'REQUEST_NOT_OWNED');
  if (request.status !== 'INFO_REQUIRED') throw new ApiError(409, 'This request is not awaiting information.', 'INVALID_REQUEST_STATUS');
  const response = normalize(input.response);
  if (response.length < 8 || response.length > 1000) throw new ApiError(400, 'Provide 8 to 1000 characters of additional information.', 'REASON_REQUIRED');
  request.additional_information = response; request.status = 'SUBMITTED'; request.updated_at = now();
  audit(state, identity, 'REQUEST_INFORMATION_RECEIVED', requestId, { reason: response });
  notify(state, identity, 'COORDINATOR', null, 'REQUEST_INFORMATION_RECEIVED', 'Request ready for review', response, 'HIGH', requestId);
  return request;
}

export function allocateApprovedRequest(state, requestId, input, identity) {
  requireRole(identity, ['COORDINATOR']);
  const request = find(state.relief_requests, 'request_id', requestId, 'Relief request');
  ensureScope(request, identity);
  if (!['APPROVED', 'PARTIALLY_APPROVED', 'ALLOCATED'].includes(request.status)) throw new ApiError(409, 'Approve the request before allocating stock.', 'REQUEST_NOT_APPROVED');
  const point = find(state.collection_points, 'point_id', normalize(input.point_id), 'Collection centre');
  if (point.region_id !== identity.regionId || point.organization_id !== identity.organizationId) throw new ApiError(403, 'Collection centre is outside your operational scope.', 'POINT_OUT_OF_SCOPE');
  const quantities = Object.fromEntries(ITEMS.map((item) => [item, requireQuantity(input.items?.[item] ?? 0, item)]));
  if (Object.values(quantities).every((quantity) => quantity === 0)) throw new ApiError(400, 'Allocate at least one item.', 'EMPTY_ALLOCATION');
  for (const item of ITEMS) {
    if (quantities[item] > requestRemaining(request, item)) throw new ApiError(409, `${item} allocation exceeds approved unmet need.`, 'APPROVED_NEED_EXCEEDED');
    if (quantities[item] > availableStock(point, item)) throw new ApiError(409, `Not enough available ${item} at this centre.`, 'INSUFFICIENT_AVAILABLE_STOCK');
  }
  const delivery = { delivery_id: id('DLV'), request_id: requestId, point_id: point.point_id, shelter_id: request.shelter_id, volunteer_id: null, volunteer_name: 'Awaiting assignment', items: quantities, status: 'ALLOCATED', created_at: now(), updated_at: now(), priority: request.priority, region_id: identity.regionId, organization_id: identity.organizationId };
  const inventory = inventoryMaps(point);
  const previousAvailable = Object.fromEntries(ITEMS.map((item) => [item, availableStock(point, item)]));
  for (const item of ITEMS) { inventory.reserved[item] += quantities[item]; request.allocated_needs[item] += quantities[item]; }
  const allAllocated = ITEMS.every((item) => requestRemaining(request, item) === 0);
  request.status = allAllocated ? 'ALLOCATED' : request.status;
  request.updated_at = now();
  state.deliveries.push(delivery);
  audit(state, identity, 'STOCK_ALLOCATED', delivery.delivery_id, { point_id: point.point_id, request_id: requestId, new_value: quantities });
  for (const item of ITEMS) notifyLowStock(state, identity, point, item, previousAvailable[item], delivery.delivery_id + ':' + item);
  for (const email of point.assigned_emails ?? []) notify(state, identity, 'DISTRIBUTOR', email, 'STOCK_ALLOCATION', 'Stock reserved for approved relief', `${delivery.delivery_id}: confirm physical handover at ${point.name}.`, request.priority === 'P0' ? 'CRITICAL' : 'HIGH', delivery.delivery_id, `STOCK_ALLOCATION:${delivery.delivery_id}:${email}`);
  return { delivery, request, available_stock: Object.fromEntries(ITEMS.map((item) => [item, availableStock(point, item)])) };
}

export function assignApprovedDelivery(state, deliveryId, input, identity) {
  requireRole(identity, ['COORDINATOR']);
  const delivery = find(state.deliveries, 'delivery_id', deliveryId, 'Delivery');
  ensureScope(delivery, identity);
  if (!['ALLOCATED', 'ASSIGNED', 'ACCEPTED', 'ASSIGNMENT_DECLINED'].includes(delivery.status)) throw new ApiError(409, 'Only a delivery before pickup can be assigned.', 'INVALID_DELIVERY_STATUS');
  const volunteer = find(state.volunteers, 'volunteer_id', normalize(input.volunteer_id), 'Volunteer');
  if (volunteer.region_id !== identity.regionId || volunteer.organization_id !== identity.organizationId || volunteer.suspended || volunteer.availability !== 'AVAILABLE') throw new ApiError(409, 'Volunteer is outside scope or not eligible for dispatch.', 'VOLUNTEER_UNAVAILABLE');
  const previousVolunteer = state.volunteers.find((item) => item.volunteer_id === delivery.volunteer_id);
  if (previousVolunteer?.volunteer_id === volunteer.volunteer_id && delivery.status !== 'ASSIGNMENT_DECLINED') throw new ApiError(409, 'This volunteer is already assigned.', 'ALREADY_ASSIGNED');
  const reason = normalize(input.reason);
  if (previousVolunteer && reason.length < 4) throw new ApiError(400, 'A reason is required to reassign a delivery.', 'REASON_REQUIRED');
  const workload = state.deliveries.filter((item) => item.volunteer_id === volunteer.volunteer_id && ['ASSIGNED', 'ACCEPTED', 'PICKUP_CONFIRMED', 'IN_TRANSIT'].includes(item.status)).length;
  if (workload >= (volunteer.max_active_deliveries ?? 3)) throw new ApiError(409, 'Volunteer has reached the active assignment limit.', 'VOLUNTEER_AT_CAPACITY');
  delivery.volunteer_id = volunteer.volunteer_id;
  volunteer.dispatch_revision = (volunteer.dispatch_revision ?? 0) + 1;
  delivery.volunteer_name = volunteer.name;
  delivery.status = 'ASSIGNED';
  delivery.assignment_deadline = new Date(Date.now() + 30 * 60 * 1000).toISOString();
  delivery.delivery_deadline = new Date(Date.now() + ({ P0: 2, P1: 4, P2: 8, P3: 24 }[delivery.priority] ?? 8) * 3600000).toISOString();
  delivery.updated_at = now();
  audit(state, identity, 'VOLUNTEER_ASSIGNED', deliveryId, { old_value: previousVolunteer?.volunteer_id ?? null, new_value: volunteer.volunteer_id, reason });
  if (previousVolunteer && previousVolunteer !== volunteer) notify(state, identity, 'VOLUNTEER', previousVolunteer.email, 'ASSIGNMENT_CHANGED', 'Delivery reassigned', deliveryId, 'NORMAL', deliveryId);
  notify(state, identity, 'VOLUNTEER', volunteer.email, 'DELIVERY_ASSIGNED', 'New relief delivery assigned', `${deliveryId} · ${delivery.priority} priority · Accept or decline within 30 minutes.`, delivery.priority === 'P0' ? 'CRITICAL' : 'HIGH', deliveryId, `DELIVERY_ASSIGNED:${deliveryId}:${volunteer.volunteer_id}:${volunteer.dispatch_revision}`);
  return delivery;
}

export function answerAssignment(state, deliveryId, accepted, input, identity) {
  requireRole(identity, ['VOLUNTEER']);
  const volunteer = find(state.volunteers, 'email', identity.email, 'Volunteer profile');
  const delivery = find(state.deliveries, 'delivery_id', deliveryId, 'Delivery');
  ensureScope(delivery, identity);
  if (delivery.volunteer_id !== volunteer.volunteer_id) throw new ApiError(403, 'This task is not assigned to your account.', 'DELIVERY_NOT_ASSIGNED');
  if (delivery.status !== 'ASSIGNED') throw new ApiError(409, 'This assignment is no longer awaiting a response.', 'INVALID_DELIVERY_STATUS');
  if (accepted && Date.parse(delivery.assignment_deadline) < Date.now()) throw new ApiError(409, 'The assignment deadline has passed. Ask the coordinator to reassign it.', 'ASSIGNMENT_EXPIRED');
  if (!accepted && normalize(input.reason).length < 4) throw new ApiError(400, 'A brief decline reason is required.', 'REASON_REQUIRED');
  delivery.status = accepted ? 'ACCEPTED' : 'ASSIGNMENT_DECLINED';
  delivery.assignment_response = accepted ? 'ACCEPTED' : 'DECLINED';
  delivery.assignment_reason = accepted ? null : normalize(input.reason);
  delivery.updated_at = now();
  audit(state, identity, accepted ? 'ASSIGNMENT_ACCEPTED' : 'ASSIGNMENT_DECLINED', deliveryId, { reason: delivery.assignment_reason });
  notifyCoordinators(state, identity, accepted ? 'ASSIGNMENT_ACCEPTED' : 'ASSIGNMENT_DECLINED', accepted ? 'Volunteer accepted delivery' : 'Volunteer declined delivery', `${volunteer.name} · ${deliveryId}${delivery.assignment_reason ? ` · ${delivery.assignment_reason}` : ''}`, accepted ? 'NORMAL' : 'HIGH', deliveryId);
  return delivery;
}

export function confirmPickup(state, deliveryId, input, identity) {
  requireRole(identity, ['DISTRIBUTOR']);
  const delivery = find(state.deliveries, 'delivery_id', deliveryId, 'Delivery');
  ensureScope(delivery, identity);
  const point = find(state.collection_points, 'point_id', delivery.point_id, 'Collection centre');
  ensureScope(point, identity);
  if (!point.assigned_emails?.includes(identity.email)) throw new ApiError(403, 'This centre is not assigned to your distributor account.', 'POINT_NOT_ASSIGNED');
  if (delivery.status !== 'ACCEPTED') throw new ApiError(409, 'A volunteer must accept the assignment before pickup.', 'VOLUNTEER_ACCEPTANCE_REQUIRED');
  const inventory = inventoryMaps(point);
  const picked = Object.fromEntries(ITEMS.map((item) => [item, requireQuantity(input.items?.[item] ?? delivery.items[item], item)]));
  if (Object.values(picked).every((quantity) => quantity === 0)) throw new ApiError(400, 'Confirm at least one item at handover.', 'EMPTY_PICKUP');
  for (const item of ITEMS) {
    if (picked[item] > delivery.items[item] || inventory.reserved[item] < delivery.items[item] || inventory[item] < picked[item]) throw new ApiError(409, 'Pickup quantity exceeds reserved or physical stock.', 'PICKUP_QUANTITY_CONFLICT');
  }
  for (const item of ITEMS) { inventory[item] -= picked[item]; inventory.reserved[item] -= delivery.items[item]; inventory.in_transit[item] += picked[item]; }
  delivery.picked_items = picked;
  delivery.status = 'PICKUP_CONFIRMED';
  delivery.picked_up_at = now();
  delivery.updated_at = delivery.picked_up_at;
  audit(state, identity, 'PICKUP_CONFIRMED', deliveryId, { old_value: delivery.items, new_value: picked });
  const request = find(state.relief_requests, 'request_id', delivery.request_id, 'Relief request');
  if (ITEMS.some((item) => picked[item] !== delivery.items[item])) {
    const issue = { issue_id: id('ISSUE'), type: 'PICKUP_DISCREPANCY', severity: 'HIGH', status: 'OPEN', target_id: deliveryId, title: `Pickup quantity discrepancy for ${deliveryId}`, reason: 'Physical handover differs from the reserved allocation.', created_at: now(), region_id: identity.regionId, organization_id: identity.organizationId };
    state.issues.push(issue);
    notifyCoordinators(state, identity, 'PICKUP_DISCREPANCY', issue.title, issue.reason, 'HIGH', issue.issue_id);
  }
  notify(state, identity, 'NGO', request.requester_email, 'PICKUP_CONFIRMED', 'Relief supplies picked up', `${deliveryId} is on its way to the shelter.`, delivery.priority === 'P0' ? 'CRITICAL' : 'HIGH', deliveryId);
  notifyCoordinators(state, identity, 'PICKUP_CONFIRMED', 'Collection handover confirmed', deliveryId, 'NORMAL', deliveryId);
  return delivery;
}

export function startDeliveryRoute(state, deliveryId, identity) {
  requireRole(identity, ['VOLUNTEER']);
  const volunteer = find(state.volunteers, 'email', identity.email, 'Volunteer profile');
  const delivery = find(state.deliveries, 'delivery_id', deliveryId, 'Delivery');
  ensureScope(delivery, identity);
  if (delivery.volunteer_id !== volunteer.volunteer_id) throw new ApiError(403, 'This delivery is not assigned to your account.', 'DELIVERY_NOT_ASSIGNED');
  if (delivery.status !== 'PICKUP_CONFIRMED') throw new ApiError(409, 'Confirm physical handover before starting the route.', 'INVALID_DELIVERY_STATUS');
  delivery.status = 'IN_TRANSIT';
  delivery.updated_at = now();
  audit(state, identity, 'DELIVERY_ROUTE_STARTED', deliveryId);
  const request = find(state.relief_requests, 'request_id', delivery.request_id, 'Relief request');
  notify(state, identity, 'NGO', request.requester_email, 'ROUTE_STARTED', 'Relief delivery is on its way', deliveryId, 'NORMAL', deliveryId);
  return delivery;
}

export function cancelAllocatedDelivery(state, deliveryId, input, identity) {
  requireRole(identity, ['COORDINATOR']);
  const delivery = find(state.deliveries, 'delivery_id', deliveryId, 'Delivery');
  ensureScope(delivery, identity);
  if (!['ALLOCATED', 'ASSIGNED', 'ACCEPTED', 'ASSIGNMENT_DECLINED'].includes(delivery.status)) throw new ApiError(409, 'Only deliveries before physical pickup can be cancelled.', 'PICKUP_ALREADY_CONFIRMED');
  const reason = normalize(input.reason);
  if (reason.length < 4) throw new ApiError(400, 'A cancellation reason is required.', 'REASON_REQUIRED');
  const point = find(state.collection_points, 'point_id', delivery.point_id, 'Collection centre');
  const request = find(state.relief_requests, 'request_id', delivery.request_id, 'Relief request');
  const inventory = inventoryMaps(point);
  for (const item of ITEMS) {
    if (inventory.reserved[item] < delivery.items[item]) throw new ApiError(409, 'Reserved stock does not match this delivery.', 'RESERVATION_CONFLICT');
  }
  for (const item of ITEMS) { inventory.reserved[item] -= delivery.items[item]; request.allocated_needs[item] -= delivery.items[item]; }
  delivery.status = 'CANCELLED'; delivery.cancel_reason = reason; delivery.updated_at = now();
  request.status = 'APPROVED'; request.updated_at = now();
  audit(state, identity, 'DELIVERY_CANCELLED', deliveryId, { reason, new_value: 'CANCELLED' });
  notify(state, identity, 'NGO', request.requester_email, 'DELIVERY_CANCELLED', 'Delivery allocation cancelled', deliveryId, 'HIGH', deliveryId);
  return delivery;
}

export function rerouteApprovedDelivery(state, deliveryId, input, identity) {
  requireRole(identity, ['COORDINATOR']);
  const delivery = find(state.deliveries, 'delivery_id', deliveryId, 'Delivery');
  ensureScope(delivery, identity);
  if (!['ALLOCATED', 'ASSIGNED', 'ACCEPTED', 'ASSIGNMENT_DECLINED', 'PICKUP_CONFIRMED', 'IN_TRANSIT'].includes(delivery.status)) throw new ApiError(409, 'This delivery cannot be rerouted.', 'INVALID_DELIVERY_STATUS');
  const reason = normalize(input.reason);
  if (reason.length < 4 || reason.length > 500) throw new ApiError(400, 'A reroute reason is required.', 'REASON_REQUIRED');
  const old = find(state.relief_requests, 'request_id', delivery.request_id, 'Original request');
  const target = find(state.relief_requests, 'request_id', normalize(input.request_id), 'Destination request');
  ensureScope(old, identity); ensureScope(target, identity);
  if (old === target || !['APPROVED', 'PARTIALLY_APPROVED', 'ALLOCATED'].includes(target.status)) throw new ApiError(409, 'Choose a different approved request.', 'INVALID_REROUTE_TARGET');
  for (const item of ITEMS) if (delivery.items[item] > requestRemaining(target, item)) throw new ApiError(409, 'Destination has insufficient approved unmet need.', 'APPROVED_NEED_EXCEEDED');
  const previousShelter = delivery.shelter_id;
  for (const item of ITEMS) {
    old.allocated_needs[item] -= delivery.items[item];
    target.allocated_needs[item] += delivery.items[item];
  }
  old.status = 'APPROVED'; old.updated_at = now(); target.updated_at = old.updated_at;
  if (ITEMS.every((item) => requestRemaining(target, item) === 0)) target.status = 'ALLOCATED';
  delivery.request_id = target.request_id; delivery.shelter_id = target.shelter_id; delivery.updated_at = now();
  audit(state, identity, 'DELIVERY_REROUTED', deliveryId, { old_value: previousShelter, new_value: target.shelter_id, reason });
  notify(state, identity, 'NGO', old.requester_email, 'DELIVERY_REROUTED', 'Relief allocation rerouted', reason, 'HIGH', deliveryId);
  notify(state, identity, 'NGO', target.requester_email, 'DELIVERY_REROUTED', 'Relief allocation incoming', reason, 'HIGH', deliveryId);
  const volunteer = state.volunteers.find((item) => item.volunteer_id === delivery.volunteer_id);
  if (volunteer) notify(state, identity, 'VOLUNTEER', volunteer.email, 'DELIVERY_REROUTED', 'Delivery destination changed', reason, 'HIGH', deliveryId);
  return delivery;
}
export function reportException(state, deliveryId, input, identity) {
  requireRole(identity, ['VOLUNTEER', 'COORDINATOR']);
  const delivery = find(state.deliveries, 'delivery_id', deliveryId, 'Delivery');
  ensureScope(delivery, identity);
  if (identity.role === 'VOLUNTEER') {
    const volunteer = find(state.volunteers, 'email', identity.email, 'Volunteer profile');
    if (delivery.volunteer_id !== volunteer.volunteer_id) throw new ApiError(403, 'Report issues only for your assigned delivery.', 'DELIVERY_NOT_ASSIGNED');
  }
  const reason = normalize(input.reason); const severity = normalize(input.severity || 'HIGH').toUpperCase();
  if (reason.length < 4 || reason.length > 500 || !['HIGH', 'MEDIUM', 'LOW'].includes(severity)) throw new ApiError(400, 'Provide a reason and valid severity.', 'INVALID_EXCEPTION');
  const issue = { issue_id: id('ISSUE'), type: 'DELIVERY_EXCEPTION', severity, status: 'OPEN', target_id: deliveryId, title: `Exception for ${deliveryId}`, reason, evidence: normalize(input.evidence) || null, created_at: now(), region_id: identity.regionId, organization_id: identity.organizationId };
  state.issues.push(issue);
  audit(state, identity, 'DELIVERY_EXCEPTION_REPORTED', deliveryId, { issue_id: issue.issue_id, reason });
  notifyCoordinators(state, identity, 'DELIVERY_EXCEPTION', issue.title, reason, 'HIGH', issue.issue_id);
  return { issue };
}

export function beginReceiptConfirmation(state, deliveryId, input, identity) {
  requireRole(identity, ['VOLUNTEER']);
  const volunteer = find(state.volunteers, 'email', identity.email, 'Volunteer profile');
  const delivery = find(state.deliveries, 'delivery_id', deliveryId, 'Delivery');
  ensureScope(delivery, identity);
  if (delivery.volunteer_id !== volunteer.volunteer_id) throw new ApiError(403, 'This delivery is not assigned to your account.', 'DELIVERY_NOT_ASSIGNED');
  if (!['IN_TRANSIT', 'RECEIPT_PENDING'].includes(delivery.status)) throw new ApiError(409, 'Start the route before recording delivery.', 'INVALID_DELIVERY_STATUS');
  if (delivery.status === 'RECEIPT_PENDING' && Date.now() - Date.parse(delivery.updated_at) < 60000) throw new ApiError(429, 'Wait one minute before sending a new receipt code.', 'RESEND_TOO_SOON');
  const actual = Object.fromEntries(ITEMS.map((item) => [item, requireQuantity(input.items?.[item] ?? delivery.picked_items?.[item] ?? delivery.items[item], item)]));
  if (!normalize(input.evidence_ref)) throw new ApiError(400, 'Provide a delivery evidence reference.', 'EVIDENCE_REQUIRED');
  if (ITEMS.some((item) => actual[item] > (delivery.picked_items?.[item] ?? delivery.items[item]))) throw new ApiError(400, 'Delivered quantities cannot exceed the picked-up quantity.', 'INVALID_RECEIVED_QUANTITY');
  const otp = String(randomInt(100000, 1000000));
  delivery.status = 'RECEIPT_PENDING';
  delivery.actual_delivered = actual;
  delivery.receiver_name = normalize(input.receiver_name);
  delivery.evidence_ref = normalize(input.evidence_ref);
  delivery.receipt_otp_hash = createHash('sha256').update(otp).digest('hex');
  delivery.receipt_otp_expires_at = new Date(Date.now() + 15 * 60 * 1000).toISOString();
  delivery.updated_at = now();
  audit(state, identity, 'DELIVERY_AWAITING_RECEIPT', deliveryId, { new_value: actual, evidence: delivery.evidence_ref });
  const request = find(state.relief_requests, 'request_id', delivery.request_id, 'Relief request');
  for (const email of find(state.shelters, 'shelter_id', delivery.shelter_id, 'Shelter').owner_emails ?? [request.requester_email]) {
    notify(state, identity, 'NGO', email, 'RECEIPT_CONFIRMATION', 'Confirm winter relief delivery', `Use OTP ${otp} to confirm ${deliveryId}. It expires in 15 minutes.`, 'HIGH', deliveryId, `RECEIPT_OTP:${deliveryId}:${email}:${otp}`);
  }
  return { delivery_id: deliveryId, status: delivery.status };
}

export function confirmShelterReceipt(state, deliveryId, input, identity) {
  requireRole(identity, ['NGO']);
  const delivery = find(state.deliveries, 'delivery_id', deliveryId, 'Delivery');
  ensureScope(delivery, identity);
  const shelter = find(state.shelters, 'shelter_id', delivery.shelter_id, 'Shelter');
  if (!owned(shelter, identity)) throw new ApiError(403, 'This delivery is not for your registered shelter.', 'SHELTER_NOT_OWNED');
  if (delivery.status !== 'RECEIPT_PENDING') throw new ApiError(409, 'This delivery is not waiting for receipt confirmation.', 'INVALID_DELIVERY_STATUS');
  if (Date.parse(delivery.receipt_otp_expires_at) < Date.now() || createHash('sha256').update(normalize(input.otp)).digest('hex') !== delivery.receipt_otp_hash) throw new ApiError(400, 'Receipt code is invalid or expired.', 'INVALID_RECEIPT_OTP');
  const actual = Object.fromEntries(ITEMS.map((item) => [item, requireQuantity(input.items?.[item] ?? delivery.actual_delivered[item], item)]));
  if (ITEMS.some((item) => actual[item] > delivery.picked_items[item])) throw new ApiError(400, 'Confirmed quantities cannot exceed pickup quantities.', 'INVALID_RECEIVED_QUANTITY');
  const hasException = ITEMS.some((item) => actual[item] !== delivery.picked_items[item]);
  if (hasException && normalize(input.reason).length < 4) throw new ApiError(400, 'Explain missing or damaged quantities.', 'REASON_REQUIRED');
  const damaged = Object.fromEntries(ITEMS.map((item) => [item, requireQuantity(input.damaged_items?.[item] ?? 0, item)]));
  if (ITEMS.some((item) => actual[item] + damaged[item] > delivery.picked_items[item])) throw new ApiError(400, 'Received and damaged quantities exceed pickup.', 'INVALID_RECEIVED_QUANTITY');
  const missing = Object.fromEntries(ITEMS.map((item) => [item, delivery.picked_items[item] - actual[item] - damaged[item]]));
  for (const item of ITEMS) {
    inventoryMaps(find(state.collection_points, 'point_id', delivery.point_id, 'Collection centre')).in_transit[item] -= delivery.picked_items[item];
    shelter.delivered_quantity ??= Object.fromEntries(ITEMS.map((key) => [key, 0]));
    shelter.delivered_quantity[item] = (shelter.delivered_quantity[item] ?? 0) + actual[item];
  }
  delivery.received_items = actual;
  delivery.damaged_items = damaged;
  delivery.missing_items = missing;
  delivery.receipt_reason = normalize(input.reason) || null;
  delete delivery.receipt_otp_hash;
  delivery.received_at = now();
  delivery.status = 'RECEIVED';
  delivery.updated_at = delivery.received_at;
  audit(state, identity, 'SHELTER_RECEIPT_CONFIRMED', deliveryId, { old_value: delivery.picked_items, new_value: actual, exception: hasException });
  const request = find(state.relief_requests, 'request_id', delivery.request_id, 'Relief request');
  for (const item of ITEMS) {
    request.delivered_quantity[item] += actual[item];
    request.allocated_needs[item] = Math.max(0, request.allocated_needs[item] - (delivery.items?.[item] ?? 0));
  }
  if (hasException) {
    const issue = { issue_id: id('ISSUE'), type: 'DELIVERY_EXCEPTION', severity: 'HIGH', status: 'OPEN', target_id: deliveryId, title: `Quantity exception for ${deliveryId}`, reason: normalize(input.reason), created_at: now(), region_id: identity.regionId, organization_id: identity.organizationId };
    state.issues ??= []; state.issues.push(issue);
    notifyCoordinators(state, identity, 'DELIVERY_EXCEPTION', issue.title, issue.reason, 'HIGH', deliveryId);
  }
  notifyCoordinators(state, identity, 'SUPPLIES_RECEIVED', 'Shelter confirmed supply receipt', deliveryId, hasException ? 'HIGH' : 'NORMAL', deliveryId);
  return { delivery, issue: hasException ? state.issues.at(-1) : null };
}

export function verifyReceivedDelivery(state, deliveryId, input, identity) {
  requireRole(identity, ['COORDINATOR']);
  const delivery = find(state.deliveries, 'delivery_id', deliveryId, 'Delivery');
  ensureScope(delivery, identity);
  if (delivery.status !== 'RECEIVED') throw new ApiError(409, 'Only a shelter-confirmed delivery can be closed.', 'RECEIPT_REQUIRED');
  if (state.issues?.some((issue) => issue.target_id === deliveryId && issue.status !== 'RESOLVED')) throw new ApiError(409, 'Resolve delivery exceptions before closing this operation.', 'OPEN_DELIVERY_EXCEPTION');
  const reason = normalize(input.reason);
  delivery.status = 'COMPLETED';
  delivery.verified_by = identity.actorId;
  delivery.verified_at = now();
  delivery.verification_reason = reason || null;
  delivery.updated_at = delivery.verified_at;
  const request = find(state.relief_requests, 'request_id', delivery.request_id, 'Relief request');
  request.status = ITEMS.every((item) => request.delivered_quantity[item] >= request.approved_needs[item]) ? 'COMPLETED' : 'APPROVED';
  request.updated_at = now();
  audit(state, identity, 'DELIVERY_VERIFIED', deliveryId, { reason, new_value: delivery.received_items });
  const volunteer = state.volunteers.find((item) => item.volunteer_id === delivery.volunteer_id);
  if (volunteer) notify(state, identity, 'VOLUNTEER', volunteer.email, 'DELIVERY_VERIFIED', 'Delivery verified', `${deliveryId} has been verified by the Coordinator.`, 'NORMAL', deliveryId);
  return { delivery, request };
}

export function scopedRequests(state, identity) {
  const requests = (state.relief_requests ?? []).filter((request) => request.region_id === identity.regionId && request.organization_id === identity.organizationId);
  if (identity.role === 'COORDINATOR') return requests.map((request) => {
    if (!['SUBMITTED', 'UNDER_REVIEW', 'INFO_REQUIRED'].includes(request.status)) return request;
    const recommendation = currentRecommendation(request);
    return { ...request, priority: recommendation.priority, recommended_priority: recommendation.priority, priority_score: recommendation.score, priority_factors: recommendation.factors };
  }).sort((a, b) => PRIORITIES.indexOf(a.priority) - PRIORITIES.indexOf(b.priority) || a.created_at.localeCompare(b.created_at));
  if (identity.role === 'NGO') return requests.filter((request) => request.requester_email === identity.email);
  return [];
}

export function scopedNotifications(state, identity) {
  return (state.notifications ?? []).filter((notification) => notification.region_id === identity.regionId && notification.organization_id === identity.organizationId && notification.recipient_role === identity.role && (!notification.recipient_email || notification.recipient_email === identity.email)).map((notification) => ({ ...notification, read: (notification.read_by ?? []).includes(identity.actorId) })).sort((a, b) => b.created_at.localeCompare(a.created_at));
}
export function refreshOperationalAlerts(state, identity) {
  requireRole(identity, ['COORDINATOR']);
  for (const delivery of state.deliveries) {
    if (delivery.region_id !== identity.regionId || delivery.organization_id !== identity.organizationId) continue;
    const assignmentLate = delivery.status === 'ASSIGNED' && Date.parse(delivery.assignment_deadline) < Date.now();
    const deliveryLate = ['ACCEPTED', 'PICKUP_CONFIRMED', 'IN_TRANSIT', 'RECEIPT_PENDING'].includes(delivery.status) && Date.parse(delivery.delivery_deadline) < Date.now();
    if (!assignmentLate && !deliveryLate) continue;
    const type = assignmentLate ? 'ASSIGNMENT_OVERDUE' : 'DELIVERY_DELAYED';
    const deadline = assignmentLate ? delivery.assignment_deadline : delivery.delivery_deadline;
    notify(state, identity, 'COORDINATOR', null, type, assignmentLate ? 'Volunteer acceptance overdue' : 'Delivery delayed', delivery.delivery_id, 'HIGH', delivery.delivery_id, `${type}:${delivery.delivery_id}:${deadline}`);
  }
}

export function markNotificationRead(state, notificationId, identity) {
  const notification = find(state.notifications, 'notification_id', notificationId, 'Notification');
  if (notification.region_id !== identity.regionId || notification.organization_id !== identity.organizationId || notification.recipient_role !== identity.role || (notification.recipient_email && notification.recipient_email !== identity.email)) throw new ApiError(404, 'Notification not found.', 'NOT_FOUND');
  notification.read_by ??= [];
  if (!notification.read_by.includes(identity.actorId)) notification.read_by.push(identity.actorId);
  return { ...notification, read: true };
}

export function markAllNotificationsRead(state, identity) {
  for (const notification of scopedNotifications(state, identity)) if (!notification.read) markNotificationRead(state, notification.notification_id, identity);
  return scopedNotifications(state, identity);
}
