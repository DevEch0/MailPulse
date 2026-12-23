const net = require('node:net');
const dns = require('node:dns/promises');
const sanitizeHtml = require('sanitize-html');

const ACCOUNT_COLORS = [
  '#22d3ee', // cyan
  '#38bdf8', // sky
  '#60a5fa', // blue
  '#818cf8', // indigo
  '#a78bfa', // violet
  '#c084fc', // purple
  '#e879f9', // fuchsia
  '#f472b6', // pink
  '#fb7185', // rose
  '#f87171', // red
  '#fb923c', // orange
  '#fbbf24', // amber
  '#facc15', // yellow
  '#a3e635', // lime
  '#4ade80', // green
  '#34d399', // emerald
];

const MAIL_FOLDERS = ['inbox', 'spam', 'trash'];

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function normalizeFolder(folder) {
  const val = String(folder || '').trim().toLowerCase();
  if (val === 'spam' || val === 'junk') return 'spam';
  if (val === 'trash' || val === 'bin' || val === 'deleted') return 'trash';
  return 'inbox';
}

function buildMessageId(accountId, folder, uid) {
  const safeFolder = normalizeFolder(folder);
  if (safeFolder === 'inbox') {
    return `message:${accountId}:${uid}`;
  }
  return `message:${accountId}:${safeFolder}:${uid}`;
}

function resolveFolderFilter(filter) {
  const val = String(filter || 'all').trim().toLowerCase();
  if (val === 'spam') return { folder: 'spam' };
  if (val === 'trash' || val === 'deleted') return { folder: 'trash' };
  if (val === 'unread') return { folder: 'inbox', seen: false };
  if (val === 'starred') return { folder: 'inbox', flagged: true };
  return { folder: 'inbox' };
}

function findSpecialFolderPath(mailboxes, targetFolder) {
  const safeFolder = normalizeFolder(targetFolder);
  if (safeFolder === 'inbox') {
    if (!Array.isArray(mailboxes) || mailboxes.length === 0) return 'INBOX';
    const selectableAll = mailboxes.filter((mb) => {
      if (!mb || typeof mb.path !== 'string' || !mb.path.trim()) return false;
      const flags = mb.flags instanceof Set ? Array.from(mb.flags) : (Array.isArray(mb.flags) ? mb.flags : []);
      return !flags.some((f) => String(f).toLowerCase() === '\\noselect');
    });
    const bySpecial = selectableAll.find((mb) => String(mb.specialUse || '').toLowerCase() === '\\all');
    if (bySpecial) return bySpecial.path;
    const allNames = new Set(['[gmail]/all mail', '[google mail]/all mail', 'all mail', 'all mails']);
    const byName = selectableAll.find((mb) => allNames.has(mb.path.toLowerCase()) || allNames.has(String(mb.name || '').toLowerCase()));
    if (byName) return byName.path;
    return 'INBOX';
  }
  if (!Array.isArray(mailboxes) || mailboxes.length === 0) return null;

  const selectable = mailboxes.filter((mb) => {
    if (!mb || typeof mb.path !== 'string' || !mb.path.trim()) return false;
    const flags = mb.flags instanceof Set ? Array.from(mb.flags) : (Array.isArray(mb.flags) ? mb.flags : []);
    return !flags.some((f) => String(f).toLowerCase() === '\\noselect');
  });

  if (safeFolder === 'spam') {
    const bySpecial = selectable.find((mb) => String(mb.specialUse || '').toLowerCase() === '\\junk');
    if (bySpecial) return bySpecial.path;
    const names = new Set(['[gmail]/spam', 'spam', 'junk', 'junk e-mail', 'junk email', 'bulk mail', 'bulk']);
    const byName = selectable.find((mb) => names.has(mb.path.toLowerCase()) || names.has(String(mb.name || '').toLowerCase()));
    return byName ? byName.path : null;
  }

  if (safeFolder === 'trash') {
    const bySpecial = selectable.find((mb) => String(mb.specialUse || '').toLowerCase() === '\\trash');
    if (bySpecial) return bySpecial.path;
    const names = new Set(['[gmail]/trash', '[gmail]/bin', 'trash', 'bin', 'deleted items', 'deleted messages', 'deleted']);
    const byName = selectable.find((mb) => names.has(mb.path.toLowerCase()) || names.has(String(mb.name || '').toLowerCase()));
    return byName ? byName.path : null;
  }

  return null;
}

function isValidEmail(email) {
  if (typeof email !== 'string') return false;
  const trimmed = email.trim();
  return trimmed.length <= 254 && EMAIL_RE.test(trimmed);
}

function normalizeAppPassword(raw) {
  if (typeof raw !== 'string') return '';
  // Google displays 16-char app passwords in 4-char groups with spaces
  return raw.replace(/\s+/g, '').trim();
}

function pickAccountColor(index) {
  const safeIndex = Number.isFinite(index) ? Math.abs(Math.floor(index)) : 0;
  return ACCOUNT_COLORS[safeIndex % ACCOUNT_COLORS.length];
}

function isPrivateOrReservedIp(ip) {
  if (typeof ip !== 'string') return true;
  const normalized = ip.trim().toLowerCase();
  const family = net.isIP(normalized);
  if (family === 4) {
    const octets = normalized.split('.').map(Number);
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return true;
    }
    const [a, b] = octets;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a === 169 && b === 254) return true; // Link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
    if (a === 192 && b === 168) return true; // RFC1918
    if (a === 192 && b === 0) return true; // Reserved
    if (a >= 224) return true; // Multicast & reserved
    return false;
  }
  if (family === 6) {
    if (normalized === '::' || normalized === '::1') return true;
    if (normalized.startsWith('::ffff:')) {
      return isPrivateOrReservedIp(normalized.slice(7));
    }
    if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true; // ULA
    if (normalized.startsWith('fe8') || normalized.startsWith('fe9') || normalized.startsWith('fea') || normalized.startsWith('feb')) {
      return true; // Link-local
    }
    if (normalized.startsWith('ff')) return true; // Multicast
    return false;
  }
  return true;
}

function sanitizeImapHost(host) {
  const value = typeof host === 'string' && host.trim() ? host.trim().toLowerCase() : 'imap.gmail.com';
  // Allow only standard domain hostnames (block IP literals, schemes, ports, paths, localhost, internal)
  if (
    value === 'localhost' ||
    value.endsWith('.local') ||
    value.endsWith('.internal') ||
    value.includes('://') ||
    value.includes('/') ||
    value.includes(':') ||
    net.isIP(value) !== 0 ||
    !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(value)
  ) {
    return null;
  }
  return value;
}

async function assertPublicImapHost(host) {
  const cleanHost = sanitizeImapHost(host);
  if (!cleanHost) {
    throw new Error('IMAP host must be a valid public domain name.');
  }
  const records = await dns.lookup(cleanHost, { all: true });
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error('IMAP host could not be resolved.');
  }
  for (const rec of records) {
    if (isPrivateOrReservedIp(rec.address)) {
      throw new Error('IMAP host resolves to a restricted private or loopback address.');
    }
  }
  return cleanHost;
}

function serializeJsonForScript(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function sanitizeImapPort(port) {
  const num = Number(port);
  if (num === 993 || num === 143) {
    return num;
  }
  return 993;
}

function sanitizeEmailHtml(rawHtml) {
  if (typeof rawHtml !== 'string' || !rawHtml.trim()) {
    return '';
  }
  return sanitizeHtml(rawHtml, {
    allowedTags: [
      'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
      'p', 'br', 'hr', 'blockquote', 'pre', 'code',
      'div', 'span', 'section', 'article', 'main', 'header', 'footer',
      'strong', 'b', 'em', 'i', 'u', 's', 'small', 'sub', 'sup',
      'ul', 'ol', 'li', 'dl', 'dt', 'dd',
      'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption',
      'a', 'img',
    ],
    allowedAttributes: {
      a: ['href', 'title', 'target', 'rel'],
      img: ['src', 'alt', 'width', 'height'],
      td: ['colspan', 'rowspan', 'align', 'valign'],
      th: ['colspan', 'rowspan', 'align', 'valign'],
      table: ['cellpadding', 'cellspacing', 'border', 'width'],
      '*': ['align'],
    },
    allowedSchemes: ['http', 'https', 'mailto'],
    allowedSchemesByTag: {
      img: ['https', 'http'],
    },
    transformTags: {
      a: sanitizeHtml.simpleTransform('a', {
        target: '_blank',
        rel: 'noopener noreferrer nofollow',
      }),
    },
    disallowedTagsMode: 'discard',
  });
}

function hasEmailImages(safeHtml) {
  if (typeof safeHtml !== 'string' || !safeHtml.trim()) {
    return false;
  }
  return /<img\b[^>]*\bsrc\s*=\s*["']?[^"'\s>]+/i.test(safeHtml);
}

function buildSnippet(text, maxLength = 150) {
  if (typeof text !== 'string') return '';
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxLength) return collapsed;
  return `${collapsed.slice(0, maxLength - 1).trimEnd()}…`;
}

function extractOtpCodes(subject = '', text = '') {
  const combined = `${String(subject || '')}\n${String(text || '')}`;
  const found = new Set();

  // High-confidence patterns near verification keywords
  const keywordRegex =
    /(?:otp|code|passcode|verification|verify|pin|token|one[- ]time|security\s+code|login\s+code|2fa)[^\d\n]{0,36}\b(\d{4,8})\b/gi;
  let match;
  while ((match = keywordRegex.exec(combined)) !== null) {
    const code = match[1];
    if (!isLikelyYearOnly(code, match[0])) {
      found.add(code);
    }
  }

  // Reverse pattern: "123456 is your verification code"
  const reverseRegex =
    /\b(\d{4,8})\b[^\d\n]{1,24}(?:is\s+your|to\s+verify|verification|one[- ]time|otp|login\s+code|security\s+code)/gi;
  while ((match = reverseRegex.exec(combined)) !== null) {
    found.add(match[1]);
  }

  // Google style: "G-123456"
  const gCodeRegex = /\bG-(\d{6})\b/g;
  while ((match = gCodeRegex.exec(combined)) !== null) {
    found.add(`G-${match[1]}`);
  }

  return Array.from(found).slice(0, 3);
}

function isLikelyYearOnly(code, context) {
  if (code.length !== 4) return false;
  const num = Number(code);
  if (num < 1990 || num > 2035) return false;
  const lower = String(context || '').toLowerCase();
  return !lower.includes('pin') && !lower.includes('otp') && !lower.includes('code is');
}

const MAX_PINNED_ACCOUNTS = 3;
const AUTO_SYNC_MIN_INTERVAL_MS = 5 * 60 * 1000;
const MAX_CATCHUP_FETCH_PER_SYNC = 25;
const MAX_CATCHUP_LOOKBACK_DAYS = 14;

function isSyncedRecently(isoTimestamp, windowMs = AUTO_SYNC_MIN_INTERVAL_MS, nowMs = Date.now()) {
  if (!isoTimestamp) return false;
  const syncedMs = new Date(isoTimestamp).getTime();
  if (!Number.isFinite(syncedMs)) return false;
  const elapsed = Number(nowMs) - syncedMs;
  return elapsed >= 0 && elapsed < Number(windowMs);
}

function computeCatchUpSinceDate(
  lastSyncedAt,
  { overlapMs = 24 * 60 * 60 * 1000, maxLookbackDays = MAX_CATCHUP_LOOKBACK_DAYS, nowMs = Date.now() } = {},
) {
  if (!lastSyncedAt) return null;
  const syncedMs = new Date(lastSyncedAt).getTime();
  if (!Number.isFinite(syncedMs)) return null;
  const floorMs = Number(nowMs) - Number(maxLookbackDays) * 24 * 60 * 60 * 1000;
  const rawSinceMs = syncedMs - Number(overlapMs);
  return new Date(Math.max(floorMs, Math.min(rawSinceMs, Number(nowMs))));
}

/**
 * @param {number[]} serverUidsDesc
 * @param {{
 *   cursorValid?: boolean,
 *   lastSyncedUid?: number | null,
 *   existingUids?: number[],
 *   minLatest?: number,
 *   maxFetch?: number,
 *   hasSinceFilter?: boolean,
 * }} [options]
 */
function selectCatchUpUids(
  serverUidsDesc,
  {
    cursorValid = false,
    lastSyncedUid = null,
    existingUids = [],
    minLatest = 3,
    maxFetch = MAX_CATCHUP_FETCH_PER_SYNC,
    hasSinceFilter = false,
  } = {},
) {
  const desc = Array.isArray(serverUidsDesc)
    ? serverUidsDesc.map(Number).filter(Number.isFinite).sort((a, b) => b - a)
    : [];
  if (desc.length === 0) {
    return { targetUids: [], remainingNewCount: 0, highestServerUid: null };
  }

  const highestServerUid = desc[0];
  const existingSet = new Set(
    (Array.isArray(existingUids) ? existingUids : []).map(Number).filter(Number.isFinite),
  );
  const safeMax = Math.max(1, Number(maxFetch) || MAX_CATCHUP_FETCH_PER_SYNC);
  const safeMin = Math.max(1, Number(minLatest) || 3);

  let candidates;
  if (cursorValid && lastSyncedUid !== null && Number.isFinite(Number(lastSyncedUid))) {
    const cursorNum = Number(lastSyncedUid);
    candidates = desc.filter((uid) => uid > cursorNum && !existingSet.has(uid));
  } else if (hasSinceFilter) {
    candidates = desc.filter((uid) => !existingSet.has(uid));
  } else {
    candidates = desc.slice(0, safeMin).filter((uid) => !existingSet.has(uid));
  }

  const targetUids = candidates.slice(0, safeMax);
  const remainingNewCount = Math.max(0, candidates.length - targetUids.length);
  return { targetUids, remainingNewCount, highestServerUid };
}

function toTimestampOrMax(value) {
  if (!value) return Number.MAX_SAFE_INTEGER;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : Number.MAX_SAFE_INTEGER;
}

function toOrderOrMax(value) {
  if (value === null || value === undefined || value === '') return Number.MAX_SAFE_INTEGER;
  const num = Number(value);
  return Number.isFinite(num) ? num : Number.MAX_SAFE_INTEGER;
}

function sortAccountsForDisplay(accounts) {
  if (!Array.isArray(accounts)) return [];
  const list = [...accounts];
  list.sort((a, b) => {
    const aPinned = Boolean(a && a.pinned);
    const bPinned = Boolean(b && b.pinned);
    if (aPinned !== bPinned) return aPinned ? -1 : 1;

    const orderDiff = toOrderOrMax(a && a.sortOrder) - toOrderOrMax(b && b.sortOrder);
    if (orderDiff !== 0) return orderDiff;

    if (aPinned && bPinned) {
      const pinDiff = toTimestampOrMax(a && a.pinnedAt) - toTimestampOrMax(b && b.pinnedAt);
      if (pinDiff !== 0) return pinDiff;
    }

    const createdDiff = toTimestampOrMax(a && a.createdAt) - toTimestampOrMax(b && b.createdAt);
    if (createdDiff !== 0) return createdDiff;

    return String((a && a.id) || '').localeCompare(String((b && b.id) || ''));
  });
  return list;
}

function isAccountDeleted(account) {
  return Boolean(account && account.deleted === true);
}

function sortDeletedAccounts(accounts) {
  if (!Array.isArray(accounts)) return [];
  const list = [...accounts];
  list.sort((a, b) => {
    const aMs = a && a.deletedAt ? new Date(a.deletedAt).getTime() : 0;
    const bMs = b && b.deletedAt ? new Date(b.deletedAt).getTime() : 0;
    const safeA = Number.isFinite(aMs) ? aMs : 0;
    const safeB = Number.isFinite(bMs) ? bMs : 0;
    if (safeB !== safeA) return safeB - safeA;
    return String((a && a.email) || '').localeCompare(String((b && b.email) || ''));
  });
  return list;
}

function sanitizeAccountForClient(account) {
  if (!account) return null;
  const sortOrderNum = account.sortOrder === null || account.sortOrder === undefined || account.sortOrder === ''
    ? NaN
    : Number(account.sortOrder);
  return {
    id: account.id,
    email: account.email,
    label: account.label || account.email.split('@')[0],
    host: account.host || 'imap.gmail.com',
    port: account.port || 993,
    secure: account.secure !== false,
    color: account.color || ACCOUNT_COLORS[0],
    hasPassword: Boolean(account.encryptedAppPassword),
    status: account.status || 'idle',
    lastSyncedAt: account.lastSyncedAt || null,
    lastSpamSyncedAt: account.lastSpamSyncedAt || null,
    lastTrashSyncedAt: account.lastTrashSyncedAt || null,
    lastError: account.lastError || null,
    totalMessages: Number(account.totalMessages || 0),
    unreadCount: Number(account.unreadCount || 0),
    indexedCount: Number(account.indexedCount || 0),
    pinned: Boolean(account.pinned),
    pinnedAt: account.pinnedAt || null,
    sortOrder: Number.isFinite(sortOrderNum) ? sortOrderNum : null,
    deleted: Boolean(account.deleted),
    deletedAt: account.deletedAt || null,
    createdAt: account.createdAt || null,
    updatedAt: account.updatedAt || null,
  };
}

function sanitizeMessageSummary(msg, accountMap = null) {
  const acc = accountMap && accountMap.get ? accountMap.get(msg.accountId) : null;
  return {
    _id: msg._id,
    accountId: msg.accountId,
    accountEmail: msg.accountEmail || (acc ? acc.email : ''),
    accountLabel: acc ? acc.label : (msg.accountLabel || ''),
    accountColor: acc ? acc.color : (msg.accountColor || '#22d3ee'),
    uid: msg.uid,
    folder: normalizeFolder(msg.folder),
    subject: msg.subject || '(No Subject)',
    fromName: msg.fromName || '',
    fromAddress: msg.fromAddress || 'unknown',
    date: msg.date || new Date(msg.timestamp || Date.now()).toISOString(),
    timestamp: Number(msg.timestamp || 0),
    snippet: msg.snippet || '',
    hasAttachments: Boolean(msg.hasAttachments),
    attachmentCount: Array.isArray(msg.attachmentsMeta) ? msg.attachmentsMeta.length : 0,
    seen: Boolean(msg.seen),
    flagged: Boolean(msg.flagged),
    otpCodes: Array.isArray(msg.otpCodes) ? msg.otpCodes : [],
  };
}

function mergeLatestPerAccount(messages, perAccount = 3) {
  const groups = new Map();
  const sorted = [...messages].sort((a, b) => {
    const diff = Number(b.timestamp || 0) - Number(a.timestamp || 0);
    return diff !== 0 ? diff : Number(b.uid || 0) - Number(a.uid || 0);
  });

  const merged = [];
  for (const msg of sorted) {
    const count = groups.get(msg.accountId) || 0;
    if (count < perAccount) {
      merged.push(msg);
      groups.set(msg.accountId, count + 1);
    }
  }
  return merged;
}

/**
 * @param {any} value
 * @returns {string}
 */
function normalizeMessageIdKey(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return '';
  return trimmed.replace(/^<+|>+$/g, '').trim();
}

/**
 * Filter lightweight IMAP envelope entries against already-cached RFC 822 messageIds
 * so we only download full message sources for truly unsynchronized emails.
 *
 * @param {Array<{ uid: number, messageId?: string | null }>} envelopeEntries
 * @param {Iterable<string>} existingMessageIds
 */
function filterUnsynchronizedCandidates(envelopeEntries, existingMessageIds) {
  const known = new Set();
  if (existingMessageIds) {
    for (const raw of existingMessageIds) {
      const key = normalizeMessageIdKey(raw);
      if (key) known.add(key);
    }
  }
  const newUids = [];
  let skippedCachedCount = 0;
  for (const entry of Array.isArray(envelopeEntries) ? envelopeEntries : []) {
    const uid = Number(entry && entry.uid);
    if (!Number.isFinite(uid)) continue;
    const key = normalizeMessageIdKey(entry && entry.messageId);
    if (key && known.has(key)) {
      skippedCachedCount += 1;
      continue;
    }
    newUids.push(uid);
  }
  return { newUids, skippedCachedCount };
}

/**
 * Merge two message summary arrays with _id deduplication and strict newest-on-top order.
 * Incoming items replace existing items with the same _id.
 *
 * @param {Array<any>} existing
 * @param {Array<any>} incoming
 */
function mergeSortedMessages(existing, incoming) {
  const byId = new Map();
  for (const msg of Array.isArray(existing) ? existing : []) {
    if (msg && msg._id) byId.set(msg._id, msg);
  }
  for (const msg of Array.isArray(incoming) ? incoming : []) {
    if (msg && msg._id) byId.set(msg._id, msg);
  }
  return Array.from(byId.values()).sort((a, b) => {
    const tsDiff = Number(b.timestamp || 0) - Number(a.timestamp || 0);
    if (tsDiff !== 0) return tsDiff;
    const uidDiff = Number(b.uid || 0) - Number(a.uid || 0);
    if (uidDiff !== 0) return uidDiff;
    const aid = String(a._id || '');
    const bid = String(b._id || '');
    return bid < aid ? -1 : (bid > aid ? 1 : 0);
  });
}

function matchesSearchQuery(msg, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return true;
  const tokens = q.split(/\s+/).filter(Boolean);
  const haystack = [
    msg.subject,
    msg.fromName,
    msg.fromAddress,
    msg.snippet,
    msg.text,
    msg.accountEmail,
    msg.to,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return tokens.every((tok) => haystack.includes(tok));
}

/**
 * @param {Array<any>} messages
 * @param {{ beforeUid?: number | null, limit?: number }} [options]
 */
function paginateHistoryChunk(messages, { beforeUid = null, limit = 10 } = {}) {
  const desc = [...messages].sort((a, b) => {
    const uidDiff = Number(b.uid || 0) - Number(a.uid || 0);
    return uidDiff !== 0 ? uidDiff : Number(b.timestamp || 0) - Number(a.timestamp || 0);
  });

  const filtered =
    beforeUid !== null && beforeUid !== undefined && Number.isFinite(Number(beforeUid))
      ? desc.filter((m) => Number(m.uid) < Number(beforeUid))
      : desc;

  const items = filtered.slice(0, limit);
  const hasMore = filtered.length > limit;
  const oldestUid = items.length > 0 ? Number(items[items.length - 1].uid) : null;

  return { items, hasMore, oldestUid };
}

function parseCorsOrigins(rawValue) {
  const allowed = new Set();
  if (typeof rawValue !== 'string' || !rawValue.trim()) {
    return allowed;
  }
  for (const part of rawValue.split(',')) {
    const trimmed = part.trim();
    if (!trimmed || trimmed === '*') continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        allowed.add(parsed.origin.toLowerCase());
      }
    } catch {
      // Ignore invalid origin entries safely
    }
  }
  return allowed;
}

function isAllowedCorsOrigin(origin, allowedSet) {
  if (typeof origin !== 'string' || !origin || !allowedSet || allowedSet.size === 0) {
    return false;
  }
  try {
    const parsed = new URL(origin);
    return allowedSet.has(parsed.origin.toLowerCase());
  } catch {
    return false;
  }
}

module.exports = {
  ACCOUNT_COLORS,
  MAIL_FOLDERS,
  normalizeFolder,
  buildMessageId,
  resolveFolderFilter,
  findSpecialFolderPath,
  isValidEmail,
  normalizeAppPassword,
  pickAccountColor,
  isPrivateOrReservedIp,
  sanitizeImapHost,
  assertPublicImapHost,
  serializeJsonForScript,
  sanitizeImapPort,
  sanitizeEmailHtml,
  hasEmailImages,
  buildSnippet,
  extractOtpCodes,
  MAX_PINNED_ACCOUNTS,
  AUTO_SYNC_MIN_INTERVAL_MS,
  MAX_CATCHUP_FETCH_PER_SYNC,
  MAX_CATCHUP_LOOKBACK_DAYS,
  isSyncedRecently,
  computeCatchUpSinceDate,
  selectCatchUpUids,
  isAccountDeleted,
  sortAccountsForDisplay,
  sortDeletedAccounts,
  sanitizeAccountForClient,
  sanitizeMessageSummary,
  mergeLatestPerAccount,
  normalizeMessageIdKey,
  filterUnsynchronizedCandidates,
  mergeSortedMessages,
  matchesSearchQuery,
  paginateHistoryChunk,
  parseCorsOrigins,
  isAllowedCorsOrigin,
};
