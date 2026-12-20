import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import {
  ApiError,
  coordinatorIssues,
  createSeedState,
  getCoordinatorSummary,
  overrideShelterNeeds,
  resolveIssue,
  setShelterPriority,
  setVolunteerSuspension,
  validateSeed,
} from '../core.mjs';
import {
  allocateApprovedRequest,
  adjustStock,
  assignApprovedDelivery,
  answerAssignment,
  beginReceiptConfirmation,
  cancelAllocatedDelivery,
  confirmPickup,
  confirmShelterReceipt,
  markAllNotificationsRead,
  markNotificationRead,
  receiveDonation,
  refreshOperationalAlerts,
  reportException,
  respondToRequest,
  rerouteApprovedDelivery,
  reviewReliefRequest,
  scopedNotifications,
  scopedRequests,
  startDeliveryRoute,
  submitReliefRequest,
  transferStock,
  verifyReceivedDelivery,
} from '../workflow.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = process.env.API_DATA_DIR ? path.resolve(process.env.API_DATA_DIR) : path.join(__dirname, 'data');
const dbPath = path.join(dataDir, 'db.json');
const seedPath = path.join(__dirname, 'data', 'seed.json');
const port = Number(process.env.API_PORT ?? 4000);
const host = process.env.API_HOST ?? '127.0.0.1';
const MAX_BODY_BYTES = 1_000_000;
const APP_ROLES = new Set(['NGO', 'DISTRIBUTOR', 'VOLUNTEER', 'COORDINATOR']);

function localIdentity(req) {
  const role = String(req.headers['x-demo-role'] ?? '').toUpperCase();
  const email = String(req.headers['x-demo-email'] ?? '').trim().toLowerCase();
  if (!APP_ROLES.has(role) || !email) throw new ApiError(401, 'Select a local demo role before accessing the API.', 'AUTH_REQUIRED');
  return { role, email, actorId: `local:${email}`, actorName: String(req.headers['x-demo-name'] ?? email), regionId: 'AMETHI', organizationId: 'ORG_AMETHI_RELIEF' };
}

function requireLocalRole(identity, allowed) {
  if (!allowed.includes(identity.role)) throw new ApiError(403, 'Your demo role cannot perform this action.', 'FORBIDDEN_ROLE');
}
function publicDelivery({ receipt_otp_hash: _hash, ...delivery }) { return delivery; }
function inScope(item, identity) { return item.region_id === identity.regionId && item.organization_id === identity.organizationId; }
function scopedState(identity) {
  return Object.fromEntries(['collection_points', 'shelters', 'deliveries', 'volunteers', 'issues'].map((key) => [key, (state[key] ?? []).filter((item) => inScope(item, identity))]));
}
function requireLocalScope(items, field, id, identity) {
  const item = items.find((entry) => entry[field] === id);
  if (!item || !inScope(item, identity)) throw new ApiError(404, 'Record not found in your assigned scope.', 'NOT_FOUND');
}

function scopedDashboard(identity) {
  const region = (items) => items.filter((item) => item.region_id === identity.regionId && item.organization_id === identity.organizationId);
  let points = region(state.collection_points);
  let shelters = region(state.shelters);
  let deliveries = region(state.deliveries);
  if (identity.role === 'NGO') {
    points = [];
    shelters = shelters.filter((item) => item.owner_emails?.includes(identity.email));
    deliveries = deliveries.filter((item) => shelters.some((shelter) => shelter.shelter_id === item.shelter_id));
  } else if (identity.role === 'DISTRIBUTOR') {
    points = points.filter((item) => item.assigned_emails?.includes(identity.email));
    shelters = [];
    deliveries = deliveries.filter((item) => points.some((point) => point.point_id === item.point_id));
  } else if (identity.role === 'VOLUNTEER') {
    const volunteer = (state.volunteers ?? []).find((item) => item.email.toLowerCase() === identity.email);
    deliveries = deliveries.filter((item) => volunteer && item.volunteer_id === volunteer.volunteer_id);
    points = points.filter((item) => deliveries.some((delivery) => delivery.point_id === item.point_id)).map(({ inventory: _inventory, assigned_emails: _emails, ...point }) => point);
    shelters = shelters.filter((item) => deliveries.some((delivery) => delivery.shelter_id === item.shelter_id)).map(({ needs: _needs, reported_needs: _reported, approved_needs: _approved, remaining_needs: _remaining, delivered_quantity: _delivered, owner_emails: _owners, ...shelter }) => shelter);
  }
  return { collection_points: points, shelters, deliveries: deliveries.map(publicDelivery) };
}

await mkdir(dataDir, { recursive: true });
const seedData = JSON.parse(await readFile(seedPath, 'utf8'));
let state;
try {
  state = validateSeed(JSON.parse(await readFile(dbPath, 'utf8')));
} catch (error) {
  if (error.code !== 'ENOENT') {
    console.error(`Database file is invalid (${error.message}). Back it up and remove backend/local/data/db.json to reseed.`);
    process.exit(1);
  }
  state = createSeedState(seedData);
}
const seedPoints = new Map(seedData.collection_points.map((point) => [point.point_id, point]));
const seedShelters = new Map(seedData.shelters.map((shelter) => [shelter.shelter_id, shelter]));
for (const point of state.collection_points) Object.assign(point, { region_id: point.region_id ?? seedPoints.get(point.point_id)?.region_id, organization_id: point.organization_id ?? seedPoints.get(point.point_id)?.organization_id });
for (const shelter of state.shelters) {
  const defaults = seedShelters.get(shelter.shelter_id) ?? {};
  shelter.region_id ??= defaults.region_id;
  shelter.organization_id ??= defaults.organization_id;
  shelter.reported_needs ??= { ...shelter.needs };
  shelter.approved_needs ??= { ...shelter.needs };
  shelter.remaining_needs ??= { ...shelter.needs };
  shelter.delivered_quantity ??= { blankets: 0, jackets: 0 };
}
state.volunteers ??= createSeedState({ volunteers: seedData.volunteers ?? [] }).volunteers;
state.issues ??= createSeedState({ issues: seedData.issues ?? [] }).issues;
for (const collection of ['volunteers', 'issues']) {
  const key = collection === 'volunteers' ? 'volunteer_id' : 'issue_id';
  for (const item of state[collection]) {
    const defaults = seedData[collection]?.find((entry) => entry[key] === item[key]);
    item.region_id ??= defaults?.region_id;
    item.organization_id ??= defaults?.organization_id;
  }
}
state.audit_logs ??= [];
state.relief_requests ??= [];
state.notifications ??= [];
for (const point of state.collection_points) {
  const defaults = seedPoints.get(point.point_id);
  point.assigned_emails ??= defaults?.assigned_emails ?? [];
  point.inventory.reserved ??= defaults?.inventory?.reserved ?? {};
  point.inventory.damaged ??= defaults?.inventory?.damaged ?? {};
  point.inventory.in_transit ??= defaults?.inventory?.in_transit ?? {};
  for (const item of ['blankets', 'jackets', 'caps', 'socks', 'gloves']) {
    point.inventory[item] ??= defaults?.inventory?.[item] ?? 0;
    point.inventory.reserved[item] ??= 0;
    point.inventory.damaged[item] ??= 0;
    point.inventory.in_transit[item] ??= 0;
  }
}
for (const shelter of state.shelters) shelter.owner_emails ??= seedShelters.get(shelter.shelter_id)?.owner_emails ?? [];
for (const delivery of state.deliveries) {
  const point = state.collection_points.find((entry) => entry.point_id === delivery.point_id) ?? seedPoints.get(delivery.point_id);
  delivery.region_id ??= point?.region_id;
  delivery.organization_id ??= point?.organization_id;
  delivery.volunteer_id ??= state.volunteers.find((volunteer) => volunteer.name === delivery.volunteer_name)?.volunteer_id;
}
validateSeed(state);
await persist();

let writeQueue = Promise.resolve();
function withMutation(fn) {
  const operation = writeQueue.then(async () => {
    const snapshot = structuredClone(state);
    try {
      const result = await fn(state);
      validateSeed(state);
      await persist();
      return result;
    } catch (error) {
      state = snapshot;
      throw error;
    }
  });
  writeQueue = operation.catch(() => undefined);
  return operation;
}

async function persist() {
  const temporaryPath = `${dbPath}.${process.pid}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  await rename(temporaryPath, dbPath);
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(body);
}

async function readJson(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new ApiError(413, 'Request body is too large.', 'BODY_TOO_LARGE');
    chunks.push(chunk);
  }
  if (!size) return {};
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Body must be a JSON object.');
    return body;
  } catch {
    throw new ApiError(400, 'Request body must contain valid JSON.', 'INVALID_JSON');
  }
}

async function handle(req, res) {
  const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);
  let pathname;
  try { pathname = decodeURIComponent(url.pathname); }
  catch { throw new ApiError(400, 'Request path contains invalid encoding.', 'INVALID_PATH'); }
  const identity = pathname === '/api/health' ? null : localIdentity(req);
  if (req.method === 'DELETE' && pathname === '/api/audit-logs') throw new ApiError(403, 'Audit history is immutable and cannot be deleted.', 'AUDIT_DELETE_FORBIDDEN');
  if (req.method === 'GET' && pathname === '/api/health') {
    return sendJson(res, 200, { ok: true, mode: 'local-demo', timestamp: new Date().toISOString() });
  }
  if (req.method === 'GET' && pathname === '/api/dashboard') {
    return sendJson(res, 200, scopedDashboard(identity));
  }
  if (req.method === 'GET' && pathname === '/api/requests') return sendJson(res, 200, { requests: scopedRequests(state, identity) });
  if (req.method === 'POST' && pathname === '/api/requests') {
    const body = await readJson(req);
    const request = await withMutation((draft) => submitReliefRequest(draft, body, identity));
    return sendJson(res, 201, { request });
  }
  if (req.method === 'GET' && pathname === '/api/notifications') {
    if (identity.role === 'COORDINATOR') await withMutation((draft) => refreshOperationalAlerts(draft, identity));
    return sendJson(res, 200, { notifications: scopedNotifications(state, identity) });
  }
  if (req.method === 'POST' && pathname === '/api/notifications/read-all') {
    const notifications = await withMutation((draft) => markAllNotificationsRead(draft, identity));
    return sendJson(res, 200, { notifications });
  }
  const notificationMatch = pathname.match(/^\/api\/notifications\/([^/]+)\/read$/);
  if (req.method === 'PATCH' && notificationMatch) {
    const notification = await withMutation((draft) => markNotificationRead(draft, notificationMatch[1], identity));
    return sendJson(res, 200, { notification });
  }
  const reviewMatch = pathname.match(/^\/api\/requests\/([^/]+)\/review$/);
  if (req.method === 'POST' && reviewMatch) {
    const body = await readJson(req);
    const request = await withMutation((draft) => reviewReliefRequest(draft, reviewMatch[1], body, identity));
    return sendJson(res, 200, { request });
  }
  const responseMatch = pathname.match(/^\/api\/requests\/([^/]+)\/respond$/);
  if (req.method === 'POST' && responseMatch) {
    const body = await readJson(req);
    const request = await withMutation((draft) => respondToRequest(draft, responseMatch[1], body, identity));
    return sendJson(res, 200, { request });
  }
  const allocateMatch = pathname.match(/^\/api\/requests\/([^/]+)\/allocate$/);
  if (req.method === 'POST' && allocateMatch) {
    const body = await readJson(req);
    const result = await withMutation((draft) => allocateApprovedRequest(draft, allocateMatch[1], body, identity));
    return sendJson(res, 201, result);
  }
  const acceptMatch = pathname.match(/^\/api\/deliveries\/([^/]+)\/(accept|decline)$/);
  if (req.method === 'POST' && acceptMatch) {
    const body = await readJson(req);
    const delivery = await withMutation((draft) => answerAssignment(draft, acceptMatch[1], acceptMatch[2] === 'accept', body, identity));
    return sendJson(res, 200, { delivery });
  }
  const pickupMatch = pathname.match(/^\/api\/deliveries\/([^/]+)\/pickup$/);
  if (req.method === 'POST' && pickupMatch) {
    const body = await readJson(req);
    const delivery = await withMutation((draft) => confirmPickup(draft, pickupMatch[1], body, identity));
    return sendJson(res, 200, { delivery });
  }
  const receiptMatch = pathname.match(/^\/api\/deliveries\/([^/]+)\/receipt$/);
  if (req.method === 'POST' && receiptMatch) {
    const body = await readJson(req);
    const result = await withMutation((draft) => confirmShelterReceipt(draft, receiptMatch[1], body, identity));
    return sendJson(res, 200, result);
  }
  const deliveredMatch = pathname.match(/^\/api\/deliveries\/([^/]+)\/delivered$/);
  if (req.method === 'POST' && deliveredMatch) {
    const body = await readJson(req);
    const result = await withMutation((draft) => beginReceiptConfirmation(draft, deliveredMatch[1], body, identity));
    return sendJson(res, 200, result);
  }
  const verifyMatch = pathname.match(/^\/api\/deliveries\/([^/]+)\/verify$/);
  if (req.method === 'POST' && verifyMatch) {
    const body = await readJson(req);
    const result = await withMutation((draft) => verifyReceivedDelivery(draft, verifyMatch[1], body, identity));
    return sendJson(res, 200, result);
  }
  if (req.method === 'GET' && pathname === '/api/coordinator/summary') { requireLocalRole(identity, ['COORDINATOR']); const summary = getCoordinatorSummary(scopedState(identity)); return sendJson(res, 200, { ...summary, deliveries: summary.deliveries.map(publicDelivery) }); }
  if (req.method === 'GET' && pathname === '/api/coordinator/issues') { requireLocalRole(identity, ['COORDINATOR']); return sendJson(res, 200, { issues: coordinatorIssues(scopedState(identity)) }); }
  if (req.method === 'GET' && pathname === '/api/coordinator/volunteers') { requireLocalRole(identity, ['COORDINATOR']); return sendJson(res, 200, { volunteers: scopedState(identity).volunteers }); }
  const volunteerMatch = pathname.match(/^\/api\/coordinator\/volunteers\/([^/]+)\/suspension$/);
  if (req.method === 'POST' && volunteerMatch) {
    requireLocalRole(identity, ['COORDINATOR']);
    requireLocalScope(state.volunteers, 'volunteer_id', volunteerMatch[1], identity);
    const body = await readJson(req);
    const result = await withMutation((draft) => setVolunteerSuspension(draft, volunteerMatch[1], body, { actorId: identity.actorId, actorName: identity.actorName, actorRole: identity.role, regionId: identity.regionId, organizationId: identity.organizationId }));
    return sendJson(res, 200, result);
  }
  if (req.method === 'GET' && pathname === '/api/audit-logs') {
    requireLocalRole(identity, ['DISTRIBUTOR', 'VOLUNTEER', 'COORDINATOR']);
    const logs = state.audit_logs ?? [];
    return sendJson(res, 200, { audit_logs: logs.filter((item) => (!item.region_id || inScope(item, identity)) && (identity.role === 'COORDINATOR' || item.actor_id === identity.actorId)).sort((a, b) => b.timestamp.localeCompare(a.timestamp)) });
  }
  if (req.method === 'POST' && pathname === '/api/deliveries/claim') {
    throw new ApiError(410, 'Direct volunteer claims are retired. Deliveries must be created from a coordinator-approved request.', 'WORKFLOW_REQUIRED');
  }

  const statusMatch = pathname.match(/^\/api\/deliveries\/([^/]+)\/status$/);
  if (req.method === 'PATCH' && statusMatch) {
    requireLocalRole(identity, ['VOLUNTEER']);
    const body = await readJson(req);
    if (body.status !== 'IN_TRANSIT') throw new ApiError(400, 'Use the shelter receipt workflow to confirm delivery.', 'WORKFLOW_REQUIRED');
    const delivery = await withMutation((draft) => startDeliveryRoute(draft, statusMatch[1], identity));
    return sendJson(res, 200, { delivery });
  }

  const rerouteMatch = pathname.match(/^\/api\/deliveries\/([^/]+)\/reroute$/);
  if (req.method === 'POST' && rerouteMatch) {
    const body = await readJson(req);
    const delivery = await withMutation((draft) => rerouteApprovedDelivery(draft, rerouteMatch[1], body, identity));
    return sendJson(res, 200, { delivery });
  }

  const shelterMatch = pathname.match(/^\/api\/shelters\/([^/]+)\/needs$/);
  if (req.method === 'POST' && shelterMatch) {
    throw new ApiError(410, 'Submit a relief request for coordinator review instead.', 'WORKFLOW_REQUIRED');
  }
  const overrideNeedsMatch = pathname.match(/^\/api\/shelters\/([^/]+)\/needs\/override$/);
  if (req.method === 'POST' && overrideNeedsMatch) {
    requireLocalRole(identity, ['COORDINATOR']);
    requireLocalScope(state.shelters, 'shelter_id', overrideNeedsMatch[1], identity);
    const body = await readJson(req);
    const result = await withMutation((draft) => overrideShelterNeeds(draft, overrideNeedsMatch[1], body, { actorId: identity.actorId, actorName: identity.actorName, actorRole: identity.role, regionId: identity.regionId, organizationId: identity.organizationId }));
    return sendJson(res, 200, result);
  }

  const inventoryMatch = pathname.match(/^\/api\/collection-points\/([^/]+)\/inventory$/);
  if (req.method === 'POST' && inventoryMatch) {
    requireLocalRole(identity, ['DISTRIBUTOR', 'COORDINATOR']);
    const body = await readJson(req);
    const point = state.collection_points.find((item) => item.point_id === inventoryMatch[1]);
    if (identity.role === 'DISTRIBUTOR' && !point?.assigned_emails?.includes(identity.email)) throw new ApiError(403, 'Distributor users may update only assigned centres.', 'POINT_NOT_ASSIGNED');
    const updatedPoint = await withMutation((draft) => receiveDonation(draft, inventoryMatch[1], body, identity));
    return sendJson(res, 200, { collection_point: updatedPoint });
  }

  const assignMatch = pathname.match(/^\/api\/deliveries\/([^/]+)\/assign$/);
  if (req.method === 'POST' && assignMatch) {
    requireLocalRole(identity, ['COORDINATOR']);
    const body = await readJson(req);
    const result = await withMutation((draft) => assignApprovedDelivery(draft, assignMatch[1], body, identity));
    return sendJson(res, 200, result);
  }
  const cancelMatch = pathname.match(/^\/api\/deliveries\/([^/]+)\/cancel$/);
  if (req.method === 'POST' && cancelMatch) {
    requireLocalRole(identity, ['COORDINATOR']);
    const body = await readJson(req);
    const result = await withMutation((draft) => cancelAllocatedDelivery(draft, cancelMatch[1], body, identity));
    return sendJson(res, 200, result);
  }
  const priorityMatch = pathname.match(/^\/api\/shelters\/([^/]+)\/priority$/);
  if (req.method === 'POST' && priorityMatch) {
    requireLocalRole(identity, ['COORDINATOR']);
    requireLocalScope(state.shelters, 'shelter_id', priorityMatch[1], identity);
    const body = await readJson(req);
    const result = await withMutation((draft) => setShelterPriority(draft, priorityMatch[1], body, { actorId: identity.actorId, actorName: identity.actorName, actorRole: identity.role, regionId: identity.regionId, organizationId: identity.organizationId }));
    return sendJson(res, 200, result);
  }
  const resolveMatch = pathname.match(/^\/api\/coordinator\/issues\/([^/]+)\/resolve$/);
  if (req.method === 'POST' && resolveMatch) {
    requireLocalRole(identity, ['COORDINATOR']);
    requireLocalScope(state.issues, 'issue_id', resolveMatch[1], identity);
    const body = await readJson(req);
    const result = await withMutation((draft) => resolveIssue(draft, resolveMatch[1], body, { actorId: identity.actorId, actorName: identity.actorName, actorRole: identity.role, regionId: identity.regionId, organizationId: identity.organizationId }));
    return sendJson(res, 200, result);
  }
  const exceptionMatch = pathname.match(/^\/api\/deliveries\/([^/]+)\/exceptions$/);
  if (req.method === 'POST' && exceptionMatch) {
    requireLocalRole(identity, ['VOLUNTEER', 'COORDINATOR']);
    const body = await readJson(req);
    const result = await withMutation((draft) => reportException(draft, exceptionMatch[1], body, identity));
    return sendJson(res, 201, result);
  }
  if (req.method === 'POST' && pathname === '/api/inventory/adjustments') {
    requireLocalRole(identity, ['COORDINATOR']);
    const body = await readJson(req);
    if (!body.point_id) throw new ApiError(400, 'point_id is required.', 'MISSING_FIELDS');
    const result = await withMutation((draft) => adjustStock(draft, body, identity));
    return sendJson(res, 200, result);
  }
  if (req.method === 'POST' && pathname === '/api/inventory/transfers') {
    requireLocalRole(identity, ['COORDINATOR']);
    const body = await readJson(req);
    const result = await withMutation((draft) => transferStock(draft, body, identity));
    return sendJson(res, 200, result);
  }

  return sendJson(res, 404, { error: `No route for ${req.method} ${pathname}`, code: 'ROUTE_NOT_FOUND' });
}

const server = http.createServer(async (req, res) => {
  try {
    await handle(req, res);
  } catch (error) {
    if (error instanceof ApiError) {
      return sendJson(res, error.statusCode, { error: error.message, code: error.code });
    }
    console.error('Unhandled API error:', error);
    return sendJson(res, 500, { error: 'Unexpected server error. Check the API terminal logs.', code: 'INTERNAL_ERROR' });
  }
});

server.listen(port, host, () => {
  console.log(`Blanket Run local API listening at http://${host}:${server.address().port}`);
  console.log(`Local demo data: ${dbPath}`);
});

function shutdown() {
  server.close(() => process.exit(0));
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
