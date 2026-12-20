import { randomUUID } from 'node:crypto';

const ALLOWED_URGENCY = new Set(['HIGH', 'MEDIUM', 'LOW']);
const ALLOWED_DELIVERY_STATUSES = new Set(['CLAIMED', 'IN_TRANSIT', 'DELIVERED', 'NEEDS_REROUTE']);

export class ApiError extends Error {
  constructor(statusCode, message, code = 'REQUEST_FAILED') {
    super(message);
    this.name = 'ApiError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

function quantity(value, field) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new ApiError(400, `${field} must be a non-negative whole number.`, 'INVALID_QUANTITY');
  }
  return parsed;
}

function findById(items, field, id, label) {
  const item = items.find((entry) => entry[field] === id);
  if (!item) throw new ApiError(404, `${label} '${id}' was not found.`, 'NOT_FOUND');
  return item;
}

function totalItems(items) {
  return items.blankets + items.jackets;
}

export function createSeedState(seed) {
  return structuredClone(seed);
}

export function getDashboard(state) {
  const urgencyRank = { HIGH: 0, MEDIUM: 1, LOW: 2 };
  return {
    collection_points: [...state.collection_points].sort((a, b) => a.point_id.localeCompare(b.point_id)),
    shelters: [...state.shelters].sort((a, b) => urgencyRank[a.urgency] - urgencyRank[b.urgency]),
    deliveries: [...state.deliveries].sort((a, b) => b.created_at.localeCompare(a.created_at)),
  };
}

export function claimDelivery(state, input, options = {}) {
  const now = (options.now ?? (() => new Date()))().toISOString();
  const deliveryId = options.idGenerator ? options.idGenerator() : `DLV_${randomUUID()}`;
  const pointId = String(input.point_id ?? '').trim();
  const shelterId = String(input.shelter_id ?? '').trim();
  const volunteerName = String(input.volunteer_name ?? '').trim();
  const blankets = quantity(input.blankets, 'blankets');
  const jackets = quantity(input.jackets, 'jackets');
  const requestId = String(input.request_id ?? '').trim();

  if (!pointId || !shelterId || !volunteerName) {
    throw new ApiError(400, 'point_id, shelter_id and volunteer_name are required.', 'MISSING_FIELDS');
  }
  if (totalItems({ blankets, jackets }) === 0) {
    throw new ApiError(400, 'A delivery must contain at least one blanket or jacket.', 'EMPTY_DELIVERY');
  }
  if (!requestId || requestId.length > 128) {
    throw new ApiError(400, 'A request_id is required and must be at most 128 characters.', 'INVALID_REQUEST_ID');
  }

  // Idempotency: a retried HTTP request must not deduct stock twice.
  const previous = state.deliveries.find((delivery) => delivery.request_id === requestId);
  if (previous) return { delivery_id: previous.delivery_id, delivery: previous, duplicate: true };

  const point = findById(state.collection_points, 'point_id', pointId, 'Collection point');
  const shelter = findById(state.shelters, 'shelter_id', shelterId, 'Shelter');

  if (point.inventory.blankets < blankets || point.inventory.jackets < jackets) {
    throw new ApiError(409, 'Not enough stock at this collection point. Refresh inventory and try again.', 'INSUFFICIENT_STOCK');
  }
  if (shelter.needs.blankets < blankets || shelter.needs.jackets < jackets) {
    throw new ApiError(409, 'The shelter no longer needs that quantity. Refresh shelter needs and try again.', 'NEEDS_CHANGED');
  }

  // All changes happen inside the caller's serialized mutation block and are saved together.
  point.inventory.blankets -= blankets;
  point.inventory.jackets -= jackets;
  point.updated_at = now;
  shelter.needs.blankets -= blankets;
  shelter.needs.jackets -= jackets;
  shelter.remaining_needs ??= { ...shelter.needs, blankets: shelter.needs.blankets + blankets, jackets: shelter.needs.jackets + jackets };
  shelter.remaining_needs.blankets -= blankets;
  shelter.remaining_needs.jackets -= jackets;
  shelter.updated_at = now;

  const delivery = {
    delivery_id: deliveryId,
    request_id: requestId,
    point_id: pointId,
    shelter_id: shelterId,
    volunteer_name: volunteerName,
    items: { blankets, jackets },
    status: 'CLAIMED',
    reroute_note: null,
    created_at: now,
    updated_at: now,
  };
  state.deliveries.push(delivery);
  if (options.actorId) audit(state, options, 'DELIVERY_CLAIMED', deliveryId, { volunteer_id: delivery.volunteer_id ?? null, point_id: pointId, shelter_id: shelterId, items: delivery.items });
  return { delivery_id: deliveryId, delivery, duplicate: false };
}

export function updateDeliveryStatus(state, deliveryId, nextStatus, options = {}) {
  const now = (options.now ?? (() => new Date()))().toISOString();
  if (!ALLOWED_DELIVERY_STATUSES.has(nextStatus)) {
    throw new ApiError(400, 'Unsupported delivery status.', 'INVALID_STATUS');
  }
  const delivery = findById(state.deliveries, 'delivery_id', deliveryId, 'Delivery');
  const transitions = {
    CLAIMED: new Set(['IN_TRANSIT']),
    IN_TRANSIT: new Set(['DELIVERED']),
    NEEDS_REROUTE: new Set(),
    DELIVERED: new Set(),
  };
  if (!transitions[delivery.status]?.has(nextStatus)) {
    throw new ApiError(409, `Cannot change delivery from ${delivery.status} to ${nextStatus}.`, 'INVALID_STATUS_TRANSITION');
  }
  if (nextStatus === 'DELIVERED') {
    const receiver = String(options.receiver_name ?? '').trim();
    const evidence = String(options.evidence_ref ?? '').trim();
    if (!receiver && !evidence) throw new ApiError(400, 'Receiver confirmation or an evidence reference is required before marking delivered.', 'DELIVERY_EVIDENCE_REQUIRED');
    if (receiver) delivery.receiver_name = receiver;
    if (evidence) delivery.evidence_ref = evidence;
  }
  delivery.status = nextStatus;
  delivery.updated_at = now;
  if (nextStatus === 'DELIVERED') {
    delivery.delivered_at = now;
    const shelter = findById(state.shelters, 'shelter_id', delivery.shelter_id, 'Shelter');
    shelter.delivered_quantity ??= { blankets: 0, jackets: 0 };
    shelter.delivered_quantity.blankets += delivery.items.blankets;
    shelter.delivered_quantity.jackets += delivery.items.jackets;
  }
  if (options.actorId) audit(state, options, `DELIVERY_${nextStatus}`, deliveryId, { reason: options.reason ?? null, receiver_name: delivery.receiver_name ?? null, evidence_ref: delivery.evidence_ref ?? null });
  return delivery;
}

export function updateShelterNeeds(state, shelterId, input, options = {}) {
  const now = (options.now ?? (() => new Date()))().toISOString();
  const blankets = quantity(input.blankets, 'blankets');
  const jackets = quantity(input.jackets, 'jackets');
  const shelter = findById(state.shelters, 'shelter_id', shelterId, 'Shelter');
  const oldReportedNeeds = shelter.reported_needs ?? { ...shelter.needs };
  shelter.reported_needs = { blankets, jackets };
  shelter.approved_needs = { blankets, jackets };
  shelter.needs = { blankets, jackets };
  shelter.remaining_needs = { blankets, jackets };
  shelter.updated_at = now;

  const rerouted = [];
  if (blankets === 0 && jackets === 0) {
    for (const delivery of state.deliveries) {
      if (delivery.shelter_id === shelterId && ['CLAIMED', 'IN_TRANSIT'].includes(delivery.status)) {
        delivery.status = 'NEEDS_REROUTE';
        delivery.reroute_note = 'Shelter no longer requires this bundle. Reassign it to another shelter before delivery.';
        delivery.updated_at = now;
        rerouted.push(delivery.delivery_id);
      }
    }
  }
  if (options.actorId) audit(state, options, 'SHELTER_NEEDS_UPDATED', shelterId, { old_value: oldReportedNeeds, new_value: { blankets, jackets } });
  return { shelter, rerouted };
}

export function overrideShelterNeeds(state, shelterId, input, options = {}) {
  const blankets = quantity(input.blankets, 'blankets');
  const jackets = quantity(input.jackets, 'jackets');
  const reason = String(input.reason ?? '').trim();
  if (!reason || reason.length > 500) throw new ApiError(400, 'A reason of at most 500 characters is required.', 'REASON_REQUIRED');
  const shelter = findById(state.shelters, 'shelter_id', shelterId, 'Shelter');
  shelter.reported_needs ??= { ...shelter.needs };
  const oldValue = { ...shelter.needs };
  shelter.approved_needs = { blankets, jackets };
  shelter.needs = { blankets, jackets };
  shelter.remaining_needs = { blankets, jackets };
  shelter.updated_at = (options.now ?? (() => new Date()))().toISOString();
  const entry = audit(state, options, 'SHELTER_NEEDS_OVERRIDDEN', shelterId, { old_value: oldValue, new_value: { blankets, jackets }, reported_needs: shelter.reported_needs, reason });
  return { shelter, audit: entry };
}

export function rerouteDelivery(state, deliveryId, input, options = {}) {
  const now = (options.now ?? (() => new Date()))().toISOString();
  const newShelterId = String(input.shelter_id ?? '').trim();
  if (!newShelterId) throw new ApiError(400, 'shelter_id is required.', 'MISSING_FIELDS');
  const delivery = findById(state.deliveries, 'delivery_id', deliveryId, 'Delivery');
  if (delivery.status !== 'NEEDS_REROUTE') {
    throw new ApiError(409, 'Only deliveries marked NEEDS_REROUTE can be reassigned.', 'INVALID_STATUS_TRANSITION');
  }
  if (delivery.shelter_id === newShelterId) {
    throw new ApiError(400, 'Choose a different shelter for rerouting.', 'SAME_SHELTER');
  }
  const shelter = findById(state.shelters, 'shelter_id', newShelterId, 'Shelter');
  if (shelter.needs.blankets < delivery.items.blankets || shelter.needs.jackets < delivery.items.jackets) {
    throw new ApiError(409, 'The new shelter does not have enough unmet need for this bundle.', 'NEEDS_CHANGED');
  }
  shelter.needs.blankets -= delivery.items.blankets;
  shelter.needs.jackets -= delivery.items.jackets;
  shelter.remaining_needs ??= { ...shelter.needs, blankets: shelter.needs.blankets + delivery.items.blankets, jackets: shelter.needs.jackets + delivery.items.jackets };
  shelter.remaining_needs.blankets -= delivery.items.blankets;
  shelter.remaining_needs.jackets -= delivery.items.jackets;
  shelter.updated_at = now;
  const oldShelterId = delivery.shelter_id;
  delivery.shelter_id = newShelterId;
  delivery.status = 'CLAIMED';
  delivery.reroute_note = null;
  delivery.updated_at = now;
  delivery.rerouted_at = now;
  if (options.actorId) audit(state, options, 'DELIVERY_REROUTED', deliveryId, { old_value: oldShelterId, new_value: newShelterId, reason: String(input.reason ?? 'Shelter needs changed') });
  return delivery;
}

export function addInventory(state, pointId, input, options = {}) {
  const now = (options.now ?? (() => new Date()))().toISOString();
  const blankets = quantity(input.blankets ?? 0, 'blankets');
  const jackets = quantity(input.jackets ?? 0, 'jackets');
  const caps = quantity(input.caps ?? 0, 'caps');
  if (blankets + jackets + caps === 0) {
    throw new ApiError(400, 'Add at least one item to inventory.', 'EMPTY_INVENTORY_UPDATE');
  }
  const point = findById(state.collection_points, 'point_id', pointId, 'Collection point');
  const oldValue = { ...point.inventory };
  point.inventory.blankets += blankets;
  point.inventory.jackets += jackets;
  point.inventory.caps += caps;
  point.updated_at = now;
  if (options.actorId) audit(state, options, 'INVENTORY_INTAKE', pointId, { old_value: oldValue, new_value: { ...point.inventory }, reason: String(input.reason ?? 'Registered donated stock'), evidence: input.evidence ?? null });
  return point;
}

function audit(state, options, action, targetId, details) {
  const now = (options.now ?? (() => new Date()))().toISOString();
  const entry = {
    event_id: options.idGenerator ? options.idGenerator() : `AUDIT_${randomUUID()}`,
    actor_id: String(options.actorId ?? 'local-demo'),
    actor_name: String(options.actorName ?? options.actorId ?? 'Local demo user'),
    actor_role: String(options.actorRole ?? 'COORDINATOR'),
    ...(options.regionId ? { region_id: options.regionId, organization_id: options.organizationId } : {}),
    action,
    target_id: targetId,
    timestamp: now,
    ...details,
  };
  state.audit_logs ??= [];
  state.audit_logs.push(entry);
  return entry;
}

export function adjustInventory(state, pointId, input, options = {}) {
  const item = String(input.item ?? '').trim();
  const delta = Number(input.delta);
  const reason = String(input.reason ?? '').trim();
  if (!['blankets', 'jackets', 'caps'].includes(item)) throw new ApiError(400, 'item must be blankets, jackets or caps.', 'INVALID_ITEM');
  if (!Number.isSafeInteger(delta) || delta === 0) throw new ApiError(400, 'delta must be a non-zero whole number.', 'INVALID_QUANTITY');
  if (!reason || reason.length > 500) throw new ApiError(400, 'A reason of at most 500 characters is required.', 'REASON_REQUIRED');
  const point = findById(state.collection_points, 'point_id', pointId, 'Collection point');
  const oldValue = point.inventory[item];
  const newValue = oldValue + delta;
  if (!Number.isSafeInteger(newValue) || newValue < 0) throw new ApiError(409, 'Adjustment would make stock negative or exceed the safe integer limit.', 'INVALID_STOCK_ADJUSTMENT');
  point.inventory[item] = newValue;
  point.updated_at = (options.now ?? (() => new Date()))().toISOString();
  const entry = audit(state, options, 'INVENTORY_ADJUSTMENT', pointId, {
    item, delta, old_value: oldValue, new_value: newValue, reason,
    evidence: String(input.evidence ?? '').trim() || null,
  });
  return { collection_point: point, audit: entry };
}

export function transferInventory(state, input, options = {}) {
  const fromId = String(input.from_point_id ?? '').trim();
  const toId = String(input.to_point_id ?? '').trim();
  const item = String(input.item ?? '').trim();
  const amount = Number(input.quantity);
  const reason = String(input.reason ?? '').trim();
  if (!fromId || !toId || fromId === toId || !['blankets', 'jackets', 'caps'].includes(item)) throw new ApiError(400, 'Choose two different centres and a valid item.', 'INVALID_TRANSFER');
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new ApiError(400, 'quantity must be a positive whole number.', 'INVALID_QUANTITY');
  if (!reason || reason.length > 500) throw new ApiError(400, 'A reason of at most 500 characters is required.', 'REASON_REQUIRED');
  const from = findById(state.collection_points, 'point_id', fromId, 'Source collection point');
  const to = findById(state.collection_points, 'point_id', toId, 'Destination collection point');
  if (from.inventory[item] < amount) throw new ApiError(409, 'Source centre does not have enough stock.', 'INSUFFICIENT_STOCK');
  const oldFrom = from.inventory[item];
  const oldTo = to.inventory[item];
  from.inventory[item] -= amount;
  to.inventory[item] += amount;
  const now = (options.now ?? (() => new Date()))().toISOString();
  from.updated_at = now;
  to.updated_at = now;
  const entry = audit(state, options, 'INVENTORY_TRANSFER', `${fromId}->${toId}`, { item, quantity: amount, old_value: { [fromId]: oldFrom, [toId]: oldTo }, new_value: { [fromId]: from.inventory[item], [toId]: to.inventory[item] }, reason });
  return { from, to, audit: entry };
}

export function setShelterPriority(state, shelterId, input, options = {}) {
  const priority = String(input.priority ?? '').toUpperCase();
  const reason = String(input.reason ?? '').trim();
  if (!ALLOWED_URGENCY.has(priority)) throw new ApiError(400, 'priority must be HIGH, MEDIUM or LOW.', 'INVALID_PRIORITY');
  if (!reason || reason.length > 500) throw new ApiError(400, 'A reason of at most 500 characters is required.', 'REASON_REQUIRED');
  const shelter = findById(state.shelters, 'shelter_id', shelterId, 'Shelter');
  const previous = shelter.urgency;
  shelter.urgency = priority;
  shelter.updated_at = (options.now ?? (() => new Date()))().toISOString();
  const entry = audit(state, options, 'SHELTER_PRIORITY_CHANGED', shelterId, { old_value: previous, new_value: priority, reason });
  return { shelter, audit: entry };
}

export function assignDelivery(state, deliveryId, input, options = {}) {
  const volunteerId = String(input.volunteer_id ?? '').trim();
  if (!volunteerId) throw new ApiError(400, 'volunteer_id is required.', 'MISSING_FIELDS');
  const delivery = findById(state.deliveries, 'delivery_id', deliveryId, 'Delivery');
  if (delivery.status !== 'CLAIMED') throw new ApiError(409, 'Only a delivery that has not left the collection point can be assigned.', 'INVALID_STATUS_TRANSITION');
  const volunteer = findById(state.volunteers ?? [], 'volunteer_id', volunteerId, 'Volunteer');
  if (volunteer.suspended) throw new ApiError(409, 'This volunteer is not eligible for dispatch.', 'VOLUNTEER_SUSPENDED');
  const workload = state.deliveries.filter((item) => item.volunteer_id === volunteerId && ['CLAIMED', 'IN_TRANSIT'].includes(item.status)).length;
  if (workload >= (volunteer.max_active_deliveries ?? 3) && delivery.volunteer_id !== volunteerId) {
    throw new ApiError(409, 'This volunteer has reached the active delivery limit.', 'VOLUNTEER_AT_CAPACITY');
  }
  const oldVolunteerId = delivery.volunteer_id ?? null;
  delivery.volunteer_id = volunteerId;
  delivery.volunteer_name = volunteer.name;
  delivery.updated_at = (options.now ?? (() => new Date()))().toISOString();
  const entry = audit(state, options, 'DELIVERY_ASSIGNED', deliveryId, { old_value: oldVolunteerId, new_value: volunteerId, reason: String(input.reason ?? 'Coordinator assignment').trim() });
  return { delivery, audit: entry };
}

export function setVolunteerSuspension(state, volunteerId, input, options = {}) {
  const suspended = input.suspended;
  const reason = String(input.reason ?? '').trim();
  if (typeof suspended !== 'boolean') throw new ApiError(400, 'suspended must be true or false.', 'INVALID_STATUS');
  if (!reason || reason.length > 500) throw new ApiError(400, 'A reason of at most 500 characters is required.', 'REASON_REQUIRED');
  const volunteer = findById(state.volunteers ?? [], 'volunteer_id', volunteerId, 'Volunteer');
  const oldValue = volunteer.suspended;
  volunteer.suspended = suspended;
  volunteer.updated_at = (options.now ?? (() => new Date()))().toISOString();
  const entry = audit(state, options, suspended ? 'VOLUNTEER_SUSPENDED' : 'VOLUNTEER_REINSTATED', volunteerId, { old_value: oldValue, new_value: suspended, reason });
  return { volunteer, audit: entry };
}

export function cancelDelivery(state, deliveryId, input, options = {}) {
  const reason = String(input.reason ?? '').trim();
  if (!reason) throw new ApiError(400, 'A cancellation reason is required.', 'REASON_REQUIRED');
  const delivery = findById(state.deliveries, 'delivery_id', deliveryId, 'Delivery');
  if (delivery.status !== 'CLAIMED') throw new ApiError(409, 'Only a pending delivery can be cancelled. Dispatched stock requires physical reconciliation.', 'INVALID_STATUS_TRANSITION');
  const point = findById(state.collection_points, 'point_id', delivery.point_id, 'Collection point');
  const shelter = findById(state.shelters, 'shelter_id', delivery.shelter_id, 'Shelter');
  point.inventory.blankets += delivery.items.blankets;
  point.inventory.jackets += delivery.items.jackets;
  point.updated_at = (options.now ?? (() => new Date()))().toISOString();
  shelter.needs.blankets += delivery.items.blankets;
  shelter.needs.jackets += delivery.items.jackets;
  if (shelter.remaining_needs) {
    shelter.remaining_needs.blankets += delivery.items.blankets;
    shelter.remaining_needs.jackets += delivery.items.jackets;
  } else {
    shelter.remaining_needs = { ...shelter.needs };
  }
  shelter.updated_at = (options.now ?? (() => new Date()))().toISOString();
  delivery.status = 'CANCELLED';
  delivery.cancel_reason = reason;
  delivery.updated_at = (options.now ?? (() => new Date()))().toISOString();
  const entry = audit(state, options, 'DELIVERY_CANCELLED', deliveryId, { reason, stock_returned: true });
  return { delivery, audit: entry };
}

export function resolveIssue(state, issueId, input, options = {}) {
  const reason = String(input.reason ?? '').trim();
  if (!reason) throw new ApiError(400, 'A resolution note is required.', 'REASON_REQUIRED');
  const issue = findById(state.issues ?? [], 'issue_id', issueId, 'Issue');
  if (issue.status === 'RESOLVED') throw new ApiError(409, 'This issue is already resolved.', 'ISSUE_ALREADY_RESOLVED');
  issue.status = 'RESOLVED';
  issue.resolution = reason;
  issue.resolved_at = (options.now ?? (() => new Date()))().toISOString();
  const entry = audit(state, options, 'ISSUE_RESOLVED', issueId, { reason });
  return { issue, audit: entry };
}

export function reportDeliveryException(state, deliveryId, input, options = {}) {
  const reason = String(input.reason ?? '').trim();
  if (!reason || reason.length > 500) throw new ApiError(400, 'An exception description of at most 500 characters is required.', 'REASON_REQUIRED');
  const delivery = findById(state.deliveries, 'delivery_id', deliveryId, 'Delivery');
  const issueId = options.idGenerator ? options.idGenerator() : `ISSUE_${randomUUID()}`;
  const issue = {
    issue_id: issueId,
    type: 'DELIVERY_EXCEPTION',
    severity: String(input.severity ?? 'HIGH').toUpperCase(),
    status: 'OPEN',
    target_id: delivery.delivery_id,
    title: `Exception reported for ${deliveryId}`,
    reason,
    evidence: String(input.evidence ?? '').trim() || null,
    created_at: (options.now ?? (() => new Date()))().toISOString(),
  };
  if (!['HIGH', 'MEDIUM', 'LOW'].includes(issue.severity)) throw new ApiError(400, 'severity must be HIGH, MEDIUM or LOW.', 'INVALID_PRIORITY');
  state.issues ??= [];
  state.issues.push(issue);
  const entry = audit(state, options, 'DELIVERY_EXCEPTION_REPORTED', deliveryId, { issue_id: issueId, reason, evidence: issue.evidence });
  return { issue, audit: entry };
}

export function coordinatorIssues(state) {
  const issues = [...(state.issues ?? [])];
  for (const point of state.collection_points) {
    const total = Object.values(point.inventory).filter(Number.isFinite).reduce((sum, quantity) => sum + quantity, 0);
    if (total === 0) issues.push({ issue_id: `AUTO_STOCK_${point.point_id}`, type: 'OUT_OF_STOCK', severity: 'HIGH', status: 'OPEN', target_id: point.point_id, title: `${point.name} is out of stock`, created_at: point.updated_at, automatic: true });
    else if (total < 25) issues.push({ issue_id: `AUTO_STOCK_${point.point_id}`, type: 'LOW_STOCK', severity: 'MEDIUM', status: 'OPEN', target_id: point.point_id, title: `${point.name} has low stock`, created_at: point.updated_at, automatic: true });
  }
  for (const delivery of state.deliveries.filter((item) => item.status === 'NEEDS_REROUTE')) {
    issues.push({ issue_id: `AUTO_DELIVERY_${delivery.delivery_id}`, type: 'REROUTE_REQUIRED', severity: 'HIGH', status: 'OPEN', target_id: delivery.delivery_id, title: `Delivery ${delivery.delivery_id} needs reassignment`, created_at: delivery.updated_at, automatic: true });
  }
  return issues.sort((a, b) => (a.status === 'RESOLVED') - (b.status === 'RESOLVED') || a.created_at.localeCompare(b.created_at));
}

export function getCoordinatorSummary(state) {
  const issues = coordinatorIssues(state);
  const openNeeds = state.shelters.reduce((sum, shelter) => sum + shelter.needs.blankets + shelter.needs.jackets, 0);
  return {
    collection_points: state.collection_points,
    shelters: state.shelters,
    deliveries: state.deliveries,
    volunteers: state.volunteers ?? [],
    issues,
    metrics: {
      total_stock: state.collection_points.reduce((sum, point) => sum + Object.values(point.inventory).filter(Number.isFinite).reduce((total, quantity) => total + quantity, 0), 0),
      open_needs: openNeeds,
      active_deliveries: state.deliveries.filter((delivery) => ['CLAIMED', 'ALLOCATED', 'ASSIGNED', 'ACCEPTED', 'PICKUP_CONFIRMED', 'IN_TRANSIT', 'RECEIPT_PENDING', 'RECEIVED', 'NEEDS_REROUTE'].includes(delivery.status)).length,
      unresolved_issues: issues.filter((issue) => issue.status !== 'RESOLVED').length,
    },
  };
}

export function validateSeed(state) {
  if (!Array.isArray(state.collection_points) || !Array.isArray(state.shelters) || !Array.isArray(state.deliveries)) {
    throw new Error('Invalid database file: collection_points, shelters and deliveries must be arrays.');
  }
  for (const point of state.collection_points) {
    if (!point.point_id || !point.inventory || !['blankets', 'jackets', 'caps'].every((key) => Number.isSafeInteger(point.inventory[key]) && point.inventory[key] >= 0)) {
      throw new Error(`Invalid collection point record: ${point.point_id ?? 'missing ID'}`);
    }
  }
  for (const shelter of state.shelters) {
    if (!shelter.shelter_id || !shelter.needs || !['blankets', 'jackets'].every((key) => Number.isSafeInteger(shelter.needs[key]) && shelter.needs[key] >= 0) || !ALLOWED_URGENCY.has(shelter.urgency)) {
      throw new Error(`Invalid shelter record: ${shelter.shelter_id ?? 'missing ID'}`);
    }
  }
  if (state.volunteers !== undefined && !Array.isArray(state.volunteers)) throw new Error('Invalid database file: volunteers must be an array.');
  if (state.audit_logs !== undefined && !Array.isArray(state.audit_logs)) throw new Error('Invalid database file: audit_logs must be an array.');
  if (state.issues !== undefined && !Array.isArray(state.issues)) throw new Error('Invalid database file: issues must be an array.');
  return state;
}
