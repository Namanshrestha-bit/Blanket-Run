import { TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { ApiError } from './core.mjs';

const collections = {
  collection_points: ['COLLECTION_POINT', 'POINT', 'point_id'], shelters: ['SHELTER', 'SHELTER', 'shelter_id'],
  deliveries: ['DELIVERY', 'DELIVERY', 'delivery_id'], volunteers: ['VOLUNTEER', 'VOLUNTEER', 'volunteer_id'],
  issues: ['ISSUE', 'ISSUE', 'issue_id'], audit_logs: ['AUDIT_LOG', 'AUDIT', 'event_id'],
  relief_requests: ['RELIEF_REQUEST', 'REQUEST', 'request_id'], notifications: ['NOTIFICATION', 'NOTIFICATION', 'notification_id'],
};

function recordOf({ pk: _pk, sk: _sk, entity_type: _type, workflow_version: _version, ...record }) { return record; }
function unchangedCondition(item) {
  const fields = Object.entries(item).filter(([key]) => !['pk', 'sk'].includes(key));
  const names = {}; const values = {};
  const checks = fields.map(([key, value], index) => {
    names[`#f${index}`] = key; values[`:v${index}`] = value;
    return `#f${index} = :v${index}`;
  });
  if (item.workflow_version === undefined) checks.push('attribute_not_exists(workflow_version)');
  return { ConditionExpression: checks.join(' AND '), ExpressionAttributeNames: names, ExpressionAttributeValues: values };
}

// Run the same business rules as the local API, then commit every changed record,
// audit event and notification together. Compare the original records on write.
export async function runWorkflow({ client, tableName, scanAll, identity, action, readOnly = false }) {
  const rows = (await scanAll()).filter((item) => item.region_id === identity.regionId && item.organization_id === identity.organizationId);
  const state = {}; const originals = new Map();
  for (const [collection, [type]] of Object.entries(collections)) {
    state[collection] = rows.filter((item) => item.entity_type === type).map((item) => {
      originals.set(`${collection}:${item[collections[collection][2]]}`, item);
      return structuredClone(recordOf(item));
    });
  }
  const result = action(state, { ...identity, role: identity.actorRole });
  if (readOnly) return result;
  const writes = [];
  for (const [collection, [type, prefix, idField]] of Object.entries(collections)) {
    for (const record of state[collection]) {
      const original = originals.get(`${collection}:${record[idField]}`);
      if (original && JSON.stringify(recordOf(original)) === JSON.stringify(record)) continue;
      const item = { pk: original?.pk ?? `${prefix}#${record[idField]}`, sk: original?.sk ?? (type === 'AUDIT_LOG' ? 'EVENT' : 'PROFILE'), entity_type: type, ...record };
      const condition = original ? unchangedCondition(original) : { ConditionExpression: 'attribute_not_exists(pk)' };
      item.workflow_version = (original?.workflow_version ?? 0) + 1;
      writes.push({ Put: { TableName: tableName, Item: item, ...condition } });
    }
  }
  if (writes.length > 100) throw new ApiError(409, 'This operation exceeds the transaction limit.', 'TRANSACTION_TOO_LARGE');
  if (writes.length) {
    try { await client.send(new TransactWriteCommand({ TransactItems: writes })); }
    catch (error) {
      if (error.name === 'TransactionCanceledException' || error.name === 'TransactionConflictException') throw new ApiError(409, 'Operational data changed. Refresh and retry.', 'WORKFLOW_CONFLICT');
      throw error;
    }
  }
  return result;
}
