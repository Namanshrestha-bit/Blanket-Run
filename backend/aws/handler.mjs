import { randomUUID } from 'node:crypto';
import { ApiError } from './core.mjs';
import * as workflow from './workflow.mjs';
import { runWorkflow } from './workflow-store.mjs';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  ScanCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb';

const client = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});
const TABLE_NAME = process.env.TABLE_NAME;
const URGENCY_RANK = { HIGH: 0, MEDIUM: 1, LOW: 2 };

class HttpError extends Error {
  constructor(statusCode, message, code = 'REQUEST_FAILED') {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

const json = (statusCode, body) => ({
  statusCode,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  body: JSON.stringify(body),
});

function readBody(event) {
  if (!event.body) return {};
  let body;
  try {
    body = JSON.parse(event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body);
  } catch {
    throw new HttpError(400, 'Request body must contain valid JSON.', 'INVALID_JSON');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Request body must be a JSON object.', 'INVALID_BODY');
  return body;
}

function nonNegativeInt(value, field) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new HttpError(400, `${field} must be a non-negative whole number.`, 'INVALID_QUANTITY');
  }
  return parsed;
}

function rolesFor(event) {
  const claims = event.requestContext?.authorizer?.jwt?.claims ?? {};
  const raw = claims['cognito:groups'];
  let roles = [];
  if (Array.isArray(raw)) roles = raw;
  else if (typeof raw === 'string') {
    try { roles = JSON.parse(raw); } catch { roles = raw.split(',').map((x) => x.trim()); }
  }
  return roles;
}
function requireRole(event, allowedRoles) {
  const roles = rolesFor(event);
  if (!allowedRoles.some((role) => roles.includes(role))) {
    throw new HttpError(403, `This action requires one of these roles: ${allowedRoles.join(', ')}.`, 'FORBIDDEN_ROLE');
  }
}

function claimsFor(event) { return event.requestContext?.authorizer?.jwt?.claims ?? {}; }
function requireApplicationRole(event) {
  requireRole(event, ['NGO', 'DISTRIBUTOR', 'VOLUNTEER', 'COORDINATOR']);
  const claims = claimsFor(event);
  const regionId = String(claims['custom:region_id'] ?? claims.region_id ?? '').trim();
  const organizationId = String(claims['custom:organization_id'] ?? claims.organization_id ?? '').trim();
  if (!regionId || !organizationId) throw new HttpError(403, 'Your account is not assigned to an operational region and organization.', 'OPERATIONAL_SCOPE_REQUIRED');
  const actorRole = ['NGO', 'DISTRIBUTOR', 'VOLUNTEER', 'COORDINATOR'].find((role) => rolesFor(event).includes(role)) ?? 'UNKNOWN';
  return { actorId: claims.sub ?? claims.username ?? 'unknown', email: String(claims.email ?? '').toLowerCase(), actorName: claims.name ?? claims.email ?? 'Volunteer', actorRole, regionId, organizationId };
}
function requireCoordinator(event) {
  const identity = requireApplicationRole(event);
  requireRole(event, ['COORDINATOR']);
  return identity;
}
function auditItem(identity, action, targetId, details = {}) {
  const timestamp = new Date().toISOString();
  const eventId = `AUDIT_${randomUUID()}`;
  return { pk: `AUDIT#${eventId}`, sk: 'EVENT', entity_type: 'AUDIT_LOG', event_id: eventId, actor_id: identity.actorId, actor_name: identity.actorName ?? identity.email ?? identity.actorId, actor_role: identity.actorRole ?? 'COORDINATOR', action, target_id: targetId, timestamp, region_id: identity.regionId, organization_id: identity.organizationId, ...details };
}
function publicRecord(item) {
  if (!item) return item;
  const { pk: _pk, sk: _sk, entity_type: _type, GSI1PK: _gsiPk, GSI1SK: _gsiSk, receipt_otp_hash: _otpHash, ...record } = item;
  return record;
}
function ensureRegion(item, identity) {
  if (!item || item.region_id !== identity.regionId || item.organization_id !== identity.organizationId) throw new HttpError(404, 'Record not found in your assigned region and organization.', 'NOT_FOUND');
}

async function getItem(pk, sk = 'PROFILE') {
  const result = await client.send(new GetCommand({
    TableName: TABLE_NAME,
    Key: { pk, sk },
    ConsistentRead: true,
  }));
  return result.Item ?? null;
}

async function scanAll() {
  const items = [];
  let ExclusiveStartKey;
  do {
    const page = await client.send(new ScanCommand({ TableName: TABLE_NAME, ExclusiveStartKey, ConsistentRead: true }));
    items.push(...(page.Items ?? []));
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return items;
}

async function getDashboard(identity) {
  const items = await scanAll();
  let collectionPoints = items
    .filter((x) => x.entity_type === 'COLLECTION_POINT' && x.region_id === identity.regionId && x.organization_id === identity.organizationId)
    .map(publicRecord)
    .sort((a, b) => a.point_id.localeCompare(b.point_id));
  let shelters = items
    .filter((x) => x.entity_type === 'SHELTER' && x.region_id === identity.regionId && x.organization_id === identity.organizationId)
    .map(publicRecord)
    .sort((a, b) => URGENCY_RANK[a.urgency] - URGENCY_RANK[b.urgency]);
  let deliveries = items
    .filter((x) => x.entity_type === 'DELIVERY' && x.region_id === identity.regionId && x.organization_id === identity.organizationId)
    .map(publicRecord)
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
  if (identity.actorRole === 'NGO') {
    shelters = shelters.filter((item) => item.owner_emails?.includes(identity.email));
    collectionPoints = [];
    deliveries = deliveries.filter((item) => shelters.some((shelter) => shelter.shelter_id === item.shelter_id));
  } else if (identity.actorRole === 'DISTRIBUTOR') {
    collectionPoints = collectionPoints.filter((item) => item.assigned_emails?.includes(identity.email));
    shelters = [];
    deliveries = deliveries.filter((item) => collectionPoints.some((point) => point.point_id === item.point_id));
  } else if (identity.actorRole === 'VOLUNTEER') {
    const volunteer = items.find((item) => item.entity_type === 'VOLUNTEER' && item.region_id === identity.regionId && item.organization_id === identity.organizationId && String(item.email ?? '').toLowerCase() === identity.email);
    deliveries = deliveries.filter((item) => volunteer && item.volunteer_id === volunteer.volunteer_id);
    collectionPoints = collectionPoints.filter((item) => deliveries.some((delivery) => delivery.point_id === item.point_id)).map(({ inventory: _inventory, assigned_emails: _emails, ...point }) => point);
    shelters = shelters.filter((item) => deliveries.some((delivery) => delivery.shelter_id === item.shelter_id)).map(({ needs: _needs, reported_needs: _reported, approved_needs: _approved, remaining_needs: _remaining, delivered_quantity: _delivered, owner_emails: _owners, ...shelter }) => shelter);
  }
  const collection_points = collectionPoints;
  return { collection_points, shelters, deliveries };
}





async function overrideShelterNeeds(shelterId, body, identity) {
  const blankets = nonNegativeInt(body.blankets, 'blankets');
  const jackets = nonNegativeInt(body.jackets, 'jackets');
  const reason = String(body.reason ?? '').trim();
  if (!reason || reason.length > 500) throw new HttpError(400, 'A reason of at most 500 characters is required.', 'REASON_REQUIRED');
  const shelter = await getItem(`SHELTER#${shelterId}`); ensureRegion(shelter, identity);
  const now = new Date().toISOString();
  const reported = shelter.reported_needs ?? shelter.needs;
  const audit = auditItem(identity, 'SHELTER_NEEDS_OVERRIDDEN', shelterId, { old_value: shelter.needs, new_value: { blankets, jackets }, reported_needs: reported, reason });
  try { await client.send(new TransactWriteCommand({ TransactItems: [
    { Update: { TableName: TABLE_NAME, Key: { pk: `SHELTER#${shelterId}`, sk: 'PROFILE' }, UpdateExpression: 'SET needs = :needs, remaining_needs = :needs, approved_needs = :needs, reported_needs = if_not_exists(reported_needs, :reported), updated_at = :now', ConditionExpression: 'needs.blankets = :oldBlankets AND needs.jackets = :oldJackets AND region_id = :region AND organization_id = :organization', ExpressionAttributeValues: { ':needs': { blankets, jackets }, ':reported': reported, ':now': now, ':oldBlankets': shelter.needs.blankets, ':oldJackets': shelter.needs.jackets, ':region': identity.regionId, ':organization': identity.organizationId } } },
    { Put: { TableName: TABLE_NAME, Item: audit, ConditionExpression: 'attribute_not_exists(pk)' } },
  ] })); } catch (error) { if (error.name === 'TransactionCanceledException') throw new HttpError(409, 'Shelter needs changed concurrently. Refresh and retry.', 'SHELTER_UPDATE_CONFLICT'); throw error; }
  return { shelter: publicRecord({ ...shelter, needs: { blankets, jackets }, approved_needs: { blankets, jackets }, reported_needs: reported, updated_at: now }), audit: publicRecord(audit) };
}



async function getCoordinatorSummary(identity) {
  const items = (await scanAll()).filter((item) => item.region_id === identity.regionId && item.organization_id === identity.organizationId);
  const collection_points = items.filter((item) => item.entity_type === 'COLLECTION_POINT').map(publicRecord);
  const shelters = items.filter((item) => item.entity_type === 'SHELTER').map(publicRecord);
  const deliveries = items.filter((item) => item.entity_type === 'DELIVERY').map(publicRecord);
  const volunteers = items.filter((item) => item.entity_type === 'VOLUNTEER').map(publicRecord);
  const issues = items.filter((item) => item.entity_type === 'ISSUE').map(publicRecord);
  for (const point of collection_points) {
    const quantity = Object.values(point.inventory ?? {}).filter(Number.isFinite).reduce((sum, value) => sum + value, 0);
    if (quantity < 25) issues.push({ issue_id: `AUTO_STOCK_${point.point_id}`, type: quantity ? 'LOW_STOCK' : 'OUT_OF_STOCK', severity: quantity ? 'MEDIUM' : 'HIGH', status: 'OPEN', target_id: point.point_id, title: `${point.name} has ${quantity ? 'low stock' : 'no stock'}`, automatic: true });
  }
  for (const delivery of deliveries.filter((record) => record.status === 'NEEDS_REROUTE')) issues.push({ issue_id: `AUTO_DELIVERY_${delivery.delivery_id}`, type: 'REROUTE_REQUIRED', severity: 'HIGH', status: 'OPEN', target_id: delivery.delivery_id, title: `Delivery ${delivery.delivery_id} needs reassignment`, automatic: true });
  return { collection_points, shelters, deliveries, volunteers, issues, metrics: {
    total_stock: collection_points.reduce((sum, point) => sum + Object.values(point.inventory ?? {}).filter(Number.isFinite).reduce((n, value) => n + value, 0), 0),
    open_needs: shelters.reduce((sum, shelter) => sum + (shelter.needs?.blankets ?? 0) + (shelter.needs?.jackets ?? 0), 0),
    active_deliveries: deliveries.filter((d) => ['CLAIMED', 'ALLOCATED', 'ASSIGNED', 'ACCEPTED', 'PICKUP_CONFIRMED', 'IN_TRANSIT', 'RECEIPT_PENDING', 'RECEIVED', 'NEEDS_REROUTE'].includes(d.status)).length,
    unresolved_issues: issues.filter((issue) => issue.status !== 'RESOLVED').length,
  } };
}



async function setPriority(shelterId, body, identity) {
  const priority = String(body.priority ?? '').toUpperCase();
  const reason = String(body.reason ?? '').trim();
  if (!['HIGH', 'MEDIUM', 'LOW'].includes(priority)) throw new HttpError(400, 'priority must be HIGH, MEDIUM or LOW.', 'INVALID_PRIORITY');
  if (!reason || reason.length > 500) throw new HttpError(400, 'A reason of at most 500 characters is required.', 'REASON_REQUIRED');
  const shelter = await getItem(`SHELTER#${shelterId}`);
  ensureRegion(shelter, identity);
  const now = new Date().toISOString();
  const audit = auditItem(identity, 'SHELTER_PRIORITY_CHANGED', shelterId, { old_value: shelter.urgency, new_value: priority, reason });
  try {
    await client.send(new TransactWriteCommand({ TransactItems: [
      { Update: { TableName: TABLE_NAME, Key: { pk: `SHELTER#${shelterId}`, sk: 'PROFILE' }, UpdateExpression: 'SET urgency = :priority, updated_at = :now', ConditionExpression: 'urgency = :old AND region_id = :region AND organization_id = :organization', ExpressionAttributeValues: { ':priority': priority, ':now': now, ':old': shelter.urgency, ':region': identity.regionId, ':organization': identity.organizationId } } },
      { Put: { TableName: TABLE_NAME, Item: audit, ConditionExpression: 'attribute_not_exists(pk)' } },
    ] }));
  } catch (error) { if (error.name === 'TransactionCanceledException') throw new HttpError(409, 'Shelter priority changed concurrently. Refresh and retry.', 'SHELTER_UPDATE_CONFLICT'); throw error; }
  return { shelter: publicRecord({ ...shelter, urgency: priority, updated_at: now }), audit: publicRecord(audit) };
}

async function getAuditLogs(identity) {
  return (await scanAll()).filter((item) => item.entity_type === 'AUDIT_LOG' && item.region_id === identity.regionId && item.organization_id === identity.organizationId && (identity.actorRole === 'COORDINATOR' || item.actor_id === identity.actorId)).map(publicRecord).sort((a, b) => b.timestamp.localeCompare(a.timestamp));
}



async function setVolunteerSuspension(volunteerId, body, identity) {
  if (typeof body.suspended !== 'boolean') throw new HttpError(400, 'suspended must be true or false.', 'INVALID_STATUS');
  const reason = String(body.reason ?? '').trim();
  if (!reason || reason.length > 500) throw new HttpError(400, 'A reason of at most 500 characters is required.', 'REASON_REQUIRED');
  const volunteer = await getItem(`VOLUNTEER#${volunteerId}`); ensureRegion(volunteer, identity);
  const now = new Date().toISOString();
  const audit = auditItem(identity, body.suspended ? 'VOLUNTEER_SUSPENDED' : 'VOLUNTEER_REINSTATED', volunteerId, { old_value: Boolean(volunteer.suspended), new_value: body.suspended, reason });
  try { await client.send(new TransactWriteCommand({ TransactItems: [
    { Update: { TableName: TABLE_NAME, Key: { pk: `VOLUNTEER#${volunteerId}`, sk: 'PROFILE' }, UpdateExpression: 'SET suspended = :suspended, updated_at = :now', ConditionExpression: 'region_id = :region AND organization_id = :organization AND suspended = :old', ExpressionAttributeValues: { ':suspended': body.suspended, ':now': now, ':old': Boolean(volunteer.suspended), ':region': identity.regionId, ':organization': identity.organizationId } } },
    { Put: { TableName: TABLE_NAME, Item: audit, ConditionExpression: 'attribute_not_exists(pk)' } },
  ] })); } catch (error) { if (error.name === 'TransactionCanceledException') throw new HttpError(409, 'Volunteer record changed concurrently. Refresh and retry.', 'VOLUNTEER_UPDATE_CONFLICT'); throw error; }
  return { volunteer: publicRecord({ ...volunteer, suspended: body.suspended, updated_at: now }), audit: publicRecord(audit) };
}


export async function handler(event) {
  if (!TABLE_NAME) return json(500, { error: 'TABLE_NAME environment variable is not configured.', code: 'CONFIGURATION_ERROR' });
  try {
    const method = event.requestContext?.http?.method ?? event.httpMethod ?? 'GET';
    let path;
    try { path = decodeURIComponent(event.rawPath ?? event.path ?? '/'); }
    catch { throw new HttpError(400, 'Request path contains invalid encoding.', 'INVALID_PATH'); }
    const body = readBody(event);

    if (method === 'GET' && path === '/health') {
      return json(200, { ok: true, service: 'blanket-run-api', timestamp: new Date().toISOString() });
    }
    if (method === 'GET' && path === '/dashboard') {
      const identity = requireApplicationRole(event);
      return json(200, await getDashboard(identity));
    }
    const run = (action, readOnly = false) => runWorkflow({ client, tableName: TABLE_NAME, scanAll, identity: requireApplicationRole(event), action, readOnly });
    if (method === 'GET' && path === '/requests') return json(200, { requests: await run((state, identity) => workflow.scopedRequests(state, identity), true) });
    if (method === 'POST' && path === '/requests') return json(201, { request: await run((state, identity) => workflow.submitReliefRequest(state, body, identity)) });
    if (method === 'GET' && path === '/notifications') {
      const identity = requireApplicationRole(event);
      return json(200, { notifications: await run((state, actor) => {
        if (identity.actorRole === 'COORDINATOR') workflow.refreshOperationalAlerts(state, actor);
        return workflow.scopedNotifications(state, actor);
      }, identity.actorRole !== 'COORDINATOR') });
    }
    if (method === 'POST' && path === '/notifications/read-all') return json(200, { notifications: await run((state, identity) => workflow.markAllNotificationsRead(state, identity)) });
    const notificationMatch = path.match(/^\/notifications\/([^/]+)\/read$/);
    if (method === 'PATCH' && notificationMatch) return json(200, { notification: await run((state, identity) => workflow.markNotificationRead(state, notificationMatch[1], identity)) });
    const reviewMatch = path.match(/^\/requests\/([^/]+)\/review$/);
    if (method === 'POST' && reviewMatch) return json(200, { request: await run((state, identity) => workflow.reviewReliefRequest(state, reviewMatch[1], body, identity)) });
    const responseMatch = path.match(/^\/requests\/([^/]+)\/respond$/);
    if (method === 'POST' && responseMatch) return json(200, { request: await run((state, identity) => workflow.respondToRequest(state, responseMatch[1], body, identity)) });
    const allocateMatch = path.match(/^\/requests\/([^/]+)\/allocate$/);
    if (method === 'POST' && allocateMatch) return json(201, await run((state, identity) => workflow.allocateApprovedRequest(state, allocateMatch[1], body, identity)));
    const answerMatch = path.match(/^\/deliveries\/([^/]+)\/(accept|decline)$/);
    if (method === 'POST' && answerMatch) return json(200, { delivery: await run((state, identity) => workflow.answerAssignment(state, answerMatch[1], answerMatch[2] === 'accept', body, identity)) });
    const pickupMatch = path.match(/^\/deliveries\/([^/]+)\/pickup$/);
    if (method === 'POST' && pickupMatch) return json(200, { delivery: await run((state, identity) => workflow.confirmPickup(state, pickupMatch[1], body, identity)) });
    const deliveredMatch = path.match(/^\/deliveries\/([^/]+)\/delivered$/);
    if (method === 'POST' && deliveredMatch) return json(200, await run((state, identity) => workflow.beginReceiptConfirmation(state, deliveredMatch[1], body, identity)));
    const receiptMatch = path.match(/^\/deliveries\/([^/]+)\/receipt$/);
    if (method === 'POST' && receiptMatch) return json(200, await run((state, identity) => workflow.confirmShelterReceipt(state, receiptMatch[1], body, identity)));
    const verifyMatch = path.match(/^\/deliveries\/([^/]+)\/verify$/);
    if (method === 'POST' && verifyMatch) return json(200, await run((state, identity) => workflow.verifyReceivedDelivery(state, verifyMatch[1], body, identity)));
    if (method === 'GET' && path === '/coordinator/summary') {
      const identity = requireCoordinator(event);
      return json(200, await getCoordinatorSummary(identity));
    }
    if (method === 'GET' && path === '/coordinator/issues') {
      const identity = requireCoordinator(event);
      const summary = await getCoordinatorSummary(identity);
      return json(200, { issues: summary.issues });
    }
    if (method === 'GET' && path === '/coordinator/volunteers') {
      const identity = requireCoordinator(event);
      const items = (await scanAll()).filter((item) => item.entity_type === 'VOLUNTEER' && item.region_id === identity.regionId && item.organization_id === identity.organizationId).map(publicRecord);
      return json(200, { volunteers: items });
    }
    if (method === 'GET' && path === '/audit-logs') {
      const identity = requireApplicationRole(event);
      requireRole(event, ['DISTRIBUTOR', 'VOLUNTEER', 'COORDINATOR']);
      return json(200, { audit_logs: await getAuditLogs(identity) });
    }
    if (method === 'DELETE' && path === '/audit-logs') {
      requireApplicationRole(event);
      throw new HttpError(403, 'Audit history is immutable and cannot be deleted.', 'AUDIT_DELETE_FORBIDDEN');
    }
    if (method === 'POST' && path === '/deliveries/claim') {
      requireRole(event, ['VOLUNTEER']);
      requireApplicationRole(event);
      throw new HttpError(410, 'Direct volunteer claims are retired. Deliveries must come from coordinator-approved requests.', 'WORKFLOW_REQUIRED');
    }

    const statusMatch = path.match(/^\/deliveries\/([^/]+)\/status$/);
    if (method === 'PATCH' && statusMatch) {
      if (body.status !== 'IN_TRANSIT') throw new HttpError(400, 'Use the shelter receipt workflow to confirm delivery.', 'WORKFLOW_REQUIRED');
      return json(200, { delivery: await run((state, identity) => workflow.startDeliveryRoute(state, statusMatch[1], identity)) });
    }
    const rerouteMatch = path.match(/^\/deliveries\/([^/]+)\/reroute$/);
    if (method === 'POST' && rerouteMatch) {
      return json(200, { delivery: await run((state, identity) => workflow.rerouteApprovedDelivery(state, rerouteMatch[1], body, identity)) });
    }
    const needsMatch = path.match(/^\/shelters\/([^/]+)\/needs$/);
    if (method === 'POST' && needsMatch) {
      requireApplicationRole(event);
      throw new HttpError(410, 'Submit a relief request for coordinator review instead.', 'WORKFLOW_REQUIRED');
    }
    const overrideNeedsMatch = path.match(/^\/shelters\/([^/]+)\/needs\/override$/);
    if (method === 'POST' && overrideNeedsMatch) {
      const identity = requireCoordinator(event);
      return json(200, await overrideShelterNeeds(overrideNeedsMatch[1], body, identity));
    }
    const inventoryMatch = path.match(/^\/collection-points\/([^/]+)\/inventory$/);
    if (method === 'POST' && inventoryMatch) {
      return json(200, { collection_point: await run((state, identity) => workflow.receiveDonation(state, inventoryMatch[1], body, identity)) });
    }
    if (method === 'POST' && path === '/inventory/adjustments') {
      return json(200, await run((state, identity) => workflow.adjustStock(state, body, identity)));
    }
    if (method === 'POST' && path === '/inventory/transfers') {
      return json(200, await run((state, identity) => workflow.transferStock(state, body, identity)));
    }
    const priorityMatch = path.match(/^\/shelters\/([^/]+)\/priority$/);
    if (method === 'POST' && priorityMatch) {
      const identity = requireCoordinator(event);
      return json(200, await setPriority(priorityMatch[1], body, identity));
    }
    const assignMatch = path.match(/^\/deliveries\/([^/]+)\/assign$/);
    if (method === 'POST' && assignMatch) {
      return json(200, { delivery: await run((state, identity) => workflow.assignApprovedDelivery(state, assignMatch[1], body, identity)) });
    }
    const cancelMatch = path.match(/^\/deliveries\/([^/]+)\/cancel$/);
    if (method === 'POST' && cancelMatch) {
      return json(200, { delivery: await run((state, identity) => workflow.cancelAllocatedDelivery(state, cancelMatch[1], body, identity)) });
    }
    const volunteerMatch = path.match(/^\/coordinator\/volunteers\/([^/]+)\/suspension$/);
    if (method === 'POST' && volunteerMatch) {
      const identity = requireCoordinator(event);
      return json(200, await setVolunteerSuspension(volunteerMatch[1], body, identity));
    }
    const resolveMatch = path.match(/^\/coordinator\/issues\/([^/]+)\/resolve$/);
    if (method === 'POST' && resolveMatch) {
      const identity = requireCoordinator(event);
      const issue = await getItem(`ISSUE#${resolveMatch[1]}`);
      ensureRegion(issue, identity);
      const reason = String(body.reason ?? '').trim();
      if (!reason) throw new HttpError(400, 'A resolution note is required.', 'REASON_REQUIRED');
      const audit = auditItem(identity, 'ISSUE_RESOLVED', resolveMatch[1], { reason });
      await client.send(new TransactWriteCommand({ TransactItems: [
        { Update: { TableName: TABLE_NAME, Key: { pk: issue.pk, sk: issue.sk }, UpdateExpression: 'SET #status = :resolved, resolution = :reason, resolved_at = :now', ConditionExpression: '#status = :open AND region_id = :region AND organization_id = :organization', ExpressionAttributeNames: { '#status': 'status' }, ExpressionAttributeValues: { ':resolved': 'RESOLVED', ':open': 'OPEN', ':reason': reason, ':now': audit.timestamp, ':region': identity.regionId, ':organization': identity.organizationId } } },
        { Put: { TableName: TABLE_NAME, Item: audit, ConditionExpression: 'attribute_not_exists(pk)' } },
      ] }));
      return json(200, { issue: publicRecord({ ...issue, status: 'RESOLVED', resolution: reason, resolved_at: audit.timestamp }), audit: publicRecord(audit) });
    }
    const exceptionMatch = path.match(/^\/deliveries\/([^/]+)\/exceptions$/);
    if (method === 'POST' && exceptionMatch) {
      return json(201, await run((state, identity) => workflow.reportException(state, exceptionMatch[1], body, identity)));
    }

    return json(404, { error: `No route for ${method} ${path}`, code: 'ROUTE_NOT_FOUND' });
  } catch (error) {
    if (error instanceof ApiError) return json(error.statusCode, { error: error.message, code: error.code });
    if (error instanceof HttpError) return json(error.statusCode, { error: error.message, code: error.code });
    console.error('Unhandled Lambda error:', error);
    return json(500, { error: 'Unexpected server error. Check CloudWatch logs.', code: 'INTERNAL_ERROR' });
  }
}
