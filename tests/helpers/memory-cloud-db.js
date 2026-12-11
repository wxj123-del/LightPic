// Serializable database double: production store code owns all quota and lease decisions.
module.exports = function memoryCloudDb(names) {
  const data = Object.fromEntries(names.map((name) => [name, new Map()]));
  const copy = (value) => structuredClone(value);
  let queue = Promise.resolve();
  function collection(tables, name) {
    if (!tables[name]) throw new Error('collection does not exist');
    return {
      doc(id) {
        return {
          _collection: name,
          _id: id,
          async get() {
            if (!tables[name].has(id)) throw new Error('document does not exist');
            return { data: copy(tables[name].get(id)) };
          },
          async set({ data: record }) { tables[name].set(id, { ...copy(record), _id: id }); },
          async remove() { tables[name].delete(id); },
        };
      },
      where(query) {
        return { limit(count) {
          return { async get() {
            const entries = Array.from(tables[name].values()).filter((entry) => Object.entries(query).every(([key, value]) => {
              if (value && value.operator === 'lte') return entry[key] <= value.value;
              if (value && value.operator === 'in') return value.value.includes(entry[key]);
              return entry[key] === value;
            }));
            return { data: copy(entries.slice(0, count)) };
          } };
        } };
      },
    };
  }
  const db = {
    collection: (name) => collection(data, name),
    command: { lte: (value) => ({ operator: 'lte', value }), in: (value) => ({ operator: 'in', value }) },
    runTransaction(fn) {
      const running = queue.then(async () => {
        const snapshot = copy(data);
        const transaction = {
          collection: (name) => collection(snapshot, name),
          async get(ref) {
            return ref.get();
          },
          async set(ref, record) {
            return ref.set({ data: record });
          },
        };
        const result = await fn(transaction);
        Object.assign(data, snapshot);
        return result;
      });
      queue = running.catch(() => {});
      return running;
    },
  };
  return { db, data };
};
