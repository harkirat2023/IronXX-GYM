/**
 * Minimal in-memory Firestore fake for Phase 2 backend unit tests.
 *
 * Supports the subset used by netlify/lib/membership-service.js:
 *   db.collection(name).doc(id?) / .add(data) / .get()
 *   db.collection(name).where(field, '==', value).limit(n).get()
 *   db.runTransaction(async (tx) => { await tx.get(ref); tx.set(ref, data); ... })
 *
 * Transactions buffer writes and apply them only if the callback resolves,
 * so a thrown MembershipError leaves the store untouched.
 */

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function makeSnapshot(id, data) {
  const exists = data !== undefined;
  return {
    id,
    exists,
    data: () => (exists ? clone(data) : undefined),
  };
}

function makeQuerySnapshot(entries) {
  const docs = entries.map(([id, data]) => makeSnapshot(id, data));
  return { docs, empty: docs.length === 0, size: docs.length };
}

export function createFakeFirestore({ seed = {}, idPrefix = 'auto' } = {}) {
  /** @type {Map<string, Map<string, object>>} */
  const store = new Map();
  const counters = new Map();
  const stats = { docGenerates: 0, sets: 0, updates: 0, adds: 0, transactions: 0 };

  function collectionMap(name) {
    if (!store.has(name)) store.set(name, new Map());
    return store.get(name);
  }

  for (const [colName, docs] of Object.entries(seed || {})) {
    const map = collectionMap(colName);
    const entries = Array.isArray(docs) ? docs.map((d) => [d.id, d]) : Object.entries(docs || {});
    for (const [id, data] of entries) {
      const copy = clone(data || {});
      if (Array.isArray(docs)) delete copy.id;
      map.set(id, copy);
    }
  }

  function nextAutoId(colName) {
    const n = (counters.get(colName) || 0) + 1;
    counters.set(colName, n);
    stats.docGenerates += 1;
    return `${idPrefix}_${colName}_${n}`;
  }

  function assertCollectionName(name) {
    if (typeof name !== 'string' || !name) throw new Error('Collection name is required.');
  }

  function getData(colName, id) {
    return collectionMap(colName).get(id);
  }

  function resolveFieldOps(existing, data) {
    const out = data || {};
    for (const [key, value] of Object.entries(out)) {
      if (value && typeof value === 'object' && value.__op === 'arrayUnion' && Array.isArray(value.values)) {
        const prev = existing && Array.isArray(existing[key]) ? existing[key] : [];
        out[key] = [...prev, ...clone(value.values)];
      }
    }
    return out;
  }

  function writeData(colName, id, data, { merge = false } = {}) {
    const existing = collectionMap(colName).get(id);
    const incoming = resolveFieldOps(existing, clone(data) || {});
    if (merge && existing !== undefined) collectionMap(colName).set(id, { ...existing, ...incoming });
    else collectionMap(colName).set(id, incoming);
  }

  function makeDocRef(colName, id) {
    return {
      __kind: 'doc',
      collectionName: colName,
      id,
      path: `${colName}/${id}`,
      async get() {
        return makeSnapshot(id, getData(colName, id));
      },
      async set(data, options = {}) {
        writeData(colName, id, data || {}, { merge: Boolean(options && options.merge) });
        stats.sets += 1;
        return undefined;
      },
      async update(data) {
        const existing = getData(colName, id);
        if (existing === undefined) throw new Error(`No document to update: ${colName}/${id}`);
        writeData(colName, id, data, { merge: true });
        stats.updates += 1;
        return undefined;
      },
      async delete() {
        collectionMap(colName).delete(id);
        return undefined;
      },
    };
  }

  function queryEntries(colName, filters = [], limitCount = null, order = null, overlay = null) {
    const entriesMap = new Map();
    for (const [id, data] of collectionMap(colName).entries()) entriesMap.set(id, clone(data));
    if (overlay) {
      for (const [path, entry] of overlay.entries()) {
        if (entry.colName !== colName) continue;
        if (entry.op === 'delete') entriesMap.delete(entry.id);
        else if (entry.merge && entriesMap.has(entry.id)) entriesMap.set(entry.id, { ...entriesMap.get(entry.id), ...clone(entry.data) });
        else entriesMap.set(entry.id, clone(entry.data));
      }
    }
    let entries = Array.from(entriesMap.entries());
    for (const [field, op, value] of filters) {
      entries = entries.filter(([, data]) => {
        if (!data) return false;
        const actual = data[field];
        if (op === '==') return actual === value;
        if (op === '>=') return actual >= value;
        if (op === '<=') return actual <= value;
        if (op === '>') return actual > value;
        return actual < value;
      });
    }
    if (order) entries.sort((a, b) => String(a[1]?.[order.field] || '').localeCompare(String(b[1]?.[order.field] || '')) * (order.direction === 'desc' ? -1 : 1));
    if (limitCount !== null) entries = entries.slice(0, Math.max(0, Number(limitCount) || 0));
    return entries.map(([id, data]) => [id, clone(data)]);
  }

  function makeQuery(colName, filters = [], limitCount = null, order = null) {
    return {
      __kind: 'query',
      collectionName: colName,
      filters,
      limitCount,
      order,
      where(field, op, value) {
        if (!['==', '>=', '<=', '>', '<'].includes(op)) throw new Error(`Unsupported fake Firestore operator (got ${op}).`);
        return makeQuery(colName, [...filters, [field, op, value]], limitCount, order);
      },
      limit(n) {
        return makeQuery(colName, filters, n, order);
      },
      orderBy(field, direction = 'asc') {
        return makeQuery(colName, filters, limitCount, { field, direction });
      },
      async get() {
        return makeQuerySnapshot(queryEntries(colName, filters, limitCount, order));
      },
    };
  }

  function collection(name) {
    assertCollectionName(name);
    const col = makeQuery(name, [], null);
    return {
      ...col,
      doc(id) {
        return makeDocRef(name, id === undefined ? nextAutoId(name) : String(id));
      },
      async add(data) {
        const id = nextAutoId(name);
        writeData(name, id, data || {});
        stats.adds += 1;
        return makeDocRef(name, id);
      },
    };
  }

  let txChain = Promise.resolve();
  async function runTransaction(fn) {
    if (typeof fn !== 'function') throw new Error('runTransaction requires a callback.');
    const execute = async () => {
      stats.transactions += 1;
      const pending = new Map(); // path -> { op, data, merge, colName, id }
      const tx = {
        async get(ref) {
          if (ref && ref.__kind === 'query') {
            // Firestore allows query reads inside transactions as long as they
            // happen before the first write. Reflect any staged state too.
            return makeQuerySnapshot(queryEntries(ref.collectionName, ref.filters, ref.limitCount, ref.order, pending));
          }
          if (!ref || ref.__kind !== 'doc') throw new Error('Transaction get requires a document reference.');
          const key = `${ref.collectionName}/${ref.id}`;
          const staged = pending.get(key);
          if (staged) {
            if (staged.op === 'delete') return makeSnapshot(ref.id, undefined);
            const existing = getData(ref.collectionName, ref.id);
            const data = staged.merge && existing !== undefined ? { ...existing, ...staged.data } : staged.data;
            return makeSnapshot(ref.id, data);
          }
          return makeSnapshot(ref.id, getData(ref.collectionName, ref.id));
        },
        set(ref, data, options = {}) {
          if (!ref || ref.__kind !== 'doc') throw new Error('Transaction set requires a document reference.');
          pending.set(`${ref.collectionName}/${ref.id}`, {
            op: 'set',
            colName: ref.collectionName,
            id: ref.id,
            data: clone(data || {}),
            merge: Boolean(options && options.merge),
          });
        },
        update(ref, data) {
          if (!ref || ref.__kind !== 'doc') throw new Error('Transaction update requires a document reference.');
          pending.set(`${ref.collectionName}/${ref.id}`, {
            op: 'update',
            colName: ref.collectionName,
            id: ref.id,
            data: clone(data || {}),
            merge: true,
          });
        },
        delete(ref) {
          if (!ref || ref.__kind !== 'doc') throw new Error('Transaction delete requires a document reference.');
          pending.set(`${ref.collectionName}/${ref.id}`, {
            op: 'delete',
            colName: ref.collectionName,
            id: ref.id,
          });
        },
      };

      const result = await fn(tx);
      // Commit only after the callback resolves.
      for (const entry of pending.values()) {
        if (entry.op === 'delete') {
          collectionMap(entry.colName).delete(entry.id);
        } else if (entry.merge) {
          const existing = getData(entry.colName, entry.id);
          if (existing === undefined) {
            throw new Error(`No document to update: ${entry.colName}/${entry.id}`);
          }
          writeData(entry.colName, entry.id, entry.data, { merge: true });
        } else {
          writeData(entry.colName, entry.id, entry.data);
        }
      }
      return result;
    };
    const next = txChain.then(execute, execute);
    txChain = next.then(() => undefined, () => undefined);
    return next;
  }

  /** Plain-object copy of the whole store, for assertions. */
  function dump() {
    const out = {};
    for (const [colName, docs] of store) {
      if (docs.size === 0) continue; // Firestore has no empty collections
      out[colName] = {};
      for (const [id, data] of docs) out[colName][id] = clone(data);
    }
    return out;
  }

  function count(colName) {
    return collectionMap(colName).size;
  }

  function reset(newSeed = {}) {
    store.clear();
    counters.clear();
    Object.assign(stats, { docGenerates: 0, sets: 0, updates: 0, adds: 0, transactions: 0 });
    for (const [colName, docs] of Object.entries(newSeed || {})) {
      const map = collectionMap(colName);
      const entries = Array.isArray(docs) ? docs.map((d) => [d.id, d]) : Object.entries(docs || {});
      for (const [id, data] of entries) {
        const copy = clone(data || {});
        if (Array.isArray(docs)) delete copy.id;
        map.set(id, copy);
      }
    }
  }

  return {
    collection,
    runTransaction,
    dump,
    count,
    reset,
    stats,
    _store: store,
  };
}
