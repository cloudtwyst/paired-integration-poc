// Receipt store: Azure Table Storage when RECEIPTS_TABLE_CONNECTION is set, in-memory otherwise.
// Receipts let the acceptance tests count exactly which backends saw which correlation IDs,
// without waiting for Application Insights ingestion.
import { toPartitionKey } from './core.js';

const MIN_PREFIX = 8; // avoid accidental full-table scans

export function createMemoryStore() {
  const items = [];
  return {
    kind: 'memory',
    async add(receipt) {
      items.push({ ...receipt });
    },
    async list({ correlationId, correlationPrefix } = {}) {
      return items.filter((r) =>
        correlationId ? r.correlationId === correlationId : r.correlationId.startsWith(correlationPrefix),
      );
    },
  };
}

export async function createTableStore(connectionString, tableName = 'receipts') {
  const { TableClient, odata } = await import('@azure/data-tables');
  const client = TableClient.fromConnectionString(connectionString, tableName);
  let ready;
  const ensure = () =>
    (ready ??= client.createTable().catch((e) => {
      if (e?.statusCode !== 409) {
        ready = undefined;
        throw e;
      }
    }));

  return {
    kind: 'table',
    async add(r) {
      await ensure();
      await client.createEntity({
        partitionKey: toPartitionKey(r.correlationId),
        rowKey: `${r.backend}_${r.receivedAt}_${r.id.slice(0, 8)}`,
        ...r,
        mirrorOf: r.mirrorOf ?? '',
      });
    },
    async list({ correlationId, correlationPrefix } = {}) {
      await ensure();
      const filter = correlationId
        ? odata`PartitionKey eq ${toPartitionKey(correlationId)}`
        : odata`PartitionKey ge ${toPartitionKey(correlationPrefix)} and PartitionKey lt ${
            toPartitionKey(correlationPrefix) + '~'
          }`;
      const out = [];
      for await (const e of client.listEntities({ queryOptions: { filter } })) {
        const { partitionKey, rowKey, etag, timestamp, ...rest } = e;
        out.push({ ...rest, mirrorOf: rest.mirrorOf || null });
      }
      return out;
    },
  };
}

let singleton;
export function getStore(env = process.env) {
  singleton ??= env.RECEIPTS_TABLE_CONNECTION
    ? createTableStore(env.RECEIPTS_TABLE_CONNECTION)
    : Promise.resolve(createMemoryStore());
  return singleton;
}

/** Shared query handler for GET receipts. */
export async function queryReceipts(store, { correlationId, correlationPrefix }) {
  if (!correlationId && !(correlationPrefix && correlationPrefix.length >= MIN_PREFIX)) {
    return {
      status: 400,
      body: { error: `provide correlationId or correlationPrefix (>= ${MIN_PREFIX} chars)` },
    };
  }
  const receipts = await store.list({ correlationId, correlationPrefix });
  receipts.sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
  return { status: 200, body: { count: receipts.length, receipts } };
}
