const { MongoClient } = require('mongodb');

/**
 * Single-collection JSON DB adapter tuned for MongoDB Atlas Free Tier (M0):
 * - Tiny connection pool (maxPoolSize: 5, minPoolSize: 0)
 * - Compound indexes for account, UID, timestamp, seen/flagged, and TTL auto-cleanup
 * - Field projection support so list/stats queries skip heavy body/HTML payloads
 * - Seamless in-memory fallback with identical interface when MONGODB_URI is unset
 */

function deepClone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function projectDoc(doc, projection) {
  if (!doc || !projection || typeof projection !== 'object') return deepClone(doc);
  const entries = Object.entries(projection);
  if (entries.length === 0) return deepClone(doc);

  const hasIncludes = entries.some(([k, v]) => k !== '_id' && v);
  if (hasIncludes) {
    const out = {};
    if (projection._id !== 0 && '_id' in doc) {
      out._id = deepClone(doc._id);
    }
    for (const [k, v] of entries) {
      if (v && k in doc) {
        out[k] = deepClone(doc[k]);
      }
    }
    return out;
  }

  const out = deepClone(doc);
  for (const [k, v] of entries) {
    if (!v) {
      delete out[k];
    }
  }
  return out;
}

function compareRangeValues(val, target) {
  if (typeof val === 'string' && typeof target === 'string') {
    return val < target ? -1 : (val > target ? 1 : 0);
  }
  const nVal = Number(val);
  const nTarget = Number(target);
  if (Number.isNaN(nVal) || Number.isNaN(nTarget)) return null;
  return nVal < nTarget ? -1 : (nVal > nTarget ? 1 : 0);
}

function matchesFilter(doc, filter) {
  if (!filter || typeof filter !== 'object') return true;
  for (const [key, condition] of Object.entries(filter)) {
    if (key === '$or') {
      if (!Array.isArray(condition) || condition.length === 0) return false;
      if (!condition.some((sub) => matchesFilter(doc, sub))) return false;
      continue;
    }
    const val = doc[key];
    if (condition !== null && typeof condition === 'object' && !Array.isArray(condition)) {
      if ('$lt' in condition) {
        const cmp = compareRangeValues(val, condition.$lt);
        if (cmp === null || !(cmp < 0)) return false;
      }
      if ('$lte' in condition) {
        const cmp = compareRangeValues(val, condition.$lte);
        if (cmp === null || !(cmp <= 0)) return false;
      }
      if ('$gt' in condition) {
        const cmp = compareRangeValues(val, condition.$gt);
        if (cmp === null || !(cmp > 0)) return false;
      }
      if ('$gte' in condition) {
        const cmp = compareRangeValues(val, condition.$gte);
        if (cmp === null || !(cmp >= 0)) return false;
      }
      if ('$ne' in condition && val === condition.$ne) return false;
      if ('$in' in condition && (!Array.isArray(condition.$in) || !(condition.$in.includes(val) || (val === undefined && condition.$in.includes(null))))) return false;
    } else if (val !== condition) {
      return false;
    }
  }
  return true;
}

function applyUpdate(doc, update) {
  if (!update || typeof update !== 'object') return doc;
  const next = { ...doc };
  if (update.$set && typeof update.$set === 'object') {
    for (const [k, v] of Object.entries(update.$set)) {
      next[k] = v instanceof Date ? new Date(v.getTime()) : deepClone(v);
    }
  }
  if (update.$setOnInsert && typeof update.$setOnInsert === 'object') {
    for (const [k, v] of Object.entries(update.$setOnInsert)) {
      if (!(k in doc)) {
        next[k] = v instanceof Date ? new Date(v.getTime()) : deepClone(v);
      }
    }
  }
  return next;
}

class MemorySingleCollection {
  constructor() {
    this.docs = new Map();
  }

  _pruneExpired() {
    const now = Date.now();
    for (const [id, doc] of Array.from(this.docs.entries())) {
      if (doc.expiresAt && Number(doc.expiresAt) < now) {
        this.docs.delete(id);
      }
    }
  }

  async findOne(filter, options = {}) {
    this._pruneExpired();
    for (const doc of this.docs.values()) {
      if (matchesFilter(doc, filter)) {
        return projectDoc(doc, options.projection);
      }
    }
    return null;
  }

  async find(filter = {}, options = {}) {
    this._pruneExpired();
    let results = [];
    for (const doc of this.docs.values()) {
      if (matchesFilter(doc, filter)) {
        results.push(doc);
      }
    }
    if (options.sort && typeof options.sort === 'object') {
      const sortEntries = Object.entries(options.sort);
      results.sort((a, b) => {
        for (const [field, dir] of sortEntries) {
          const av = a[field] ?? 0;
          const bv = b[field] ?? 0;
          if (av < bv) return dir < 0 ? 1 : -1;
          if (av > bv) return dir < 0 ? -1 : 1;
        }
        return 0;
      });
    }
    if (options.skip) {
      results = results.slice(options.skip);
    }
    if (options.limit && options.limit > 0) {
      results = results.slice(0, options.limit);
    }
    return results.map((doc) => projectDoc(doc, options.projection));
  }

  async insertOne(doc) {
    const id = doc._id;
    if (!id) throw new Error('Document _id is required');
    if (this.docs.has(id)) {
      throw new Error(`Duplicate _id: ${id}`);
    }
    const stored = { ...deepClone(doc) };
    if (doc.expiresAtDate instanceof Date) {
      stored.expiresAtDate = new Date(doc.expiresAtDate.getTime());
    }
    this.docs.set(id, stored);
    return { insertedId: id };
  }

  async updateOne(filter, update, options = {}) {
    for (const [id, doc] of this.docs.entries()) {
      if (matchesFilter(doc, filter)) {
        const merged = applyUpdate(doc, update);
        merged._id = id;
        this.docs.set(id, merged);
        return { matchedCount: 1, modifiedCount: 1 };
      }
    }
    if (options.upsert) {
      const base = {};
      for (const [k, v] of Object.entries(filter || {})) {
        if (v === null || typeof v !== 'object') {
          base[k] = deepClone(v);
        }
      }
      const next = applyUpdate(base, update);
      if (!next._id) throw new Error('Upsert document requires _id');
      this.docs.set(next._id, next);
      return { matchedCount: 0, modifiedCount: 0, upsertedId: next._id };
    }
    return { matchedCount: 0, modifiedCount: 0 };
  }

  async deleteOne(filter) {
    for (const [id, doc] of this.docs.entries()) {
      if (matchesFilter(doc, filter)) {
        this.docs.delete(id);
        return { deletedCount: 1 };
      }
    }
    return { deletedCount: 0 };
  }

  async deleteMany(filter) {
    let deletedCount = 0;
    for (const [id, doc] of Array.from(this.docs.entries())) {
      if (matchesFilter(doc, filter)) {
        this.docs.delete(id);
        deletedCount += 1;
      }
    }
    return { deletedCount };
  }

  async countDocuments(filter = {}) {
    this._pruneExpired();
    let count = 0;
    for (const doc of this.docs.values()) {
      if (matchesFilter(doc, filter)) count += 1;
    }
    return count;
  }

  async bulkWrite(ops = []) {
    let matchedCount = 0;
    let modifiedCount = 0;
    let upsertedCount = 0;
    for (const op of ops) {
      if (op.updateOne) {
        const res = await this.updateOne(op.updateOne.filter, op.updateOne.update, {
          upsert: Boolean(op.updateOne.upsert),
        });
        matchedCount += res.matchedCount || 0;
        modifiedCount += res.modifiedCount || 0;
        if (res.upsertedId) upsertedCount += 1;
      } else if (op.deleteOne) {
        await this.deleteOne(op.deleteOne.filter);
      }
    }
    return { matchedCount, modifiedCount, upsertedCount };
  }

  async getCacheStorageStats(quotaBytes = 512 * 1024 * 1024) {
    this._pruneExpired();
    let messageCount = 0;
    let usedBytes = 0;
    let dbStorageBytes = 0;
    for (const doc of this.docs.values()) {
      const size = Buffer.byteLength(JSON.stringify(doc), 'utf8');
      dbStorageBytes += size;
      if (doc.type === 'message') {
        messageCount += 1;
        usedBytes += size;
      }
    }
    return {
      messageCount,
      usedBytes,
      dbStorageBytes,
      totalBytes: quotaBytes,
    };
  }
}

class MongoSingleCollection {
  constructor(collection, db = null) {
    this.collection = collection;
    this.db = db;
  }

  async findOne(filter, options = {}) {
    return this.collection.findOne(filter, options);
  }

  async find(filter = {}, options = {}) {
    let cursor = this.collection.find(filter, options.projection ? { projection: options.projection } : undefined);
    if (options.sort) cursor = cursor.sort(options.sort);
    if (options.skip) cursor = cursor.skip(options.skip);
    if (options.limit && options.limit > 0) cursor = cursor.limit(options.limit);
    return cursor.toArray();
  }

  async insertOne(doc) {
    return this.collection.insertOne(doc);
  }

  async updateOne(filter, update, options = {}) {
    return this.collection.updateOne(filter, update, options);
  }

  async deleteOne(filter) {
    return this.collection.deleteOne(filter);
  }

  async deleteMany(filter) {
    return this.collection.deleteMany(filter);
  }

  async countDocuments(filter = {}) {
    return this.collection.countDocuments(filter);
  }

  async bulkWrite(ops = [], options = { ordered: false }) {
    if (!Array.isArray(ops) || ops.length === 0) {
      return { matchedCount: 0, modifiedCount: 0, upsertedCount: 0 };
    }
    return this.collection.bulkWrite(ops, options);
  }

  async getCacheStorageStats(quotaBytes = 512 * 1024 * 1024) {
    let messageCount = 0;
    let usedBytes = 0;

    try {
      const agg = await this.collection.aggregate([
        { $match: { type: 'message' } },
        {
          $group: {
            _id: null,
            count: { $sum: 1 },
            bytes: { $sum: { $bsonSize: '$$ROOT' } },
          },
        },
      ]).toArray();
      if (agg[0]) {
        messageCount = Number(agg[0].count || 0);
        usedBytes = Number(agg[0].bytes || 0);
      }
    } catch {
      // Fallback for older MongoDB versions without $bsonSize
      const docs = await this.collection.find({ type: 'message' }).toArray();
      messageCount = docs.length;
      for (const doc of docs) {
        usedBytes += Buffer.byteLength(JSON.stringify(doc), 'utf8');
      }
    }

    let dbStorageBytes = usedBytes;
    if (this.db && typeof this.db.command === 'function') {
      try {
        const stats = await this.db.command({ dbStats: 1 });
        const dataSize = Number(stats.dataSize || 0);
        const indexSize = Number(stats.indexSize || 0);
        if (dataSize + indexSize > 0) {
          dbStorageBytes = dataSize + indexSize;
        }
      } catch {
        // Ignore if user role lacks dbStats permission
      }
    }

    return {
      messageCount,
      usedBytes,
      dbStorageBytes,
      totalBytes: quotaBytes,
    };
  }
}

function createMemoryDatabase() {
  const store = new MemorySingleCollection();
  return {
    mode: 'memory',
    collectionName: process.env.MONGODB_COLLECTION || 'mail_vault',
    collection: store,
    close: async () => {},
  };
}

async function connectDatabase() {
  const uri = (process.env.MONGODB_URI || '').trim();
  const dbName = (process.env.MONGODB_DB_NAME || 'mailpulse').trim();
  const collectionName = (process.env.MONGODB_COLLECTION || 'mail_vault').trim();

  if (!uri) {
    return createMemoryDatabase();
  }

  try {
    // Tuned conservatively for MongoDB Atlas Free Tier (M0):
    // maxPoolSize=5 avoids exhausting the 500-connection limit across restarts/workers
    const client = new MongoClient(uri, {
      maxPoolSize: 5,
      minPoolSize: 0,
      maxIdleTimeMS: 30000,
      serverSelectionTimeoutMS: 5000,
      socketTimeoutMS: 20000,
      retryWrites: true,
    });
    await client.connect();
    const db = client.db(dbName);
    const col = db.collection(collectionName);

    // Compact compound indexes matching every query path (prevents full collection scans on M0)
    await Promise.all([
      col.createIndex({ type: 1, accountId: 1, uid: -1 }),
      col.createIndex({ type: 1, accountId: 1, timestamp: -1 }),
      col.createIndex({ type: 1, accountId: 1, folder: 1, uid: -1 }),
      col.createIndex({ type: 1, accountId: 1, folder: 1, timestamp: -1 }),
      col.createIndex({ type: 1, accountId: 1, seen: 1 }),
      col.createIndex({ type: 1, accountId: 1, flagged: 1 }),
      col.createIndex({ type: 1, email: 1 }),
      // Automatic TTL deletion of expired access sessions & refresh tokens (saves M0 512MB quota)
      col.createIndex({ expiresAtDate: 1 }, { expireAfterSeconds: 0 }),
    ]);

    return {
      mode: 'mongodb',
      dbName,
      collectionName,
      collection: new MongoSingleCollection(col, db),
      close: async () => {
        await client.close();
      },
    };
  } catch (err) {
    console.warn(`MongoDB connection failed (${err.message}). Falling back to in-memory single-collection store.`);
    return createMemoryDatabase();
  }
}

module.exports = {
  connectDatabase,
  createMemoryDatabase,
  MemorySingleCollection,
};
