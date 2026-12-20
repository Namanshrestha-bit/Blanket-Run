import { unlink } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.dirname(fileURLToPath(import.meta.url));
const db = path.resolve(root, '../backend/local/data/db.json');
try {
  await unlink(db);
  console.log('Local database removed. Restart the API to reseed sample data.');
} catch (error) {
  if (error.code === 'ENOENT') console.log('Local database does not exist yet; it will be created from seed.json on API startup.');
  else throw error;
}
