const { DatabaseSync } = require('node:sqlite');
const { mkdirSync, chmodSync } = require('node:fs');
const { dirname } = require('node:path');

const FIELDS = new Set(['expiresAt', 'traceId', 'status', 'cleaned']);

function createDatabase(filename) {
  if (filename !== ':memory:') mkdirSync(dirname(filename), { recursive: true, mode: 0o700 });
  const database = new DatabaseSync(filename);
  if (filename !== ':memory:') chmodSync(filename, 0o600);
  database.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS documents (collection TEXT NOT NULL, id TEXT NOT NULL,
      data TEXT NOT NULL CHECK(json_valid(data)), PRIMARY KEY(collection,id));
    CREATE INDEX IF NOT EXISTS document_expiry ON documents(collection,json_extract(data,'$.expiresAt'));
    CREATE INDEX IF NOT EXISTS document_trace ON documents(collection,json_extract(data,'$.traceId'));
    CREATE INDEX IF NOT EXISTS document_cleanup ON documents(collection,json_extract(data,'$.status'),json_extract(data,'$.cleaned'));`);
  const read = database.prepare('SELECT data FROM documents WHERE collection=? AND id=?');
  const write = database.prepare('INSERT INTO documents(collection,id,data) VALUES(?,?,?) ON CONFLICT(collection,id) DO UPDATE SET data=excluded.data');
  const remove = database.prepare('DELETE FROM documents WHERE collection=? AND id=?');
  let queue = Promise.resolve();
  let closed = false;
  function serialize(action) {
    if (closed) return Promise.reject(new Error('DATABASE_CLOSED'));
    const result = queue.then(action);
    queue = result.catch(() => {});
    return result;
  }
  function collection(name, transaction = false) {
    if (typeof name !== 'string' || !/^[a-z_]{1,80}$/.test(name)) throw new Error('INVALID_COLLECTION');
    const run = (action) => transaction ? Promise.resolve().then(action) : serialize(action);
    return {
      doc(id) {
        if (typeof id !== 'string' || !id.length || id.length > 256) throw new Error('INVALID_ID');
        return {
          async get() {
            return run(() => {
              const row = read.get(name, id);
              if (!row) throw new Error('document does not exist');
              return { data: { ...JSON.parse(row.data), _id: id } };
            });
          },
          async set({ data }) {
            return run(() => {
              const record = { ...data }; delete record._id;
              write.run(name, id, JSON.stringify(record));
              return { updated: 1 };
            });
          },
          async remove() { return run(() => ({ deleted: Number(remove.run(name, id).changes) })); },
        };
      },
      where(query) {
        const parameters = [name];
        const predicates = Object.entries(query).map(([field, value]) => {
          if (!FIELDS.has(field)) throw new Error('INVALID_QUERY_FIELD');
          const column = `json_extract(data,'$.${field}')`;
          if (value && value.operator === 'lte') { parameters.push(value.value); return `${column}<=?`; }
          if (value && value.operator === 'in') {
            if (!Array.isArray(value.value) || !value.value.length || value.value.length > 20) throw new Error('INVALID_QUERY');
            parameters.push(...value.value);
            return `${column} IN (${value.value.map(() => '?').join(',')})`;
          }
          parameters.push(typeof value === 'boolean' ? Number(value) : value);
          return `${column}=?`;
        });
        return { limit(count) {
          if (!Number.isInteger(count) || count < 1 || count > 1000) throw new Error('INVALID_LIMIT');
          return { get: () => run(() => ({ data: database.prepare(`SELECT id,data FROM documents WHERE collection=?${predicates.length ? ' AND ' + predicates.join(' AND ') : ''} LIMIT ?`)
            .all(...parameters, count).map((row) => ({ ...JSON.parse(row.data), _id: row.id })) })) };
        } };
      },
    };
  }
  return {
    collection,
    command: { lte: (value) => ({ operator: 'lte', value }), in: (value) => ({ operator: 'in', value }) },
    runTransaction(action) {
      return serialize(async () => {
        database.exec('BEGIN IMMEDIATE');
        try {
          const transaction = { collection: (name) => collection(name, true), get: (ref) => ref.get(), set: (ref, data) => ref.set({ data }) };
          const result = await action(transaction);
          database.exec('COMMIT');
          return result;
        } catch (error) { database.exec('ROLLBACK'); throw error; }
      });
    },
    async close() { closed = true; await queue; database.close(); },
  };
}

module.exports = { createDatabase };
