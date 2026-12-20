import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';

const here = path.dirname(fileURLToPath(import.meta.url));
const seedPath = path.resolve(here, '../local/data/seed.json');
const seed = JSON.parse(await readFile(seedPath, 'utf8'));
const tableName = process.env.TABLE_NAME;
if (!tableName) {
  console.error('Set TABLE_NAME to the DynamoDB table name from the SAM deployment outputs.');
  process.exit(1);
}
const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const records = [
  ...seed.collection_points.map((point) => ({
    ...point,
    pk: `POINT#${point.point_id}`,
    sk: 'PROFILE',
    entity_type: 'COLLECTION_POINT',
  })),
  ...seed.shelters.map((shelter) => ({
    ...shelter,
    pk: `SHELTER#${shelter.shelter_id}`,
    sk: 'PROFILE',
    entity_type: 'SHELTER',
  })),
  ...(seed.volunteers ?? []).map((volunteer) => ({
    ...volunteer,
    pk: `VOLUNTEER#${volunteer.volunteer_id}`,
    sk: 'PROFILE',
    entity_type: 'VOLUNTEER',
  })),
  ...(seed.issues ?? []).map((issue) => ({
    ...issue,
    pk: `ISSUE#${issue.issue_id}`,
    sk: 'PROFILE',
    entity_type: 'ISSUE',
  })),
];
for (const item of records) {
  const { pk, sk, ...rest } = item;
  await doc.send(new PutCommand({ TableName: tableName, Item: { pk, sk, ...rest } }));
  console.log(`Seeded ${pk}`);
}
console.log(`Seeded ${records.length} records into ${tableName}.`);
