require('dotenv').config();
const express = require('express');
const { createServer } = require('node:http');
const crypto = require('node:crypto');
const path = require('node:path');
const { Server: SocketIOServer } = require('socket.io');

const { connectDatabase } = require('./src/lib/db');
const {
  hashPassword,
  verifyPassword,
  safeEqualText,
  encryptSecret,
  createSessionToken,
  hashToken,
  createId,
  isPersistentCredentialsKeySet,
} = require('./src/lib/crypto');
const {
  isValidEmail,
  normalizeAppPassword,
  pickAccountColor,
  sanitizeImapHost,
  sanitizeImapPort,
  assertPublicImapHost,
  serializeJsonForScript,
  MAX_PINNED_ACCOUNTS,
  AUTO_SYNC_MIN_INTERVAL_MS,
  isSyncedRecently,
  isAccountDeleted,
  sortAccountsForDisplay,
  sortDeletedAccounts,
  sanitizeAccountForClient,
  sanitizeMessageSummary,
  mergeLatestPerAccount,
  matchesSearchQuery,
  paginateHistoryChunk,
  parseCorsOrigins,
  isAllowedCorsOrigin,
  normalizeFolder,
  resolveFolderFilter,
  MAX_CATCHUP_FETCH_PER_SYNC,
} = require('./src/lib/mail-utils');
const {
  formatImapError,
  verifyImapConnection,
  fetchMessagesFromImap,
  syncCatchUpFromImap,
  searchMessagesOnImap,
  deleteMessageOnImap,
  restoreMessageOnImap,
} = require('./src/lib/imap-service');

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const ROOT_DIR = process.cwd();
const ALLOWED_CORS_ORIGINS = parseCorsOrigins(process.env.CORS_ORIGINS || '');

// Token lifetimes (short-lived in-memory access token + long-lived rotating HttpOnly refresh cookie)
const ACCESS_TTL_MS = 1000 * 60 * 15; // 15 minutes
const REFRESH_TTL_MS = 1000 * 60 * 60 * 24 * 30; // 30 days
const REFRESH_COOKIE_NAME = 'mp_refresh';

// MongoDB Atlas Free Tier (M0) & Gmail IMAP Rate-Limit Guards
const SYNC_COOLDOWN_MS = Math.max(5000, Number(process.env.SYNC_COOLDOWN_MS) || 30000);
const LIVE_SEARCH_COOLDOWN_MS = 15000;
const REFRESH_ALL_STAGGER_MS = 400;
const MAX_CACHED_MESSAGES_PER_ACCOUNT = Math.max(30, Number(process.env.MAX_CACHED_MESSAGES_PER_ACCOUNT) || 200);
const STATS_CACHE_TTL_MS = 15000;
const SESSION_CACHE_TTL_MS = 60000;
const UI_PREFS_ID = 'prefs:ui';
const CACHE_OTP_ID = 'otp:clear_cache';
const ACCOUNT_DELETE_OTP_PREFIX = 'otp:delete_account:';
const CACHE_OTP_TTL_MS = 2 * 60 * 1000;
const CACHE_OTP_MAX_ATTEMPTS = 5;
const DB_STORAGE_LIMIT_BYTES = Math.max(1, Number(process.env.MONGODB_STORAGE_LIMIT_MB) || 512) * 1024 * 1024;
const ACCOUNTS_CACHE_TTL_MS = 30000;

// MongoDB projection to exclude heavy email body/HTML from list & count queries (saves M0 egress)
const MESSAGE_SUMMARY_PROJECTION = { text: 0, htmlSafe: 0 };

function parseCookies(cookieHeader) {
  const result = {};
  if (typeof cookieHeader !== 'string' || !cookieHeader) return result;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      result[key] = decodeURIComponent(val);
    } catch {
      result[key] = val;
    }
  }
  return result;
}

function isHttpsRequest(req) {
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return forwardedProto === 'https' || Boolean(req.secure);
}

function emitRefreshCookie(req, res, token) {
  const maxAgeSec = Math.floor(REFRESH_TTL_MS / 1000);
  const secure = isHttpsRequest(req);
  const parts = [
    `${REFRESH_COOKIE_NAME}=${encodeURIComponent(token)}`,
    `Max-Age=${maxAgeSec}`,
    'Path=/',
    'HttpOnly',
  ];
  if (secure) {
    parts.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearRefreshCookie(req, res) {
  const secure = isHttpsRequest(req);
  const parts = [
    `${REFRESH_COOKIE_NAME}=`,
    'Max-Age=0',
    'Path=/',
    'HttpOnly',
  ];
  if (secure) {
    parts.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

function verifySameOriginOrHeader(req) {
  // Custom header blocks cross-site HTML form submissions
  const custom = String(req.headers['x-requested-with'] || '');
  if (custom === 'MailPulse') return true;

  const origin = req.headers.origin;
  if (!origin) return false;
  const expectedHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().toLowerCase();
  try {
    const parsed = new URL(origin);
    if (parsed.host.toLowerCase() === expectedHost) return true;
    return isAllowedCorsOrigin(origin, ALLOWED_CORS_ORIGINS);
  } catch {
    return false;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function startServer() {
  const db = await connectDatabase();
  const col = db.collection;

  // In-memory read caches to keep MongoDB Atlas M0 ops/sec & egress minimal
  const sessionCache = new Map(); // tokenHash -> { session, cachedAt }
  let accountsCache = { data: null, expiresAt: 0 };
  let statsCache = { data: null, expiresAt: 0 };

  // Gmail IMAP rate-limit & concurrency guards
  const syncInFlight = new Set(); // accountId
  const lastSyncAttemptAt = new Map(); // `${accountId}:${folder}` -> timestamp ms
  const lastLiveSearchAt = new Map(); // `${accountId}:${folder}` -> timestamp ms

  function buildFolderDbFilter(accountId, filter = 'all') {
    const resolved = resolveFolderFilter(filter);
    const dbFilter = { type: 'message' };
    if (accountId) {
      dbFilter.accountId = accountId;
    }
    if (resolved.folder === 'inbox') {
      // Match both tagged 'inbox' docs and legacy cached docs missing the folder field
      dbFilter.folder = { $in: ['inbox', null] };
    } else {
      dbFilter.folder = resolved.folder;
    }
    if (resolved.seen !== undefined) dbFilter.seen = resolved.seen;
    if (resolved.flagged !== undefined) dbFilter.flagged = resolved.flagged;
    return { dbFilter, folder: resolved.folder };
  }

  function invalidateDataCaches() {
    accountsCache = { data: null, expiresAt: 0 };
    statsCache = { data: null, expiresAt: 0 };
  }

  function invalidateSessionCaches() {
    sessionCache.clear();
  }

  const app = express();
  app.disable('x-powered-by');
  const httpServer = createServer(app);
  const io = new SocketIOServer(httpServer, {
    cors: ALLOWED_CORS_ORIGINS.size > 0
      ? {
          origin: Array.from(ALLOWED_CORS_ORIGINS),
          credentials: true,
          methods: ['GET', 'POST'],
        }
      : {
          origin: false,
        },
  });

  app.set('view engine', 'ejs');
  app.set('views', path.join(ROOT_DIR, 'views'));

  // Baseline HTTP security headers (iframe-safe; no X-Frame-Options)
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    next();
  });

  // Strict allowlist CORS (same-origin only by default; enable cross-origin via CORS_ORIGINS)
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (!origin) return next();

    res.setHeader('Vary', 'Origin');

    const expectedHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().toLowerCase();
    let isSameOrigin = false;
    let normalizedOrigin = '';
    try {
      const parsed = new URL(origin);
      normalizedOrigin = parsed.origin.toLowerCase();
      isSameOrigin = parsed.host.toLowerCase() === expectedHost;
    } catch {
      return req.method === 'OPTIONS' ? res.status(403).end() : next();
    }

    if (isSameOrigin) {
      return next();
    }

    if (isAllowedCorsOrigin(normalizedOrigin, ALLOWED_CORS_ORIGINS)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');
      res.setHeader('Access-Control-Max-Age', '600');
      if (req.method === 'OPTIONS') {
        return res.status(204).end();
      }
      return next();
    }

    if (req.method === 'OPTIONS') {
      return res.status(403).json({ error: 'Origin not allowed by CORS policy.' });
    }
    return next();
  });

  app.use(express.json({ limit: '256kb' }));
  app.use(express.urlencoded({ extended: true, limit: '64kb' }));
  app.use(express.static(path.join(ROOT_DIR, 'public')));

  // Simple in-memory sliding-window rate limiter for auth endpoints
  const authAttemptMap = new Map();
  const AUTH_WINDOW_MS = 15 * 60 * 1000;
  const AUTH_MAX_ATTEMPTS = 10;

  function checkAuthRateLimit(req, res, next) {
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    const key = forwarded || req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    const entry = authAttemptMap.get(key);
    if (!entry || entry.resetAt < now) {
      authAttemptMap.set(key, { count: 1, resetAt: now + AUTH_WINDOW_MS });
      return next();
    }
    entry.count += 1;
    if (entry.count > AUTH_MAX_ATTEMPTS) {
      const retrySec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retrySec));
      return res.status(429).json({
        error: `Too many authentication attempts. Please try again in ${Math.ceil(retrySec / 60)} minute(s).`,
      });
    }
    next();
  }

  function clearAuthRateLimit(req) {
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    const key = forwarded || req.socket.remoteAddress || 'unknown';
    authAttemptMap.delete(key);
  }

  // Serve Alpine.js locally from node_modules (zero external CDN dependency)
  app.get('/vendor/alpine.min.js', (_req, res) => {
    res.sendFile(path.join(ROOT_DIR, 'node_modules', 'alpinejs', 'dist', 'cdn.min.js'));
  });

  // --- Token & Session Helpers (Access + Rotating Refresh) ---
  async function issueTokenPair(req, res, adminId, rotatedFrom = null) {
    const now = Date.now();

    const accessToken = createSessionToken();
    const accessHash = hashToken(accessToken);
    const accessExpiresAt = now + ACCESS_TTL_MS;
    const accessDoc = {
      _id: `session:${accessHash}`,
      type: 'session',
      tokenHash: accessHash,
      adminId,
      createdAt: now,
      expiresAt: accessExpiresAt,
      expiresAtDate: new Date(accessExpiresAt),
    };

    const refreshToken = createSessionToken();
    const refreshHash = hashToken(refreshToken);
    const refreshExpiresAt = now + REFRESH_TTL_MS;
    const refreshDoc = {
      _id: `refresh:${refreshHash}`,
      type: 'refresh_token',
      tokenHash: refreshHash,
      adminId,
      rotatedFrom,
      createdAt: now,
      expiresAt: refreshExpiresAt,
      expiresAtDate: new Date(refreshExpiresAt),
    };

    await Promise.all([col.insertOne(accessDoc), col.insertOne(refreshDoc)]);
    sessionCache.set(accessHash, { session: accessDoc, cachedAt: now });
    emitRefreshCookie(req, res, refreshToken);

    return {
      token: accessToken,
      adminId,
      expiresAt: accessExpiresAt,
      expiresInMs: ACCESS_TTL_MS,
    };
  }

  async function validateSessionToken(rawToken) {
    if (!rawToken || typeof rawToken !== 'string' || rawToken.length < 20) {
      return null;
    }
    const tokenHash = hashToken(rawToken);
    const now = Date.now();

    const cached = sessionCache.get(tokenHash);
    if (cached && now - cached.cachedAt < SESSION_CACHE_TTL_MS) {
      if (Number(cached.session.expiresAt) >= now) {
        return cached.session;
      }
      sessionCache.delete(tokenHash);
      return null;
    }

    const session = await col.findOne({ _id: `session:${tokenHash}`, type: 'session' });
    if (!session) return null;
    if (Number(session.expiresAt) < now) {
      await col.deleteOne({ _id: `session:${tokenHash}` });
      sessionCache.delete(tokenHash);
      return null;
    }
    sessionCache.set(tokenHash, { session, cachedAt: now });
    return session;
  }

  function extractBearerToken(req) {
    const header = req.headers.authorization || '';
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
      return null;
    }
    return header.slice(7).trim();
  }

  async function requireAuth(req, res, next) {
    try {
      const token = extractBearerToken(req);
      const session = await validateSessionToken(token);
      if (!session) {
        return res.status(401).json({ error: 'Authentication required' });
      }
      req.admin = { adminId: session.adminId, tokenHash: session.tokenHash };
      next();
    } catch {
      return res.status(401).json({ error: 'Invalid session' });
    }
  }

  function getEnvAdminCredentials() {
    const envId = (process.env.ADMIN_ID || '').trim();
    const envPass = process.env.ADMIN_PASSWORD || '';
    if (envPass) {
      return { adminId: envId || 'admin', password: envPass };
    }
    return null;
  }

  async function getAuthState() {
    const envCreds = getEnvAdminCredentials();
    if (envCreds) {
      return {
        setupRequired: false,
        authSource: 'env',
        dbMode: db.mode,
        collectionName: db.collectionName,
        hasPersistentKey: isPersistentCredentialsKeySet(),
        syncCooldownSec: Math.round(SYNC_COOLDOWN_MS / 1000),
      };
    }
    const adminDoc = await col.findOne({ _id: 'config:admin', type: 'admin_config' });
    return {
      setupRequired: !adminDoc,
      authSource: adminDoc ? 'db' : 'none',
      dbMode: db.mode,
      collectionName: db.collectionName,
      hasPersistentKey: isPersistentCredentialsKeySet(),
      syncCooldownSec: Math.round(SYNC_COOLDOWN_MS / 1000),
    };
  }

  // Indexed & cached account counts (zero full-collection message scans!)
  async function getAccountsWithCounts(forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && accountsCache.data && accountsCache.expiresAt > now) {
      return accountsCache.data;
    }

    const accounts = await col.find({ type: 'account', deleted: { $in: [false, null] } }, { sort: { createdAt: 1 } });
    const enriched = await Promise.all(
      accounts.map(async (acc) => {
        const inboxFilter = { type: 'message', accountId: acc.id, folder: { $in: ['inbox', null] } };
        const [indexedCount, unreadCount] = await Promise.all([
          col.countDocuments(inboxFilter),
          col.countDocuments({ ...inboxFilter, seen: false }),
        ]);
        return sanitizeAccountForClient({
          ...acc,
          indexedCount,
          unreadCount,
        });
      }),
    );

    const sorted = sortAccountsForDisplay(enriched);
    accountsCache = { data: sorted, expiresAt: now + ACCOUNTS_CACHE_TTL_MS };
    return sorted;
  }

  async function getDeletedAccountsWithCounts() {
    const accounts = await col.find({ type: 'account', deleted: true });
    const enriched = await Promise.all(
      accounts.map(async (acc) => {
        const indexedCount = await col.countDocuments({ type: 'message', accountId: acc.id });
        return sanitizeAccountForClient({
          ...acc,
          indexedCount,
          unreadCount: 0,
        });
      }),
    );
    return sortDeletedAccounts(enriched);
  }

  async function getAccountMap() {
    const accounts = await getAccountsWithCounts();
    const map = new Map();
    for (const acc of accounts) {
      map.set(acc.id, {
        id: acc.id,
        email: acc.email,
        label: acc.label || acc.email.split('@')[0],
        color: acc.color,
      });
    }
    return map;
  }

  async function pruneOldMessagesIfNeeded(accountId, folder = 'inbox') {
    const safeFolder = normalizeFolder(folder);
    const folderFilter = safeFolder === 'inbox'
      ? { type: 'message', accountId, folder: { $in: ['inbox', null] } }
      : { type: 'message', accountId, folder: safeFolder };

    const total = await col.countDocuments(folderFilter);
    if (total <= MAX_CACHED_MESSAGES_PER_ACCOUNT) return 0;

    const toRemove = total - MAX_CACHED_MESSAGES_PER_ACCOUNT;
    const oldest = await col.find(
      folderFilter,
      { sort: { uid: 1 }, limit: toRemove, projection: { _id: 1 } },
    );
    if (oldest.length === 0) return 0;
    const ids = oldest.map((d) => d._id);
    await col.deleteMany({ _id: { $in: ids } });
    return ids.length;
  }

  async function upsertParsedMessages(account, messages, folder = 'inbox') {
    if (!Array.isArray(messages) || messages.length === 0) return 0;

    const safeFolder = normalizeFolder(folder);
    const ids = messages.map((m) => m._id);
    const messageIds = Array.from(
      new Set(
        messages
          .map((m) => (typeof m.messageId === 'string' ? m.messageId.trim() : ''))
          .filter(Boolean),
      ),
    );

    const existingDocs = await col.find(
      { _id: { $in: ids } },
      { projection: { _id: 1, messageId: 1, mailboxPath: 1, seen: 1, flagged: 1, userModifiedSeen: 1, userModifiedFlagged: 1 } },
    );
    const existingMap = new Map(existingDocs.map((d) => [d._id, d]));

    // Find legacy docs (e.g. old INBOX UIDs) that share an RFC 822 messageId with new All Mail docs
    const dupByMsgIdMap = new Map();
    if (messageIds.length > 0) {
      const { dbFilter: folderFilter } = buildFolderDbFilter(account.id, safeFolder === 'inbox' ? 'all' : safeFolder);
      const dupDocs = await col.find(
        { ...folderFilter, messageId: { $in: messageIds } },
        { projection: { _id: 1, messageId: 1, mailboxPath: 1, seen: 1, flagged: 1, userModifiedSeen: 1, userModifiedFlagged: 1 } },
      );
      for (const doc of dupDocs) {
        if (!doc.messageId) continue;
        const list = dupByMsgIdMap.get(doc.messageId) || [];
        list.push(doc);
        dupByMsgIdMap.set(doc.messageId, list);
      }
    }

    let inserted = 0;
    const ops = [];
    const staleDeleteIds = new Set();
    const nowIso = new Date().toISOString();

    for (const msg of messages) {
      const existing = existingMap.get(msg._id);
      const isSameMessage = Boolean(existing && (!existing.messageId || !msg.messageId || existing.messageId === msg.messageId));
      const sameMsgIdMatches = msg.messageId ? (dupByMsgIdMap.get(msg.messageId) || []) : [];
      const legacyMatch = sameMsgIdMatches.find((d) => d._id !== msg._id);

      for (const dup of sameMsgIdMatches) {
        if (dup._id !== msg._id) {
          staleDeleteIds.add(dup._id);
        }
      }

      if (isSameMessage) {
        const updateSet = {
          seen: existing.userModifiedSeen ? existing.seen : msg.seen,
          flagged: existing.userModifiedFlagged ? existing.flagged : msg.flagged,
          updatedAt: nowIso,
        };
        if (msg.mailboxPath && existing.mailboxPath !== msg.mailboxPath) {
          updateSet.mailboxPath = msg.mailboxPath;
        }
        ops.push({
          updateOne: {
            filter: { _id: msg._id },
            update: { $set: updateSet },
          },
        });
      } else {
        const mergedMsg = legacyMatch
          ? {
              ...msg,
              seen: legacyMatch.userModifiedSeen ? legacyMatch.seen : msg.seen,
              flagged: legacyMatch.userModifiedFlagged ? legacyMatch.flagged : msg.flagged,
              userModifiedSeen: Boolean(legacyMatch.userModifiedSeen),
              userModifiedFlagged: Boolean(legacyMatch.userModifiedFlagged),
            }
          : msg;
        if (!legacyMatch) {
          inserted += 1;
        }
        ops.push({
          updateOne: {
            filter: { _id: msg._id },
            update: {
              $set: { ...mergedMsg, createdAt: nowIso },
            },
            upsert: true,
          },
        });
      }
    }

    for (const staleId of staleDeleteIds) {
      ops.push({ deleteOne: { filter: { _id: staleId } } });
    }

    if (ops.length > 0) {
      await col.bulkWrite(ops, { ordered: false });
    }
    if (inserted > 0) {
      await pruneOldMessagesIfNeeded(account.id, safeFolder);
    }
    return inserted;
  }

  function getFolderCursorFields(account, folder) {
    const safeFolder = normalizeFolder(folder);
    if (safeFolder === 'spam') {
      return {
        lastSyncedAt: account.lastSpamSyncedAt || null,
        lastSyncedUid: account.spamLastSyncedUid ?? null,
        lastMailboxPath: account.spamMailboxPath || null,
        lastUidValidity: account.spamUidValidity || null,
      };
    }
    if (safeFolder === 'trash') {
      return {
        lastSyncedAt: account.lastTrashSyncedAt || null,
        lastSyncedUid: account.trashLastSyncedUid ?? null,
        lastMailboxPath: account.trashMailboxPath || null,
        lastUidValidity: account.trashUidValidity || null,
      };
    }
    return {
      lastSyncedAt: account.lastSyncedAt || null,
      lastSyncedUid: account.lastSyncedUid ?? null,
      lastMailboxPath: account.allMailPath || null,
      lastUidValidity: account.allMailUidValidity || null,
    };
  }

  async function syncAccountLatest(account, limit = 3, { force = false, folder = 'inbox' } = {}) {
    const safeFolder = normalizeFolder(folder);
    const cooldownKey = `${account.id}:${safeFolder}`;

    if (syncInFlight.has(account.id)) {
      return { ok: true, skipped: true, reason: 'Sync already in progress.' };
    }

    const lastAttempt = lastSyncAttemptAt.get(cooldownKey) || 0;
    const elapsed = Date.now() - lastAttempt;
    if (!force && elapsed < SYNC_COOLDOWN_MS) {
      const waitSec = Math.ceil((SYNC_COOLDOWN_MS - elapsed) / 1000);
      return {
        ok: true,
        cached: true,
        reason: `Synced recently. Using cache (next live sync in ${waitSec}s to respect Gmail rate limits).`,
      };
    }

    syncInFlight.add(account.id);
    lastSyncAttemptAt.set(cooldownKey, Date.now());
    io.to('admin').emit('sync:start', { accountId: account.id, email: account.email, scope: 'latest', folder: safeFolder });

    try {
      const cursor = getFolderCursorFields(account, safeFolder);
      const { dbFilter: existingFilter } = buildFolderDbFilter(account.id, safeFolder === 'inbox' ? 'all' : safeFolder);
      const existingEntries = await col.find(existingFilter, {
        projection: { uid: 1, mailboxPath: 1, messageId: 1 },
      });

      const result = await syncCatchUpFromImap(account, {
        folder: safeFolder,
        lastSyncedAt: cursor.lastSyncedAt,
        lastSyncedUid: cursor.lastSyncedUid,
        lastMailboxPath: cursor.lastMailboxPath,
        lastUidValidity: cursor.lastUidValidity,
        existingEntries,
        minLatest: Math.max(1, Math.min(Number(limit) || 3, 25)),
        maxFetch: MAX_CATCHUP_FETCH_PER_SYNC,
        batchSize: 5,
      });
      const newCount = await upsertParsedMessages(account, result.messages, safeFolder);
      const remainingNewCount = Number(result.remainingNewCount || 0);
      const nowIso = new Date().toISOString();

      const accountUpdates = {
        status: 'synced',
        lastError: null,
        updatedAt: nowIso,
      };
      const canAdvanceCursor = remainingNewCount === 0 && result.highestServerUid !== null && Number.isFinite(Number(result.highestServerUid));
      if (safeFolder === 'inbox') {
        accountUpdates.lastSyncedAt = nowIso;
        accountUpdates.totalMessages = result.totalMessages;
        if (result.mailboxPath) accountUpdates.allMailPath = result.mailboxPath;
        if (result.uidValidity) accountUpdates.allMailUidValidity = result.uidValidity;
        if (canAdvanceCursor) accountUpdates.lastSyncedUid = Number(result.highestServerUid);
      } else if (safeFolder === 'spam') {
        accountUpdates.lastSpamSyncedAt = nowIso;
        accountUpdates.spamTotalMessages = result.totalMessages;
        if (result.mailboxPath) accountUpdates.spamMailboxPath = result.mailboxPath;
        if (result.uidValidity) accountUpdates.spamUidValidity = result.uidValidity;
        if (canAdvanceCursor) accountUpdates.spamLastSyncedUid = Number(result.highestServerUid);
      } else if (safeFolder === 'trash') {
        accountUpdates.lastTrashSyncedAt = nowIso;
        accountUpdates.trashTotalMessages = result.totalMessages;
        if (result.mailboxPath) accountUpdates.trashMailboxPath = result.mailboxPath;
        if (result.uidValidity) accountUpdates.trashUidValidity = result.uidValidity;
        if (canAdvanceCursor) accountUpdates.trashLastSyncedUid = Number(result.highestServerUid);
      }

      await col.updateOne(
        { _id: `account:${account.id}` },
        { $set: accountUpdates },
      );

      invalidateDataCaches();
      const accounts = await getAccountsWithCounts(true);
      const singleAccMap = new Map([
        [account.id, { id: account.id, email: account.email, label: account.label, color: account.color }],
      ]);
      const syncedSummaries = Array.isArray(result.messages)
        ? result.messages
            .map((m) => sanitizeMessageSummary(m, singleAccMap))
            .sort((a, b) => (Number(b.timestamp || 0) - Number(a.timestamp || 0)) || (Number(b.uid || 0) - Number(a.uid || 0)))
        : [];
      io.to('admin').emit('sync:complete', {
        accountId: account.id,
        email: account.email,
        folder: safeFolder,
        newCount,
        remainingNewCount,
        skippedCachedCount: Number(result.skippedCachedCount || 0),
        totalMessages: result.totalMessages,
        hasMoreOnServer: result.hasMoreOnServer,
        lastSyncedAt: nowIso,
        accounts,
        messages: syncedSummaries,
      });

      return {
        ok: true,
        folder: safeFolder,
        newCount,
        remainingNewCount,
        skippedCachedCount: Number(result.skippedCachedCount || 0),
        totalMessages: result.totalMessages,
        hasMoreOnServer: result.hasMoreOnServer,
      };
    } catch (err) {
      const message = formatImapError(err);
      const nowIso = new Date().toISOString();
      await col.updateOne(
        { _id: `account:${account.id}` },
        {
          $set: {
            status: 'error',
            lastError: message,
            updatedAt: nowIso,
          },
        },
      );
      invalidateDataCaches();
      const accounts = await getAccountsWithCounts(true);
      io.to('admin').emit('sync:error', {
        accountId: account.id,
        email: account.email,
        folder: safeFolder,
        error: message,
        accounts,
      });
      return { ok: false, error: message };
    } finally {
      syncInFlight.delete(account.id);
    }
  }

  // Socket.IO auth middleware
  io.use(async (socket, next) => {
    try {
      const token = socket.handshake && socket.handshake.auth ? socket.handshake.auth.token : null;
      const session = await validateSessionToken(token);
      if (!session) {
        return next(new Error('Unauthorized'));
      }
      socket.data.adminId = session.adminId;
      next();
    } catch {
      next(new Error('Unauthorized'));
    }
  });

  io.on('connection', (socket) => {
    socket.join('admin');
    socket.emit('connected', { ok: true, dbMode: db.mode, collectionName: db.collectionName });

    socket.on('ping:check', (callback) => {
      if (typeof callback === 'function') {
        callback({ ok: true, timestamp: Date.now() });
      }
    });
  });

  // SSR Entry Page
  app.get('/', async (req, res) => {
    const authState = await getAuthState();
    const cookies = parseCookies(req.headers.cookie || '');
    const clientAuthState = {
      ...authState,
      hasRefreshCookie: Boolean(cookies[REFRESH_COOKIE_NAME]),
    };
    res.render('index', {
      title: 'MailPulse — Multi-Gmail IMAP Hub',
      description: 'Manage multiple Gmail accounts with IMAP sync, fast search, scroll-up history chunks, and live Socket.IO updates.',
      initialAuthState: clientAuthState,
      initialAuthStateJson: serializeJsonForScript(clientAuthState),
    });
  });

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, runtime: 'bun', dbMode: db.mode });
  });

  // --- Auth Endpoints ---
  app.get('/api/auth/status', async (req, res) => {
    const state = await getAuthState();
    const token = extractBearerToken(req);
    const session = token ? await validateSessionToken(token) : null;
    res.json({
      ...state,
      authenticated: Boolean(session),
      adminId: session ? session.adminId : null,
    });
  });

  // Silent persistent login via rotating HttpOnly refresh token cookie
  app.post('/api/auth/refresh', async (req, res) => {
    if (!verifySameOriginOrHeader(req)) {
      return res.status(403).json({ error: 'Invalid origin for token refresh.' });
    }

    const cookies = parseCookies(req.headers.cookie || '');
    const rawRefresh = cookies[REFRESH_COOKIE_NAME];
    if (!rawRefresh || rawRefresh.length < 20) {
      return res.status(401).json({ error: 'No active refresh token.' });
    }

    const refreshHash = hashToken(rawRefresh);
    const doc = await col.findOne({ _id: `refresh:${refreshHash}`, type: 'refresh_token' });
    if (!doc || Number(doc.expiresAt) < Date.now()) {
      if (doc) await col.deleteOne({ _id: `refresh:${refreshHash}` });
      clearRefreshCookie(req, res);
      return res.status(401).json({ error: 'Refresh token expired. Please sign in again.' });
    }

    // Rotate refresh token (delete old hash, issue new pair)
    await col.deleteOne({ _id: `refresh:${refreshHash}` });
    const state = await getAuthState();
    const envCreds = getEnvAdminCredentials();
    const activeAdminId = envCreds ? envCreds.adminId : doc.adminId;
    const pair = await issueTokenPair(req, res, activeAdminId, refreshHash);

    res.json({
      ok: true,
      ...pair,
      authSource: state.authSource,
      dbMode: db.mode,
      collectionName: db.collectionName,
    });
  });

  app.post('/api/auth/setup', checkAuthRateLimit, async (req, res) => {
    const envCreds = getEnvAdminCredentials();
    if (envCreds) {
      return res.status(409).json({ error: 'Admin account is already configured via environment variables.' });
    }
    const existing = await col.findOne({ _id: 'config:admin', type: 'admin_config' });
    if (existing) {
      return res.status(409).json({ error: 'Admin account has already been claimed. Please sign in.' });
    }

    const adminId = String(req.body.adminId || '').trim();
    const password = String(req.body.password || '');
    const confirmPassword = String(req.body.confirmPassword || '');

    if (adminId.length < 3 || adminId.length > 48) {
      return res.status(400).json({ error: 'Admin ID must be between 3 and 48 characters.' });
    }
    if (password.length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters long.' });
    }
    if (password !== confirmPassword) {
      return res.status(400).json({ error: 'Passwords do not match.' });
    }

    const adminDoc = {
      _id: 'config:admin',
      type: 'admin_config',
      adminId,
      passwordHash: hashPassword(password),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    try {
      await col.insertOne(adminDoc);
    } catch {
      return res.status(409).json({ error: 'Admin account was already configured.' });
    }

    const pair = await issueTokenPair(req, res, adminId);
    res.status(201).json({
      ok: true,
      ...pair,
      authSource: 'db',
      dbMode: db.mode,
      collectionName: db.collectionName,
    });
  });

  app.post('/api/auth/login', checkAuthRateLimit, async (req, res) => {
    const adminId = String(req.body.adminId || '').trim();
    const password = String(req.body.password || '');

    if (!adminId || !password) {
      return res.status(400).json({ error: 'Please enter both Admin ID and password.' });
    }

    const envCreds = getEnvAdminCredentials();
    if (envCreds) {
      if (!safeEqualText(adminId, envCreds.adminId) || !safeEqualText(password, envCreds.password)) {
        return res.status(401).json({ error: 'Invalid Admin ID or password.' });
      }
      clearAuthRateLimit(req);
      const pair = await issueTokenPair(req, res, envCreds.adminId);
      return res.json({
        ok: true,
        ...pair,
        authSource: 'env',
        dbMode: db.mode,
        collectionName: db.collectionName,
      });
    }

    const adminDoc = await col.findOne({ _id: 'config:admin', type: 'admin_config' });
    if (!adminDoc) {
      return res.status(403).json({ error: 'No admin account configured yet. Complete first-time setup first.' });
    }
    if (!safeEqualText(adminId, adminDoc.adminId) || !verifyPassword(password, adminDoc.passwordHash)) {
      return res.status(401).json({ error: 'Invalid Admin ID or password.' });
    }

    clearAuthRateLimit(req);
    const pair = await issueTokenPair(req, res, adminDoc.adminId);
    res.json({
      ok: true,
      ...pair,
      authSource: 'db',
      dbMode: db.mode,
      collectionName: db.collectionName,
    });
  });

  app.post('/api/auth/logout', async (req, res) => {
    if (!verifySameOriginOrHeader(req)) {
      return res.status(403).json({ error: 'Invalid origin for logout.' });
    }
    const bearer = extractBearerToken(req);
    if (bearer) {
      const accessHash = hashToken(bearer);
      sessionCache.delete(accessHash);
      await col.deleteOne({ _id: `session:${accessHash}` });
    }
    const cookies = parseCookies(req.headers.cookie || '');
    const rawRefresh = cookies[REFRESH_COOKIE_NAME];
    if (rawRefresh) {
      await col.deleteOne({ _id: `refresh:${hashToken(rawRefresh)}` });
    }
    clearRefreshCookie(req, res);
    res.json({ ok: true });
  });

  app.post('/api/auth/change-password', requireAuth, checkAuthRateLimit, async (req, res) => {
    const envCreds = getEnvAdminCredentials();
    if (envCreds) {
      return res.status(400).json({
        error: 'Admin credentials are managed via environment variables (ADMIN_ID / ADMIN_PASSWORD). Update them in Settings.',
      });
    }

    const currentPassword = String(req.body.currentPassword || '');
    const newPassword = String(req.body.newPassword || '');
    const newAdminId = String(req.body.newAdminId || req.admin.adminId).trim();

    if (newAdminId.length < 3 || newAdminId.length > 48) {
      return res.status(400).json({ error: 'Admin ID must be between 3 and 48 characters.' });
    }
    if (newPassword.length < 6) {
      return res.status(400).json({ error: 'New password must be at least 6 characters.' });
    }

    const adminDoc = await col.findOne({ _id: 'config:admin', type: 'admin_config' });
    if (!adminDoc || !verifyPassword(currentPassword, adminDoc.passwordHash)) {
      return res.status(401).json({ error: 'Current password is incorrect.' });
    }

    await col.updateOne(
      { _id: 'config:admin' },
      {
        $set: {
          adminId: newAdminId,
          passwordHash: hashPassword(newPassword),
          updatedAt: new Date().toISOString(),
        },
      },
    );

    // Revoke ALL active access sessions and refresh tokens across every device
    await Promise.all([
      col.deleteMany({ type: 'session' }),
      col.deleteMany({ type: 'refresh_token' }),
    ]);
    invalidateSessionCaches();
    clearAuthRateLimit(req);

    const pair = await issueTokenPair(req, res, newAdminId);
    res.json({ ok: true, ...pair });
  });

  // --- Accounts CRUD ---
  app.get('/api/accounts', requireAuth, async (_req, res) => {
    const accounts = await getAccountsWithCounts();
    res.json({ accounts });
  });

  app.get('/api/accounts/deleted', requireAuth, async (_req, res) => {
    const deletedAccounts = await getDeletedAccountsWithCounts();
    res.json({ ok: true, deletedAccounts });
  });

  app.post('/api/accounts', requireAuth, async (req, res) => {
    const email = String(req.body.email || '').trim().toLowerCase();
    const rawPassword = String(req.body.appPassword || '');
    const appPassword = normalizeAppPassword(rawPassword);
    const label = String(req.body.label || '').trim().slice(0, 48);
    const host = sanitizeImapHost(req.body.host);
    const port = sanitizeImapPort(req.body.port);
    const secure = req.body.secure !== false;
    const verifyNow = Boolean(req.body.verifyNow);

    if (!isValidEmail(email)) {
      return res.status(400).json({ error: 'Please enter a valid email address.' });
    }
    if (appPassword.length < 6) {
      return res.status(400).json({ error: 'Please enter a valid Gmail App Password (16 characters, spaces optional).' });
    }
    if (!host) {
      return res.status(400).json({ error: 'IMAP host must be a valid domain name (e.g. imap.gmail.com).' });
    }
    try {
      await assertPublicImapHost(host);
    } catch (err) {
      if (String(err.message || '').includes('restricted private or loopback')) {
        return res.status(400).json({ error: formatImapError(err) });
      }
    }

    const duplicate = await col.findOne({ type: 'account', email });
    if (duplicate) {
      if (isAccountDeleted(duplicate)) {
        return res.status(409).json({
          error: 'This email account is in Deleted Accounts. Recover it from Settings instead.',
        });
      }
      return res.status(409).json({ error: 'This email account is already saved.' });
    }

    const existingCount = await col.countDocuments({ type: 'account', deleted: { $in: [false, null] } });
    const id = createId('acc');
    const nowIso = new Date().toISOString();
    const accountDoc = {
      _id: `account:${id}`,
      type: 'account',
      id,
      email,
      label: label || email.split('@')[0],
      host,
      port,
      secure,
      encryptedAppPassword: encryptSecret(appPassword),
      color: req.body.color !== undefined && /^#[0-9a-fA-F]{6}$/.test(String(req.body.color))
        ? String(req.body.color)
        : pickAccountColor(existingCount),
      status: 'idle',
      lastSyncedAt: null,
      lastError: null,
      totalMessages: 0,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    if (verifyNow) {
      try {
        const verified = await verifyImapConnection(accountDoc, appPassword);
        accountDoc.status = 'connected';
        accountDoc.totalMessages = verified.totalMessages;
      } catch (err) {
        return res.status(400).json({ error: formatImapError(err) });
      }
    }

    await col.insertOne(accountDoc);
    invalidateDataCaches();

    const accounts = await getAccountsWithCounts(true);
    const created = accounts.find((a) => a.id === id);
    io.to('admin').emit('account:created', { account: created, accounts });

    if (verifyNow) {
      syncAccountLatest(accountDoc, 3, { force: true }).catch(() => {});
    }

    res.status(201).json({ ok: true, account: created, accounts });
  });

  app.put('/api/accounts/reorder', requireAuth, async (req, res) => {
    const orderedIds = Array.isArray(req.body.orderedIds)
      ? Array.from(new Set(req.body.orderedIds.map((id) => String(id || '').trim()).filter(Boolean)))
      : null;

    if (!orderedIds) {
      return res.status(400).json({ error: 'orderedIds must be an array of account IDs.' });
    }

    const existingAccounts = sortAccountsForDisplay(
      await col.find({ type: 'account', deleted: { $in: [false, null] } }),
    );
    const byId = new Map(existingAccounts.map((acc) => [acc.id, acc]));
    const rankMap = new Map(orderedIds.map((id, idx) => [id, idx]));

    const reorderGroup = (group) => group
      .map((acc, fallbackIdx) => ({
        acc,
        rank: rankMap.has(acc.id) ? rankMap.get(acc.id) : orderedIds.length + fallbackIdx,
      }))
      .sort((a, b) => a.rank - b.rank)
      .map((entry) => entry.acc);

    const pinnedOrdered = reorderGroup(existingAccounts.filter((acc) => Boolean(acc.pinned)));
    const unpinnedOrdered = reorderGroup(existingAccounts.filter((acc) => !acc.pinned));
    const nowIso = new Date().toISOString();

    const ops = [];
    pinnedOrdered.forEach((acc, idx) => {
      if (!byId.has(acc.id)) return;
      ops.push(col.updateOne(
        { _id: `account:${acc.id}`, type: 'account' },
        { $set: { sortOrder: idx, updatedAt: nowIso } },
      ));
    });
    unpinnedOrdered.forEach((acc, idx) => {
      if (!byId.has(acc.id)) return;
      ops.push(col.updateOne(
        { _id: `account:${acc.id}`, type: 'account' },
        { $set: { sortOrder: idx, updatedAt: nowIso } },
      ));
    });

    await Promise.all(ops);
    invalidateDataCaches();

    const accounts = await getAccountsWithCounts(true);
    io.to('admin').emit('account:reordered', { accounts });
    res.json({ ok: true, accounts });
  });

  app.patch('/api/accounts/:id/pin', requireAuth, async (req, res) => {
    const id = String(req.params.id || '').trim();
    const existing = await col.findOne({ _id: `account:${id}`, type: 'account', deleted: { $in: [false, null] } });
    if (!existing) {
      return res.status(404).json({ error: 'Email account not found.' });
    }

    const wantPinned = Boolean(req.body && req.body.pinned);
    const alreadyPinned = Boolean(existing.pinned);
    if (wantPinned === alreadyPinned) {
      const accounts = await getAccountsWithCounts(true);
      const current = accounts.find((a) => a.id === id);
      return res.json({ ok: true, account: current, accounts });
    }

    const nowIso = new Date().toISOString();
    if (wantPinned) {
      const currentPinned = await col.find({ type: 'account', pinned: true, deleted: { $in: [false, null] } });
      if (currentPinned.length >= MAX_PINNED_ACCOUNTS) {
        return res.status(400).json({ error: `You can pin up to ${MAX_PINNED_ACCOUNTS} accounts.` });
      }
      const maxPinnedSort = currentPinned.reduce((max, acc) => {
        const num = Number(acc.sortOrder);
        return Number.isFinite(num) ? Math.max(max, num) : max;
      }, -1);
      await col.updateOne(
        { _id: `account:${id}`, type: 'account' },
        {
          $set: {
            pinned: true,
            pinnedAt: nowIso,
            sortOrder: maxPinnedSort + 1,
            updatedAt: nowIso,
          },
        },
      );
    } else {
      await col.updateOne(
        { _id: `account:${id}`, type: 'account' },
        {
          $set: {
            pinned: false,
            pinnedAt: null,
            sortOrder: null,
            updatedAt: nowIso,
          },
        },
      );
    }

    invalidateDataCaches();
    const accounts = await getAccountsWithCounts(true);
    const updated = accounts.find((a) => a.id === id);
    io.to('admin').emit('account:updated', { account: updated, accounts });
    res.json({ ok: true, account: updated, accounts });
  });

  app.put('/api/accounts/:id', requireAuth, async (req, res) => {
    const id = String(req.params.id || '').trim();
    const existing = await col.findOne({ _id: `account:${id}`, type: 'account', deleted: { $in: [false, null] } });
    if (!existing) {
      return res.status(404).json({ error: 'Email account not found.' });
    }

    const label = req.body.label !== undefined ? String(req.body.label || '').trim().slice(0, 48) : existing.label;
    const host = req.body.host !== undefined ? sanitizeImapHost(req.body.host) : existing.host;
    const port = req.body.port !== undefined ? sanitizeImapPort(req.body.port) : existing.port;
    const secure = req.body.secure !== undefined ? Boolean(req.body.secure) : existing.secure;
    const color = req.body.color !== undefined && /^#[0-9a-fA-F]{6}$/.test(String(req.body.color))
      ? String(req.body.color)
      : existing.color;
    const rawNewPassword = typeof req.body.appPassword === 'string' ? normalizeAppPassword(req.body.appPassword) : '';

    if (!host) {
      return res.status(400).json({ error: 'IMAP host must be a valid domain name (e.g. imap.gmail.com).' });
    }
    if (req.body.host !== undefined) {
      try {
        await assertPublicImapHost(host);
      } catch (err) {
        if (String(err.message || '').includes('restricted private or loopback')) {
          return res.status(400).json({ error: formatImapError(err) });
        }
      }
    }
    if (rawNewPassword && rawNewPassword.length < 6) {
      return res.status(400).json({ error: 'New App Password must be at least 6 characters.' });
    }

    const updates = {
      label: label || existing.email.split('@')[0],
      host,
      port,
      secure,
      color,
      updatedAt: new Date().toISOString(),
    };

    if (rawNewPassword) {
      updates.encryptedAppPassword = encryptSecret(rawNewPassword);
      updates.lastError = null;
      updates.status = 'idle';
      for (const key of Array.from(lastSyncAttemptAt.keys())) {
        if (key === id || key.startsWith(`${id}:`)) lastSyncAttemptAt.delete(key);
      }
    }

    await col.updateOne({ _id: `account:${id}` }, { $set: updates });
    invalidateDataCaches();

    const accounts = await getAccountsWithCounts(true);
    const updated = accounts.find((a) => a.id === id);
    io.to('admin').emit('account:updated', { account: updated, accounts });

    res.json({ ok: true, account: updated, accounts });
  });

  app.delete('/api/accounts/:id', requireAuth, async (req, res) => {
    const id = String(req.params.id || '').trim();
    const existing = await col.findOne({ _id: `account:${id}`, type: 'account', deleted: { $in: [false, null] } });
    if (!existing) {
      return res.status(404).json({ error: 'Email account not found.' });
    }

    const nowIso = new Date().toISOString();
    await col.updateOne(
      { _id: `account:${id}`, type: 'account' },
      {
        $set: {
          deleted: true,
          deletedAt: nowIso,
          pinned: false,
          pinnedAt: null,
          sortOrder: null,
          updatedAt: nowIso,
        },
      },
    );
    for (const key of Array.from(lastSyncAttemptAt.keys())) {
      if (key === id || key.startsWith(`${id}:`)) lastSyncAttemptAt.delete(key);
    }
    for (const key of Array.from(lastLiveSearchAt.keys())) {
      if (key === id || key.startsWith(`${id}:`)) lastLiveSearchAt.delete(key);
    }
    const prefsDoc = await col.findOne({ _id: UI_PREFS_ID, type: 'preference' });
    if (prefsDoc && prefsDoc.lastAccountId === id) {
      await col.updateOne(
        { _id: UI_PREFS_ID },
        { $set: { type: 'preference', lastView: 'all', lastAccountId: null, updatedAt: nowIso } },
        { upsert: true },
      );
    }
    invalidateDataCaches();

    const [accounts, deletedAccounts] = await Promise.all([
      getAccountsWithCounts(true),
      getDeletedAccountsWithCounts(),
    ]);
    io.to('admin').emit('account:deleted', { accountId: id, accounts, deletedAccounts });

    res.json({ ok: true, softDeleted: true, accounts, deletedAccounts });
  });

  app.post('/api/accounts/:id/recover', requireAuth, async (req, res) => {
    const id = String(req.params.id || '').trim();
    const existing = await col.findOne({ _id: `account:${id}`, type: 'account' });
    if (!existing || !isAccountDeleted(existing)) {
      return res.status(404).json({ error: 'Deleted account not found.' });
    }

    const nowIso = new Date().toISOString();
    await col.updateOne(
      { _id: `account:${id}`, type: 'account' },
      {
        $set: {
          deleted: false,
          deletedAt: null,
          updatedAt: nowIso,
        },
      },
    );
    invalidateDataCaches();

    const [accounts, deletedAccounts] = await Promise.all([
      getAccountsWithCounts(true),
      getDeletedAccountsWithCounts(),
    ]);
    const recovered = accounts.find((a) => a.id === id) || null;
    io.to('admin').emit('account:recovered', { account: recovered, accounts, deletedAccounts });

    res.json({ ok: true, account: recovered, accounts, deletedAccounts });
  });

  app.post('/api/accounts/:id/delete-otp', requireAuth, async (req, res) => {
    const id = String(req.params.id || '').trim();
    const existing = await col.findOne({ _id: `account:${id}`, type: 'account' });
    if (!existing || !isAccountDeleted(existing)) {
      return res.status(404).json({ error: 'Deleted account not found.' });
    }
    if (syncInFlight.has(id)) {
      return res.status(409).json({ error: 'A sync is currently running for this account. Please wait a moment.' });
    }

    const otp = String(crypto.randomInt(1000, 10000));
    const expiresAt = Date.now() + CACHE_OTP_TTL_MS;
    const otpKey = `${ACCOUNT_DELETE_OTP_PREFIX}${id}`;
    const cachedMailCount = await col.countDocuments({ type: 'message', accountId: id });

    await col.updateOne(
      { _id: otpKey },
      {
        $set: {
          type: 'otp',
          purpose: 'delete_account_permanently',
          accountId: id,
          otpHash: hashToken(otp),
          attempts: 0,
          expiresAt,
          expiresAtDate: new Date(expiresAt),
          createdAt: new Date().toISOString(),
        },
      },
      { upsert: true },
    );

    res.json({
      ok: true,
      otp,
      expiresInSec: Math.round(CACHE_OTP_TTL_MS / 1000),
      cachedMailCount,
    });
  });

  app.post('/api/accounts/:id/permanent-delete', requireAuth, async (req, res) => {
    const id = String(req.params.id || '').trim();
    const otp = String(req.body?.otp || '').trim();
    if (!/^\d{4}$/.test(otp)) {
      return res.status(400).json({ error: 'Please enter the valid 4-digit OTP.' });
    }

    const existing = await col.findOne({ _id: `account:${id}`, type: 'account' });
    if (!existing || !isAccountDeleted(existing)) {
      return res.status(404).json({ error: 'Deleted account not found.' });
    }
    if (syncInFlight.has(id)) {
      return res.status(409).json({ error: 'A sync is currently running for this account. Please wait a moment.' });
    }

    const otpKey = `${ACCOUNT_DELETE_OTP_PREFIX}${id}`;
    const otpDoc = await col.findOne({ _id: otpKey, type: 'otp', accountId: id });
    if (!otpDoc || Date.now() > Number(otpDoc.expiresAt || 0)) {
      await col.deleteOne({ _id: otpKey });
      return res.status(400).json({ error: 'OTP has expired. Please request a new 4-digit OTP.' });
    }

    const attempts = Number(otpDoc.attempts || 0);
    if (attempts >= CACHE_OTP_MAX_ATTEMPTS) {
      await col.deleteOne({ _id: otpKey });
      return res.status(429).json({ error: 'Too many invalid attempts. Please request a new OTP.' });
    }

    if (!safeEqualText(hashToken(otp), String(otpDoc.otpHash || ''))) {
      await col.updateOne({ _id: otpKey }, { $set: { attempts: attempts + 1 } });
      return res.status(400).json({ error: 'Invalid OTP code. Check the 4-digit code shown in the top notification.' });
    }

    await col.deleteOne({ _id: otpKey });
    const msgResult = await col.deleteMany({ type: 'message', accountId: id });
    await col.deleteOne({ _id: `account:${id}`, type: 'account' });

    for (const key of Array.from(lastSyncAttemptAt.keys())) {
      if (key === id || key.startsWith(`${id}:`)) lastSyncAttemptAt.delete(key);
    }
    for (const key of Array.from(lastLiveSearchAt.keys())) {
      if (key === id || key.startsWith(`${id}:`)) lastLiveSearchAt.delete(key);
    }
    invalidateDataCaches();

    const [deletedAccounts, dbInfo] = await Promise.all([
      getDeletedAccountsWithCounts(),
      getDbInfo(),
    ]);
    io.to('admin').emit('account:permanently-deleted', {
      accountId: id,
      deletedAccounts,
      deletedMessagesCount: Number(msgResult?.deletedCount || 0),
    });

    res.json({
      ok: true,
      accountId: id,
      deletedMessagesCount: Number(msgResult?.deletedCount || 0),
      deletedAccounts,
      dbInfo,
    });
  });

  app.post('/api/accounts/:id/test', requireAuth, async (req, res) => {
    const id = String(req.params.id || '').trim();
    const account = await col.findOne({ _id: `account:${id}`, type: 'account', deleted: { $in: [false, null] } });
    if (!account) {
      return res.status(404).json({ error: 'Email account not found.' });
    }
    try {
      const result = await verifyImapConnection(account);
      await col.updateOne(
        { _id: `account:${id}` },
        {
          $set: {
            status: 'connected',
            lastError: null,
            totalMessages: result.totalMessages,
            updatedAt: new Date().toISOString(),
          },
        },
      );
      invalidateDataCaches();
      const accounts = await getAccountsWithCounts(true);
      res.json({ ok: true, totalMessages: result.totalMessages, accounts });
    } catch (err) {
      const error = formatImapError(err);
      await col.updateOne(
        { _id: `account:${id}` },
        { $set: { status: 'error', lastError: error, updatedAt: new Date().toISOString() } },
      );
      invalidateDataCaches();
      const accounts = await getAccountsWithCounts(true);
      res.status(400).json({ ok: false, error, accounts });
    }
  });

  // --- Account Messages (Indexed projection queries, latest 3 + scroll-down 10-chunk history) ---
  app.get('/api/accounts/:id/messages', requireAuth, async (req, res) => {
    const id = String(req.params.id || '').trim();
    const account = await col.findOne({ _id: `account:${id}`, type: 'account', deleted: { $in: [false, null] } });
    if (!account) {
      return res.status(404).json({ error: 'Email account not found.' });
    }

    const limit = Math.min(Math.max(Number(req.query.limit) || 3, 1), 50);
    const beforeUid = req.query.beforeUid !== undefined && req.query.beforeUid !== ''
      ? Number(req.query.beforeUid)
      : null;
    const filter = String(req.query.filter || 'all');

    const { dbFilter, folder } = buildFolderDbFilter(id, filter);
    if (beforeUid !== null && Number.isFinite(beforeUid)) {
      dbFilter.uid = { $lt: beforeUid };
    }

    const rows = await col.find(dbFilter, {
      sort: { timestamp: -1, uid: -1 },
      limit: limit + 1,
      projection: MESSAGE_SUMMARY_PROJECTION,
    });
    const hasMoreCached = rows.length > limit;
    const items = rows.slice(0, limit);
    const oldestUid = items.length > 0 ? Number(items[items.length - 1].uid) : null;

    const accountMap = await getAccountMap();
    const { dbFilter: folderCountFilter } = buildFolderDbFilter(id, folder === 'inbox' ? 'all' : folder);
    const cachedCount = await col.countDocuments(folderCountFilter);
    const serverTotal = folder === 'spam'
      ? Number(account.spamTotalMessages || 0)
      : (folder === 'trash' ? Number(account.trashTotalMessages || 0) : Number(account.totalMessages || 0));
    const hasMoreOnServer = serverTotal > cachedCount;

    res.json({
      account: sanitizeAccountForClient(account),
      folder,
      messages: items.map((m) => sanitizeMessageSummary(m, accountMap)),
      oldestUid,
      hasMoreCached,
      hasMoreOnServer,
      hasMore: hasMoreCached || hasMoreOnServer,
    });
  });

  app.post('/api/accounts/:id/refresh', requireAuth, async (req, res) => {
    const id = String(req.params.id || '').trim();
    const account = await col.findOne({ _id: `account:${id}`, type: 'account', deleted: { $in: [false, null] } });
    if (!account) {
      return res.status(404).json({ error: 'Email account not found.' });
    }

    const limit = Math.min(Math.max(Number(req.body.limit) || 3, 1), 25);
    const force = Boolean(req.body.force);
    const folder = normalizeFolder(req.body.folder);
    const syncResult = await syncAccountLatest(account, limit, { force, folder });
    const updatedAcc = await col.findOne({ _id: `account:${id}` });

    const { dbFilter } = buildFolderDbFilter(id, folder === 'inbox' ? 'all' : folder);
    const rows = await col.find(
      dbFilter,
      { sort: { timestamp: -1, uid: -1 }, limit: limit + 1, projection: MESSAGE_SUMMARY_PROJECTION },
    );
    const hasMoreCached = rows.length > limit;
    const hasMoreOnServer = Boolean(syncResult.hasMoreOnServer);
    const hasMore = hasMoreCached || hasMoreOnServer;
    const items = rows.slice(0, limit);
    const oldestUid = items.length > 0 ? Number(items[items.length - 1].uid) : null;
    const accountMap = await getAccountMap();
    const accounts = await getAccountsWithCounts();

    res.status(syncResult.ok ? 200 : 502).json({
      ok: syncResult.ok,
      folder,
      cached: Boolean(syncResult.cached),
      skipped: Boolean(syncResult.skipped),
      reason: syncResult.reason || null,
      error: syncResult.error || null,
      newCount: syncResult.newCount || 0,
      remainingNewCount: syncResult.remainingNewCount || 0,
      account: sanitizeAccountForClient(updatedAcc),
      accounts,
      messages: items.map((m) => sanitizeMessageSummary(m, accountMap)),
      oldestUid,
      hasMoreCached,
      hasMoreOnServer,
      hasMore,
    });
  });

  app.post('/api/accounts/:id/history', requireAuth, async (req, res) => {
    const id = String(req.params.id || '').trim();
    const account = await col.findOne({ _id: `account:${id}`, type: 'account', deleted: { $in: [false, null] } });
    if (!account) {
      return res.status(404).json({ error: 'Email account not found.' });
    }

    const chunkSize = Math.min(Math.max(Number(req.body.limit) || 10, 1), 30);
    const folder = normalizeFolder(req.body.folder);
    const fetchFromServer = req.body.fetchFromServer !== false;
    const beforeUid = req.body.beforeUid !== undefined && req.body.beforeUid !== null && req.body.beforeUid !== ''
      ? Number(req.body.beforeUid)
      : null;

    const { dbFilter: cachedFilter } = buildFolderDbFilter(id, folder === 'inbox' ? 'all' : folder);
    const { dbFilter: countFilter } = buildFolderDbFilter(id, folder === 'inbox' ? 'all' : folder);
    if (beforeUid !== null && Number.isFinite(beforeUid)) {
      cachedFilter.uid = { $lt: beforeUid };
    }
    const cachedRows = await col.find(cachedFilter, {
      sort: { uid: -1 },
      limit: chunkSize + 1,
      projection: MESSAGE_SUMMARY_PROJECTION,
    });
    const accountMap = await getAccountMap();

    const computeServerMore = async () => {
      const totalCached = await col.countDocuments(countFilter);
      const serverTotal = folder === 'spam'
        ? Number(account.spamTotalMessages || 0)
        : (folder === 'trash' ? Number(account.trashTotalMessages || 0) : Number(account.totalMessages || 0));
      return serverTotal > totalCached;
    };

    // Cache-only scroll request: never hit IMAP automatically when scrolling down
    if (!fetchFromServer) {
      const items = cachedRows.slice(0, chunkSize);
      const hasMoreInCache = cachedRows.length > chunkSize;
      const serverMore = await computeServerMore();
      return res.json({
        ok: true,
        folder,
        source: 'cache',
        messages: items.map((m) => sanitizeMessageSummary(m, accountMap)),
        oldestUid: items.length > 0 ? Number(items[items.length - 1].uid) : beforeUid,
        hasMoreInCache,
        cacheExhausted: !hasMoreInCache,
        hasMoreOnServer: serverMore,
        hasMore: hasMoreInCache || serverMore,
      });
    }

    if (cachedRows.length >= chunkSize) {
      const items = cachedRows.slice(0, chunkSize);
      const hasMoreInCache = cachedRows.length > chunkSize;
      const serverMore = await computeServerMore();
      return res.json({
        ok: true,
        folder,
        source: 'cache',
        messages: items.map((m) => sanitizeMessageSummary(m, accountMap)),
        oldestUid: items.length > 0 ? Number(items[items.length - 1].uid) : beforeUid,
        hasMoreInCache,
        cacheExhausted: !hasMoreInCache,
        hasMoreOnServer: serverMore,
        hasMore: hasMoreInCache || serverMore,
      });
    }

    if (syncInFlight.has(id)) {
      return res.status(429).json({ ok: false, error: 'A sync is already running for this account. Please wait a moment.' });
    }

    syncInFlight.add(id);
    io.to('admin').emit('sync:start', { accountId: id, email: account.email, scope: 'history', folder });
    try {
      const result = await fetchMessagesFromImap(account, { beforeUid, limit: chunkSize, folder });
      await upsertParsedMessages(account, result.messages, folder);
      const updates = {
        status: 'synced',
        lastError: null,
        updatedAt: new Date().toISOString(),
      };
      if (folder === 'inbox') {
        updates.lastSyncedAt = updates.updatedAt;
        updates.totalMessages = result.totalMessages;
        if (result.mailboxPath) updates.allMailPath = result.mailboxPath;
        if (result.uidValidity) updates.allMailUidValidity = result.uidValidity;
      } else if (folder === 'spam') {
        updates.spamTotalMessages = result.totalMessages;
        if (result.mailboxPath) updates.spamMailboxPath = result.mailboxPath;
        if (result.uidValidity) updates.spamUidValidity = result.uidValidity;
      } else if (folder === 'trash') {
        updates.trashTotalMessages = result.totalMessages;
        if (result.mailboxPath) updates.trashMailboxPath = result.mailboxPath;
        if (result.uidValidity) updates.trashUidValidity = result.uidValidity;
      }
      await col.updateOne({ _id: `account:${id}` }, { $set: updates });
      invalidateDataCaches();

      const accounts = await getAccountsWithCounts(true);
      io.to('admin').emit('sync:complete', {
        accountId: id,
        email: account.email,
        scope: 'history',
        folder,
        loadedCount: result.messages.length,
        hasMoreOnServer: result.hasMoreOnServer,
        accounts,
      });

      const finalRows = await col.find(cachedFilter, {
        sort: { uid: -1 },
        limit: chunkSize + 1,
        projection: MESSAGE_SUMMARY_PROJECTION,
      });
      const items = finalRows.slice(0, chunkSize);
      const hasMoreInCache = finalRows.length > chunkSize;
      const hasMoreOnServer = Boolean(result.hasMoreOnServer);
      const noMoreOnServer = result.messages.length === 0 || !hasMoreOnServer;

      return res.json({
        ok: true,
        folder,
        source: 'imap',
        messages: items.map((m) => sanitizeMessageSummary(m, accountMap)),
        oldestUid: items.length > 0 ? Number(items[items.length - 1].uid) : beforeUid,
        hasMoreInCache,
        cacheExhausted: !hasMoreInCache,
        hasMoreOnServer,
        noMoreOnServer,
        hasMore: hasMoreInCache || hasMoreOnServer,
        accounts,
      });
    } catch (err) {
      const error = formatImapError(err);
      io.to('admin').emit('sync:error', { accountId: id, email: account.email, folder, error });
      const items = cachedRows.slice(0, chunkSize);
      const hasMoreInCache = cachedRows.length > chunkSize;
      return res.status(items.length > 0 ? 200 : 502).json({
        ok: items.length > 0,
        folder,
        source: 'cache',
        error,
        messages: items.map((m) => sanitizeMessageSummary(m, accountMap)),
        oldestUid: items.length > 0 ? Number(items[items.length - 1].uid) : beforeUid,
        hasMoreInCache,
        cacheExhausted: !hasMoreInCache,
        hasMore: hasMoreInCache,
      });
    } finally {
      syncInFlight.delete(id);
    }
  });

  async function queryAllMailsPage({
    accounts,
    filter = 'all',
    limit = 20,
    beforeTimestamp = null,
    beforeId = null,
  }) {
    const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 50);
    const activeIds = accounts.map((acc) => acc.id);
    const accountMap = new Map(
      accounts.map((acc) => [acc.id, { id: acc.id, email: acc.email, label: acc.label, color: acc.color }]),
    );
    const { dbFilter, folder } = buildFolderDbFilter(null, filter);

    if (activeIds.length === 0) {
      return {
        messages: [],
        folder,
        limit: safeLimit,
        oldestTimestamp: null,
        oldestId: null,
        hasMoreCached: false,
        cacheExhausted: true,
        hasMoreOnServer: false,
        hasMore: false,
      };
    }

    dbFilter.accountId = { $in: activeIds };
    const hasValidTs = beforeTimestamp !== null && beforeTimestamp !== undefined && beforeTimestamp !== '' && Number.isFinite(Number(beforeTimestamp));
    const safeBeforeId = typeof beforeId === 'string' && beforeId.trim() ? beforeId.trim() : null;
    if (hasValidTs) {
      const tsNum = Number(beforeTimestamp);
      if (safeBeforeId) {
        dbFilter.$or = [
          { timestamp: { $lt: tsNum } },
          { timestamp: tsNum, _id: { $lt: safeBeforeId } },
        ];
      } else {
        dbFilter.timestamp = { $lt: tsNum };
      }
    }

    const rows = await col.find(dbFilter, {
      sort: { timestamp: -1, _id: -1 },
      limit: safeLimit + 1,
      projection: MESSAGE_SUMMARY_PROJECTION,
    });
    const hasMoreCached = rows.length > safeLimit;
    const items = rows.slice(0, safeLimit);
    const lastItem = items.length > 0 ? items[items.length - 1] : null;
    const oldestTimestamp = lastItem ? Number(lastItem.timestamp || 0) : (hasValidTs ? Number(beforeTimestamp) : null);
    const oldestId = lastItem ? String(lastItem._id) : safeBeforeId;
    const hasMoreOnServer = folder === 'inbox'
      ? accounts.some((acc) => Number(acc.totalMessages || 0) > Number(acc.indexedCount || 0))
      : false;

    return {
      messages: items.map((m) => sanitizeMessageSummary(m, accountMap)),
      folder,
      limit: safeLimit,
      oldestTimestamp,
      oldestId,
      hasMoreCached,
      cacheExhausted: !hasMoreCached,
      hasMoreOnServer,
      hasMore: hasMoreCached || hasMoreOnServer,
    };
  }

  // --- All Mails (Unified cached feed across active accounts with cursor pagination) ---
  app.get('/api/mails/all', requireAuth, async (req, res) => {
    const filter = String(req.query.filter || 'all');
    const mode = String(req.query.mode || '');
    const accounts = await getAccountsWithCounts();

    if (mode === 'perAccount') {
      const perAccount = Math.min(Math.max(Number(req.query.perAccount) || 3, 1), 10);
      const accountMap = new Map(
        accounts.map((acc) => [acc.id, { id: acc.id, email: acc.email, label: acc.label, color: acc.color }]),
      );
      const perAccountLists = await Promise.all(
        accounts.map((acc) => {
          const { dbFilter } = buildFolderDbFilter(acc.id, filter);
          return col.find(dbFilter, {
            sort: { timestamp: -1 },
            limit: perAccount,
            projection: MESSAGE_SUMMARY_PROJECTION,
          });
        }),
      );
      const merged = mergeLatestPerAccount(perAccountLists.flat(), perAccount);
      return res.json({
        messages: merged.map((m) => sanitizeMessageSummary(m, accountMap)),
        accounts,
        perAccount,
        folder: resolveFolderFilter(filter).folder,
        oldestTimestamp: merged.length > 0 ? Number(merged[merged.length - 1].timestamp || 0) : null,
        oldestId: merged.length > 0 ? String(merged[merged.length - 1]._id) : null,
        hasMoreCached: false,
        cacheExhausted: true,
        hasMoreOnServer: false,
        hasMore: false,
      });
    }

    const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 50);
    const beforeTimestamp = req.query.beforeTimestamp !== undefined && req.query.beforeTimestamp !== ''
      ? Number(req.query.beforeTimestamp)
      : null;
    const beforeId = req.query.beforeId !== undefined && req.query.beforeId !== ''
      ? String(req.query.beforeId)
      : null;

    const page = await queryAllMailsPage({
      accounts,
      filter,
      limit,
      beforeTimestamp,
      beforeId,
    });

    res.json({
      ...page,
      accounts,
    });
  });

  let activeRefreshAll = null;

  function getFolderLastSyncedAt(account, folder) {
    if (!account) return null;
    if (folder === 'spam') return account.lastSpamSyncedAt || null;
    if (folder === 'trash') return account.lastTrashSyncedAt || null;
    return account.lastSyncedAt || null;
  }

  app.post('/api/mails/refresh-all/cancel', requireAuth, (_req, res) => {
    if (activeRefreshAll && !activeRefreshAll.cancelled) {
      activeRefreshAll.cancelled = true;
      return res.json({ ok: true, cancelling: true });
    }
    return res.json({ ok: true, cancelling: Boolean(activeRefreshAll) });
  });

  app.post('/api/mails/refresh-all', requireAuth, async (req, res) => {
    const folder = normalizeFolder(req.body && req.body.folder);
    const manual = Boolean(req.body && req.body.manual === true);
    const accountsRaw = await col.find({ type: 'account', deleted: { $in: [false, null] } }, { sort: { createdAt: 1 } });
    const results = [];
    let skippedRecentCount = 0;

    const run = { id: Date.now() + Math.random(), cancelled: false };
    activeRefreshAll = run;

    try {
      for (let i = 0; i < accountsRaw.length; i++) {
        if (run.cancelled) {
          break;
        }
        const acc = accountsRaw[i];

        if (!manual && isSyncedRecently(getFolderLastSyncedAt(acc, folder), AUTO_SYNC_MIN_INTERVAL_MS)) {
          skippedRecentCount += 1;
          results.push({
            accountId: acc.id,
            email: acc.email,
            ok: true,
            skipped: true,
            cached: true,
            reason: 'Synced within the last 5 minutes.',
          });
          continue;
        }

        io.to('admin').emit('sync:progress', {
          current: i + 1,
          total: accountsRaw.length,
          email: acc.email,
          accountId: acc.id,
          folder,
        });
        const r = await syncAccountLatest(acc, 3, { folder, force: manual });
        results.push({ accountId: acc.id, email: acc.email, ...r });

        if (run.cancelled) {
          break;
        }
        // Small stagger between accounts to avoid hitting Gmail IMAP burst throttling
        if (i < accountsRaw.length - 1 && !r.cached && !r.skipped) {
          await sleep(REFRESH_ALL_STAGGER_MS);
        }
      }
    } finally {
      if (activeRefreshAll && activeRefreshAll.id === run.id) {
        activeRefreshAll = null;
      }
    }

    const accounts = await getAccountsWithCounts(true);
    const page = await queryAllMailsPage({
      accounts,
      filter: folder === 'inbox' ? 'all' : folder,
      limit: 20,
    });

    if (run.cancelled) {
      io.to('admin').emit('sync:cancelled', {
        completed: results.length,
        total: accountsRaw.length,
        folder,
        accounts,
      });
    }

    res.json({
      ok: true,
      cancelled: run.cancelled,
      skippedRecentCount,
      folder,
      results,
      accounts,
      messages: page.messages,
      oldestTimestamp: page.oldestTimestamp,
      oldestId: page.oldestId,
      hasMoreCached: page.hasMoreCached,
      cacheExhausted: page.cacheExhausted,
      hasMoreOnServer: page.hasMoreOnServer,
      hasMore: page.hasMore,
    });
  });

  // --- Full Message Reader & Actions ---
  app.get('/api/messages/:id', requireAuth, async (req, res) => {
    const msgId = String(req.params.id || '');
    const msg = await col.findOne({ _id: msgId, type: 'message' });
    if (!msg) {
      return res.status(404).json({ error: 'Message not found.' });
    }
    const accountMap = await getAccountMap();
    const summary = sanitizeMessageSummary(msg, accountMap);
    res.json({
      message: {
        ...summary,
        to: msg.to || summary.accountEmail,
        text: msg.text || '',
        htmlSafe: msg.htmlSafe || '',
        attachmentsMeta: Array.isArray(msg.attachmentsMeta) ? msg.attachmentsMeta : [],
      },
    });
  });

  app.patch('/api/messages/:id', requireAuth, async (req, res) => {
    const msgId = String(req.params.id || '');
    const existing = await col.findOne({ _id: msgId, type: 'message' }, { projection: MESSAGE_SUMMARY_PROJECTION });
    if (!existing) {
      return res.status(404).json({ error: 'Message not found.' });
    }

    const updates = { updatedAt: new Date().toISOString() };
    if (typeof req.body.seen === 'boolean') {
      updates.seen = req.body.seen;
      updates.userModifiedSeen = true;
    }
    if (typeof req.body.flagged === 'boolean') {
      updates.flagged = req.body.flagged;
      updates.userModifiedFlagged = true;
    }

    await col.updateOne({ _id: msgId }, { $set: updates });
    invalidateDataCaches();

    const next = await col.findOne({ _id: msgId }, { projection: MESSAGE_SUMMARY_PROJECTION });
    const accountMap = await getAccountMap();
    const summary = sanitizeMessageSummary(next, accountMap);
    const accounts = await getAccountsWithCounts(true);

    io.to('admin').emit('message:patched', { message: summary, accounts });
    res.json({ ok: true, message: summary, accounts });
  });

  app.delete('/api/messages/:id', requireAuth, async (req, res) => {
    const msgId = String(req.params.id || '');
    const msg = await col.findOne({ _id: msgId, type: 'message' }, { projection: MESSAGE_SUMMARY_PROJECTION });
    if (!msg) {
      return res.status(404).json({ error: 'Message not found.' });
    }

    const account = await col.findOne({ _id: `account:${msg.accountId}`, type: 'account' });
    if (!account) {
      await col.deleteOne({ _id: msgId, type: 'message' });
      invalidateDataCaches();
      const accounts = await getAccountsWithCounts(true);
      io.to('admin').emit('message:deleted', { messageId: msgId, accounts, action: 'deleted_permanently' });
      return res.json({ ok: true, action: 'deleted_permanently', alreadyMissing: true, accounts });
    }

    if (syncInFlight.has(account.id)) {
      return res.status(429).json({ error: 'A sync is currently running for this account. Please wait a moment and try deleting again.' });
    }

    const folder = normalizeFolder(msg.folder);
    syncInFlight.add(account.id);
    try {
      const imapResult = await deleteMessageOnImap(account, msg.uid, folder, msg.mailboxPath || null);
      await col.deleteOne({ _id: msgId, type: 'message' });

      // Clear Trash sync cooldown so opening Trash right after moving reflects the change immediately
      if (imapResult.action === 'moved_to_trash') {
        lastSyncAttemptAt.delete(`${account.id}:trash`);
      }

      if (folder === 'inbox' && Number(account.totalMessages || 0) > 0) {
        await col.updateOne(
          { _id: `account:${account.id}` },
          { $set: { totalMessages: Math.max(0, Number(account.totalMessages) - 1), updatedAt: new Date().toISOString() } },
        );
      } else if (folder === 'trash' && Number(account.trashTotalMessages || 0) > 0) {
        await col.updateOne(
          { _id: `account:${account.id}` },
          { $set: { trashTotalMessages: Math.max(0, Number(account.trashTotalMessages) - 1), updatedAt: new Date().toISOString() } },
        );
      } else if (folder === 'spam' && Number(account.spamTotalMessages || 0) > 0) {
        await col.updateOne(
          { _id: `account:${account.id}` },
          { $set: { spamTotalMessages: Math.max(0, Number(account.spamTotalMessages) - 1), updatedAt: new Date().toISOString() } },
        );
      }

      invalidateDataCaches();
      const accounts = await getAccountsWithCounts(true);
      io.to('admin').emit('message:deleted', {
        messageId: msgId,
        accountId: account.id,
        action: imapResult.action,
        accounts,
      });

      return res.json({
        ok: true,
        action: imapResult.action,
        alreadyMissing: Boolean(imapResult.alreadyMissing),
        accounts,
      });
    } catch (err) {
      const error = formatImapError(err);
      return res.status(502).json({ ok: false, error: `Failed to delete on Gmail: ${error}` });
    } finally {
      syncInFlight.delete(account.id);
    }
  });

  app.post('/api/messages/:id/restore', requireAuth, async (req, res) => {
    const msgId = String(req.params.id || '');
    const msg = await col.findOne({ _id: msgId, type: 'message' }, { projection: MESSAGE_SUMMARY_PROJECTION });
    if (!msg) {
      return res.status(404).json({ error: 'Message not found.' });
    }
    const folder = normalizeFolder(msg.folder);
    if (folder !== 'trash') {
      return res.status(400).json({ error: 'Only emails in Trash can be restored to Inbox.' });
    }

    const account = await col.findOne({ _id: `account:${msg.accountId}`, type: 'account', deleted: { $in: [false, null] } });
    if (!account) {
      return res.status(404).json({ error: 'Associated email account was not found or is currently deleted.' });
    }

    if (syncInFlight.has(account.id)) {
      return res.status(429).json({ error: 'A sync is currently running for this account. Please wait a moment and try restoring again.' });
    }

    syncInFlight.add(account.id);
    try {
      const imapResult = await restoreMessageOnImap(account, msg.uid);
      await col.deleteOne({ _id: msgId, type: 'message' });

      lastSyncAttemptAt.delete(`${account.id}:inbox`);
      lastSyncAttemptAt.delete(`${account.id}:trash`);

      const updates = { updatedAt: new Date().toISOString() };
      if (Number(account.trashTotalMessages || 0) > 0) {
        updates.trashTotalMessages = Math.max(0, Number(account.trashTotalMessages) - 1);
      }
      if (!imapResult.alreadyMissing && Number(account.totalMessages || 0) >= 0) {
        updates.totalMessages = Number(account.totalMessages || 0) + 1;
      }
      await col.updateOne({ _id: `account:${account.id}` }, { $set: updates });

      invalidateDataCaches();
      const accounts = await getAccountsWithCounts(true);
      io.to('admin').emit('message:restored', {
        messageId: msgId,
        accountId: account.id,
        accounts,
      });

      return res.json({
        ok: true,
        action: 'restored',
        alreadyMissing: Boolean(imapResult.alreadyMissing),
        accounts,
      });
    } catch (err) {
      const error = formatImapError(err);
      return res.status(502).json({ ok: false, error: `Failed to restore email on Gmail: ${error}` });
    } finally {
      syncInFlight.delete(account.id);
    }
  });

  // --- Search (Bounded summary projection + cooldown on live IMAP search) ---
  app.get('/api/search', requireAuth, async (req, res) => {
    const q = String(req.query.q || '').trim().slice(0, 120);
    const accountId = String(req.query.accountId || '').trim();
    const live = req.query.live === '1';
    const folder = normalizeFolder(req.query.folder);

    if (!q) {
      return res.json({ messages: [], query: '', source: 'cache', folder });
    }

    const { dbFilter: filter } = buildFolderDbFilter(
      accountId && accountId !== 'all' ? accountId : null,
      folder === 'inbox' ? 'all' : folder,
    );

    let liveErrors = [];

    if (live) {
      const targetAccounts = accountId && accountId !== 'all'
        ? await col.find({ type: 'account', id: accountId, deleted: { $in: [false, null] } })
        : await col.find({ type: 'account', deleted: { $in: [false, null] } });

      for (const acc of targetAccounts) {
        const searchKey = `${acc.id}:${folder}`;
        const lastSearch = lastLiveSearchAt.get(searchKey) || 0;
        if (Date.now() - lastSearch < LIVE_SEARCH_COOLDOWN_MS) {
          liveErrors.push({ email: acc.email, error: 'Live search cooldown active — showing cached matches.' });
          continue;
        }
        lastLiveSearchAt.set(searchKey, Date.now());
        try {
          const remote = await searchMessagesOnImap(acc, q, 15, folder);
          await upsertParsedMessages(acc, remote, folder);
        } catch (err) {
          liveErrors.push({ email: acc.email, error: formatImapError(err) });
        }
        await sleep(250);
      }
      invalidateDataCaches();
    }

    // Bounded scan using summary projection (skips heavy HTML payload)
    const pool = await col.find(filter, {
      sort: { timestamp: -1 },
      limit: 300,
      projection: { htmlSafe: 0 },
    });

    const accountMap = await getAccountMap();
    const matched = pool
      .filter((m) => accountMap.has(m.accountId) && matchesSearchQuery(m, q))
      .slice(0, 60);

    res.json({
      query: q,
      folder,
      source: live ? 'imap+cache' : 'cache',
      liveErrors,
      messages: matched.map((m) => sanitizeMessageSummary(m, accountMap)),
    });
  });

  // --- Cached Indexed Stats (never pulls full message bodies from Atlas M0) ---
  app.get('/api/stats', requireAuth, async (_req, res) => {
    const now = Date.now();
    if (statsCache.data && statsCache.expiresAt > now) {
      return res.json(statsCache.data);
    }

    const accounts = await getAccountsWithCounts();
    const activeIds = accounts.map((a) => a.id);
    let messageCount = 0;
    let unreadCount = 0;
    let starredCount = 0;
    if (activeIds.length > 0) {
      const inboxFilter = { type: 'message', accountId: { $in: activeIds }, folder: { $in: ['inbox', null] } };
      [messageCount, unreadCount, starredCount] = await Promise.all([
        col.countDocuments(inboxFilter),
        col.countDocuments({ ...inboxFilter, seen: false }),
        col.countDocuments({ ...inboxFilter, flagged: true }),
      ]);
    }
    const latestSync = accounts
      .map((a) => a.lastSyncedAt)
      .filter(Boolean)
      .sort()
      .pop() || null;

    const payload = {
      accountCount: accounts.length,
      messageCount,
      unreadCount,
      starredCount,
      lastSyncedAt: latestSync,
      dbMode: db.mode,
      collectionName: db.collectionName,
      hasPersistentKey: isPersistentCredentialsKeySet(),
      syncCooldownSec: Math.round(SYNC_COOLDOWN_MS / 1000),
      maxCachedPerAccount: MAX_CACHED_MESSAGES_PER_ACCOUNT,
    };
    statsCache = { data: payload, expiresAt: now + STATS_CACHE_TTL_MS };
    res.json(payload);
  });

  // --- UI Preferences (last opened mail account & image loading persisted in DB) ---
  async function getUiPreferences() {
    const doc = await col.findOne({ _id: UI_PREFS_ID, type: 'preference' });
    return {
      lastView: doc && doc.lastView === 'account' ? 'account' : 'all',
      lastAccountId: doc && typeof doc.lastAccountId === 'string' && doc.lastAccountId.trim()
        ? doc.lastAccountId.trim()
        : null,
      loadImagesAuto: doc && typeof doc.loadImagesAuto === 'boolean' ? doc.loadImagesAuto : true,
      updatedAt: doc && doc.updatedAt ? doc.updatedAt : null,
    };
  }

  async function getDbInfo() {
    const [storageStats, inboxCount, spamCount, trashCount, rawAccounts] = await Promise.all([
      col.getCacheStorageStats(DB_STORAGE_LIMIT_BYTES),
      col.countDocuments({ type: 'message', folder: { $in: ['inbox', null] } }),
      col.countDocuments({ type: 'message', folder: 'spam' }),
      col.countDocuments({ type: 'message', folder: 'trash' }),
      col.find(
        { type: 'account' },
        { projection: { id: 1, email: 1, label: 1, color: 1, deleted: 1, pinned: 1, pinnedAt: 1, sortOrder: 1, createdAt: 1 } },
      ),
    ]);

    const perAccount = await Promise.all(
      rawAccounts.map(async (acc) => {
        const cachedMailCount = await col.countDocuments({ type: 'message', accountId: acc.id });
        return {
          id: acc.id,
          email: acc.email,
          label: acc.label || acc.email.split('@')[0],
          color: acc.color || '#22d3ee',
          deleted: Boolean(acc.deleted),
          pinned: Boolean(acc.pinned),
          pinnedAt: acc.pinnedAt || null,
          sortOrder: acc.sortOrder ?? null,
          createdAt: acc.createdAt || null,
          cachedMailCount,
        };
      }),
    );

    const activeCounts = sortAccountsForDisplay(perAccount.filter((a) => !a.deleted));
    const deletedWithCache = perAccount
      .filter((a) => a.deleted && a.cachedMailCount > 0)
      .sort((a, b) => b.cachedMailCount - a.cachedMailCount);
    const accountCacheCounts = [...activeCounts, ...deletedWithCache].map((a) => ({
      id: a.id,
      email: a.email,
      label: a.label,
      color: a.color,
      deleted: a.deleted,
      cachedMailCount: a.cachedMailCount,
    }));

    return {
      mode: db.mode,
      collectionName: db.collectionName,
      cachedMailCount: storageStats.messageCount,
      inboxCount,
      spamCount,
      trashCount,
      usedBytes: storageStats.usedBytes,
      dbStorageBytes: storageStats.dbStorageBytes,
      totalBytes: storageStats.totalBytes,
      accountCacheCounts,
    };
  }

  app.get('/api/preferences', requireAuth, async (_req, res) => {
    const preferences = await getUiPreferences();
    res.json({ ok: true, preferences });
  });

  app.put('/api/preferences', requireAuth, async (req, res) => {
    const existing = await getUiPreferences();
    let lastView = existing.lastView;
    let lastAccountId = existing.lastAccountId;
    let loadImagesAuto = existing.loadImagesAuto;

    if (req.body?.lastView !== undefined || req.body?.lastAccountId !== undefined) {
      const rawView = String(req.body?.lastView || 'all').trim().toLowerCase();
      const rawAccountId = req.body?.lastAccountId ? String(req.body.lastAccountId).trim() : null;
      lastView = 'all';
      lastAccountId = null;

      if (rawView === 'account' && rawAccountId) {
        const account = await col.findOne(
          { _id: `account:${rawAccountId}`, type: 'account', deleted: { $in: [false, null] } },
          { projection: { id: 1 } },
        );
        if (account) {
          lastView = 'account';
          lastAccountId = account.id;
        }
      }
    }

    if (typeof req.body?.loadImagesAuto === 'boolean') {
      loadImagesAuto = req.body.loadImagesAuto;
    }

    const updatedAt = new Date().toISOString();
    await col.updateOne(
      { _id: UI_PREFS_ID },
      { $set: { type: 'preference', lastView, lastAccountId, loadImagesAuto, updatedAt } },
      { upsert: true },
    );

    res.json({ ok: true, preferences: { lastView, lastAccountId, loadImagesAuto, updatedAt } });
  });

  // --- Admin Database Info & OTP-Protected Cache Clear ---
  app.get('/api/db/info', requireAuth, async (_req, res) => {
    const dbInfo = await getDbInfo();
    res.json({ ok: true, dbInfo });
  });

  app.post('/api/db/cache/request-otp', requireAuth, async (req, res) => {
    const rawAccountId = req.body?.accountId ? String(req.body.accountId).trim() : '';
    const isSpecific = Boolean(rawAccountId && rawAccountId.toLowerCase() !== 'all');
    let targetAccountId = null;
    let targetEmail = null;

    if (isSpecific) {
      const targetAccount = await col.findOne(
        { _id: `account:${rawAccountId}`, type: 'account' },
        { projection: { id: 1, email: 1 } },
      );
      if (!targetAccount) {
        return res.status(404).json({ error: 'Selected email account was not found.' });
      }
      targetAccountId = targetAccount.id;
      targetEmail = targetAccount.email;
    }

    const messageFilter = targetAccountId
      ? { type: 'message', accountId: targetAccountId }
      : { type: 'message' };
    const cachedMailCount = await col.countDocuments(messageFilter);
    if (cachedMailCount === 0) {
      return res.status(400).json({
        error: targetAccountId
          ? `There are no cached emails for ${targetEmail} to clear.`
          : 'There are no cached emails in the database to clear.',
      });
    }

    const otp = String(crypto.randomInt(1000, 10000));
    const expiresAt = Date.now() + CACHE_OTP_TTL_MS;
    await col.updateOne(
      { _id: CACHE_OTP_ID },
      {
        $set: {
          type: 'otp',
          purpose: 'clear_cache',
          targetAccountId,
          targetEmail,
          otpHash: hashToken(otp),
          attempts: 0,
          expiresAt,
          expiresAtDate: new Date(expiresAt),
          createdAt: new Date().toISOString(),
        },
      },
      { upsert: true },
    );

    res.json({
      ok: true,
      otp,
      expiresInSec: Math.round(CACHE_OTP_TTL_MS / 1000),
      cachedMailCount,
      targetAccountId,
      targetEmail,
    });
  });

  app.post('/api/db/cache/clear', requireAuth, async (req, res) => {
    if (syncInFlight.size > 0) {
      return res.status(409).json({ error: 'A mail sync is currently running. Please wait until it finishes before clearing the cache.' });
    }

    const otp = String(req.body?.otp || '').trim();
    if (!/^\d{4}$/.test(otp)) {
      return res.status(400).json({ error: 'Please enter the valid 4-digit OTP.' });
    }

    const otpDoc = await col.findOne({ _id: CACHE_OTP_ID, type: 'otp' });
    if (!otpDoc || Date.now() > Number(otpDoc.expiresAt || 0)) {
      await col.deleteOne({ _id: CACHE_OTP_ID });
      return res.status(400).json({ error: 'OTP has expired. Please request a new 4-digit OTP.' });
    }

    const attempts = Number(otpDoc.attempts || 0);
    if (attempts >= CACHE_OTP_MAX_ATTEMPTS) {
      await col.deleteOne({ _id: CACHE_OTP_ID });
      return res.status(429).json({ error: 'Too many invalid attempts. Please request a new OTP.' });
    }

    const targetAccountId = otpDoc.targetAccountId ? String(otpDoc.targetAccountId) : null;
    const targetEmail = otpDoc.targetEmail ? String(otpDoc.targetEmail) : null;
    const rawRequestedId = req.body?.accountId ? String(req.body.accountId).trim() : '';
    const requestedAccountId = rawRequestedId && rawRequestedId.toLowerCase() !== 'all' ? rawRequestedId : null;
    if (requestedAccountId !== targetAccountId) {
      return res.status(400).json({ error: 'Selected account changed. Please request a new 4-digit OTP.' });
    }

    if (!safeEqualText(hashToken(otp), String(otpDoc.otpHash || ''))) {
      await col.updateOne({ _id: CACHE_OTP_ID }, { $set: { attempts: attempts + 1 } });
      return res.status(400).json({ error: 'Invalid OTP code. Check the 4-digit code shown in the notification.' });
    }

    await col.deleteOne({ _id: CACHE_OTP_ID });

    const deleteFilter = targetAccountId
      ? { type: 'message', accountId: targetAccountId }
      : { type: 'message' };
    const deleteResult = await col.deleteMany(deleteFilter);

    const nowIso = new Date().toISOString();
    if (targetAccountId) {
      await col.updateOne(
        { _id: `account:${targetAccountId}` },
        {
          $set: {
            totalMessages: 0,
            spamTotalMessages: 0,
            trashTotalMessages: 0,
            lastSyncedAt: null,
            lastSpamSyncedAt: null,
            lastTrashSyncedAt: null,
            lastSyncedUid: null,
            allMailPath: null,
            allMailUidValidity: null,
            spamLastSyncedUid: null,
            spamMailboxPath: null,
            spamUidValidity: null,
            trashLastSyncedUid: null,
            trashMailboxPath: null,
            trashUidValidity: null,
            updatedAt: nowIso,
          },
        },
      );
      for (const key of Array.from(lastSyncAttemptAt.keys())) {
        if (key.startsWith(`${targetAccountId}:`)) lastSyncAttemptAt.delete(key);
      }
      for (const key of Array.from(lastLiveSearchAt.keys())) {
        if (key.startsWith(`${targetAccountId}:`)) lastLiveSearchAt.delete(key);
      }
    } else {
      const allAccounts = await col.find({ type: 'account' }, { projection: { id: 1 } });
      await Promise.all(
        allAccounts.map((acc) => col.updateOne(
          { _id: `account:${acc.id}` },
          {
            $set: {
              totalMessages: 0,
              spamTotalMessages: 0,
              trashTotalMessages: 0,
              lastSyncedAt: null,
              lastSpamSyncedAt: null,
              lastTrashSyncedAt: null,
              lastSyncedUid: null,
              allMailPath: null,
              allMailUidValidity: null,
              spamLastSyncedUid: null,
              spamMailboxPath: null,
              spamUidValidity: null,
              trashLastSyncedUid: null,
              trashMailboxPath: null,
              trashUidValidity: null,
              updatedAt: nowIso,
            },
          },
        )),
      );
      lastSyncAttemptAt.clear();
      lastLiveSearchAt.clear();
    }

    invalidateDataCaches();

    const [accounts, dbInfo] = await Promise.all([
      getAccountsWithCounts(true),
      getDbInfo(),
    ]);

    const deletedCount = Number(deleteResult?.deletedCount || 0);
    io.to('admin').emit('cache:cleared', {
      deletedCount,
      accountId: targetAccountId,
      email: targetEmail,
      accounts,
    });

    res.json({
      ok: true,
      deletedCount,
      accountId: targetAccountId,
      email: targetEmail,
      accounts,
      dbInfo,
    });
  });

  // Custom 404 handler (JSON for API routes, glassy pixel-cat page for browser routes)
  app.use((req, res) => {
    const cleanPath = String(req.path || '/').slice(0, 120);
    if (cleanPath.startsWith('/api/')) {
      return res.status(404).json({ error: 'API endpoint not found.' });
    }
    return res.status(404).render('404', {
      title: '404 — Page Not Found | MailPulse',
      description: 'The requested page could not be found on MailPulse.',
      requestedPath: cleanPath,
      initialAuthStateJson: serializeJsonForScript({}),
    });
  });

  httpServer.listen(PORT, HOST, () => {
    console.log(`MailPulse server listening on http://${HOST}:${PORT} (db: ${db.mode})`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start MailPulse server:', err);
  process.exit(1);
});
