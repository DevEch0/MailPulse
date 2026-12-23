const { ImapFlow } = require('imapflow');
const { simpleParser } = require('mailparser');
const { decryptSecret } = require('./crypto');
const {
  sanitizeEmailHtml,
  buildSnippet,
  extractOtpCodes,
  assertPublicImapHost,
  sanitizeImapPort,
  normalizeFolder,
  buildMessageId,
  findSpecialFolderPath,
  MAX_CATCHUP_FETCH_PER_SYNC,
  computeCatchUpSinceDate,
  selectCatchUpUids,
  normalizeMessageIdKey,
  filterUnsynchronizedCandidates,
} = require('./mail-utils');

const MAX_STORED_TEXT_CHARS = 32000; // ~32 KB per message to protect Atlas M0 512 MB limit
const MAX_STORED_HTML_CHARS = 64000; // ~64 KB per message

function formatImapError(err) {
  const raw = String((err && (err.responseText || err.message)) || err || 'Unknown IMAP error');
  const lower = raw.toLowerCase();
  if (lower.includes('invalid credentials') || lower.includes('application-specific password') || lower.includes('authenticationfailed') || lower.includes('web login required')) {
    return 'Authentication failed. Use a valid 16-character Google App Password (with 2-Step Verification enabled).';
  }
  if (lower.includes('too many simultaneous connections') || lower.includes('overquota') || lower.includes('bandwidth') || lower.includes('rate limit') || lower.includes('throttle')) {
    return 'Gmail IMAP rate or connection limit reached. Wait a minute before retrying.';
  }
  if (lower.includes('restricted private or loopback')) {
    return 'IMAP host must point to a public mail server.';
  }
  if (lower.includes('enotfound') || lower.includes('getaddrinfo') || lower.includes('could not be resolved')) {
    return 'IMAP server hostname could not be resolved. Check the host setting and internet access.';
  }
  if (lower.includes('etimedout') || lower.includes('timeout')) {
    return 'Connection to the IMAP server timed out. Please try again.';
  }
  if (lower.includes('econnrefused')) {
    return 'Connection refused by IMAP server. Verify host and port (Gmail uses imap.gmail.com:993).';
  }
  if (lower.includes('unsupported state or unable to authenticate data')) {
    return 'Stored app password could not be decrypted with the current server key. Please edit the account and re-enter its App Password.';
  }
  return raw.length > 220 ? `${raw.slice(0, 217)}…` : raw;
}

async function createImapClient(account, password) {
  const host = await assertPublicImapHost(account.host);
  const port = sanitizeImapPort(account.port);
  const client = new ImapFlow({
    host,
    port,
    secure: port === 993 ? true : account.secure !== false,
    auth: {
      user: account.email,
      pass: password,
    },
    logger: false,
    connectionTimeout: 12000,
    greetingTimeout: 10000,
    socketTimeout: 20000,
  });
  // Prevent unhandled EventEmitter errors from crashing the process
  client.on('error', () => {});
  return client;
}

async function resolveMailboxPath(client, folder = 'inbox') {
  const safeFolder = normalizeFolder(folder);
  const mailboxes = await client.list();
  return findSpecialFolderPath(mailboxes, safeFolder);
}

function readUidValidity(client) {
  const raw = client && client.mailbox ? client.mailbox.uidValidity : null;
  if (raw === null || raw === undefined || raw === '') return null;
  return String(raw);
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function parseImapMessage(account, msg, folder = 'inbox', mailboxPath = null) {
  const safeFolder = normalizeFolder(folder);
  const parsed = msg.source ? await simpleParser(msg.source) : null;
  const fromObj = parsed && parsed.from && parsed.from.value && parsed.from.value[0]
    ? parsed.from.value[0]
    : (msg.envelope && msg.envelope.from && msg.envelope.from[0] ? msg.envelope.from[0] : {});

  const toText = parsed && parsed.to
    ? (Array.isArray(parsed.to) ? parsed.to.map((t) => t.text).join(', ') : parsed.to.text)
    : '';

  const subject = (parsed && parsed.subject) || (msg.envelope && msg.envelope.subject) || '(No Subject)';
  const dateObj = (parsed && parsed.date) || (msg.envelope && msg.envelope.date) || new Date();
  const timestamp = dateObj instanceof Date && !Number.isNaN(dateObj.getTime()) ? dateObj.getTime() : Date.now();
  const fullText = (parsed && parsed.text) ? String(parsed.text) : '';
  const text = fullText.slice(0, MAX_STORED_TEXT_CHARS);
  const rawHtml = (parsed && parsed.html) ? String(parsed.html) : '';
  const htmlSafe = rawHtml ? sanitizeEmailHtml(rawHtml).slice(0, MAX_STORED_HTML_CHARS) : '';

  const attachmentsMeta = parsed && Array.isArray(parsed.attachments)
    ? parsed.attachments.slice(0, 20).map((att) => ({
        filename: String(att.filename || 'attachment').slice(0, 120),
        contentType: String(att.contentType || 'application/octet-stream').slice(0, 80),
        size: Number(att.size || 0),
      }))
    : [];

  const flags = msg.flags instanceof Set ? msg.flags : new Set();
  const snippetSource = fullText || (rawHtml ? rawHtml.replace(/<[^>]+>/g, ' ') : subject);
  const otpCodes = extractOtpCodes(subject, fullText.slice(0, 12000) || snippetSource.slice(0, 12000));

  return {
    _id: buildMessageId(account.id, safeFolder, msg.uid),
    type: 'message',
    accountId: account.id,
    accountEmail: account.email,
    folder: safeFolder,
    mailboxPath: mailboxPath ? String(mailboxPath) : null,
    uid: Number(msg.uid),
    messageId: (parsed && parsed.messageId) || (msg.envelope && msg.envelope.messageId) || `${account.id}:${safeFolder}:${msg.uid}`,
    subject: String(subject).trim().slice(0, 300) || '(No Subject)',
    fromName: String(fromObj.name || '').trim().slice(0, 120),
    fromAddress: String(fromObj.address || 'unknown').trim().slice(0, 200),
    to: String(toText || account.email).trim().slice(0, 300),
    date: new Date(timestamp).toISOString(),
    timestamp,
    snippet: buildSnippet(snippetSource, 160),
    text,
    htmlSafe,
    hasAttachments: attachmentsMeta.length > 0,
    attachmentsMeta,
    seen: flags.has('\\Seen'),
    flagged: flags.has('\\Flagged'),
    otpCodes,
    updatedAt: new Date().toISOString(),
  };
}

async function verifyImapConnection(account, plainPassword = null) {
  const password = plainPassword || decryptSecret(account.encryptedAppPassword);
  const client = await createImapClient(account, password);
  try {
    await client.connect();
    const lock = await client.getMailboxLock('INBOX', { readOnly: true });
    try {
      const exists = Number(client.mailbox ? client.mailbox.exists : 0);
      return { ok: true, totalMessages: exists };
    } finally {
      lock.release();
    }
  } finally {
    try {
      await client.logout();
    } catch {
      client.close();
    }
  }
}

async function fetchMessagesFromImap(account, { beforeUid = null, limit = 3, folder = 'inbox' } = {}) {
  const safeFolder = normalizeFolder(folder);
  const password = decryptSecret(account.encryptedAppPassword);
  const client = await createImapClient(account, password);

  try {
    await client.connect();
    const mailboxPath = await resolveMailboxPath(client, safeFolder);
    if (!mailboxPath) {
      return { messages: [], totalMessages: 0, hasMoreOnServer: false, folderNotFound: true, mailboxPath: null };
    }

    const lock = await client.getMailboxLock(mailboxPath, { readOnly: true });
    try {
      const totalMessages = Number(client.mailbox ? client.mailbox.exists : 0);
      const uidValidity = readUidValidity(client);
      if (totalMessages === 0) {
        return { messages: [], totalMessages: 0, hasMoreOnServer: false, mailboxPath, uidValidity };
      }

      const uidsRaw = await client.search({ all: true }, { uid: true });
      const descUids = Array.isArray(uidsRaw)
        ? uidsRaw.map(Number).filter(Number.isFinite).sort((a, b) => b - a)
        : [];

      const filtered = beforeUid !== null && Number.isFinite(Number(beforeUid))
        ? descUids.filter((u) => u < Number(beforeUid))
        : descUids;

      const targetUids = filtered.slice(0, limit);
      const hasMoreOnServer = filtered.length > limit;

      if (targetUids.length === 0) {
        return { messages: [], totalMessages: descUids.length, hasMoreOnServer: false, mailboxPath, uidValidity };
      }

      const fetched = [];
      for await (const msg of client.fetch(targetUids, { uid: true, flags: true, envelope: true, source: true }, { uid: true })) {
        const doc = await parseImapMessage(account, msg, safeFolder, mailboxPath);
        fetched.push(doc);
      }

      fetched.sort((a, b) => (b.timestamp - a.timestamp) || (b.uid - a.uid));
      return {
        messages: fetched,
        totalMessages: descUids.length,
        hasMoreOnServer,
        mailboxPath,
        uidValidity,
      };
    } finally {
      lock.release();
    }
  } finally {
    try {
      await client.logout();
    } catch {
      client.close();
    }
  }
}

async function searchMessagesOnImap(account, query, limit = 20, folder = 'inbox') {
  const safeFolder = normalizeFolder(folder);
  const password = decryptSecret(account.encryptedAppPassword);
  const client = await createImapClient(account, password);
  const safeQuery = String(query || '').trim().slice(0, 120);
  if (!safeQuery) return [];

  try {
    await client.connect();
    const mailboxPath = await resolveMailboxPath(client, safeFolder);
    if (!mailboxPath) return [];

    const lock = await client.getMailboxLock(mailboxPath, { readOnly: true });
    try {
      const uidsRaw = await client.search(
        {
          or: [
            { subject: safeQuery },
            { from: safeQuery },
            { body: safeQuery },
          ],
        },
        { uid: true },
      );
      const targetUids = Array.isArray(uidsRaw)
        ? uidsRaw.map(Number).filter(Number.isFinite).sort((a, b) => b - a).slice(0, limit)
        : [];

      if (targetUids.length === 0) return [];

      const fetched = [];
      for await (const msg of client.fetch(targetUids, { uid: true, flags: true, envelope: true, source: true }, { uid: true })) {
        const doc = await parseImapMessage(account, msg, safeFolder, mailboxPath);
        fetched.push(doc);
      }
      fetched.sort((a, b) => b.timestamp - a.timestamp);
      return fetched;
    } finally {
      lock.release();
    }
  } finally {
    try {
      await client.logout();
    } catch {
      client.close();
    }
  }
}

async function syncCatchUpFromImap(
  account,
  {
    folder = 'inbox',
    lastSyncedAt = null,
    lastSyncedUid = null,
    lastMailboxPath = null,
    lastUidValidity = null,
    existingEntries = [],
    minLatest = 3,
    maxFetch = MAX_CATCHUP_FETCH_PER_SYNC,
    batchSize = 5,
  } = {},
) {
  const safeFolder = normalizeFolder(folder);
  const password = decryptSecret(account.encryptedAppPassword);
  const client = await createImapClient(account, password);

  try {
    await client.connect();
    const mailboxPath = await resolveMailboxPath(client, safeFolder);
    if (!mailboxPath) {
      return {
        messages: [],
        totalMessages: 0,
        mailboxPath: null,
        uidValidity: null,
        highestServerUid: null,
        hasMoreOnServer: false,
        remainingNewCount: 0,
        folderNotFound: true,
      };
    }

    const lock = await client.getMailboxLock(mailboxPath, { readOnly: true });
    try {
      const totalMessages = Number(client.mailbox ? client.mailbox.exists : 0);
      const uidValidity = readUidValidity(client);
      if (totalMessages === 0) {
        return {
          messages: [],
          totalMessages: 0,
          mailboxPath,
          uidValidity,
          highestServerUid: null,
          hasMoreOnServer: false,
          remainingNewCount: 0,
          folderNotFound: false,
        };
      }

      const numericCursor = lastSyncedUid !== null && lastSyncedUid !== undefined && lastSyncedUid !== ''
        ? Number(lastSyncedUid)
        : null;
      const cursorValid = Boolean(
        numericCursor !== null
        && Number.isFinite(numericCursor)
        && numericCursor > 0
        && lastMailboxPath === mailboxPath
        && (!lastUidValidity || !uidValidity || String(lastUidValidity) === String(uidValidity)),
      );

      const sinceDate = cursorValid ? null : computeCatchUpSinceDate(lastSyncedAt);
      let searchQuery;
      if (cursorValid) {
        searchQuery = { uid: `${numericCursor + 1}:*` };
      } else if (sinceDate) {
        searchQuery = { since: sinceDate };
      } else {
        searchQuery = { all: true };
      }

      const uidsRaw = await client.search(searchQuery, { uid: true });
      const descUids = Array.isArray(uidsRaw)
        ? uidsRaw.map(Number).filter(Number.isFinite).sort((a, b) => b - a)
        : [];

      // Filter cached UIDs strictly to docs that belong to the same mailbox UID space
      const matchingExistingUids = Array.isArray(existingEntries)
        ? existingEntries
            .filter((entry) => {
              if (!entry) return false;
              const entryPath = entry.mailboxPath || (safeFolder === 'inbox' ? 'INBOX' : null);
              return entryPath === mailboxPath;
            })
            .map((entry) => Number(entry.uid))
            .filter(Number.isFinite)
        : [];

      const existingMessageIdKeys = Array.isArray(existingEntries)
        ? existingEntries
            .map((entry) => normalizeMessageIdKey(entry && entry.messageId))
            .filter(Boolean)
        : [];

      let { targetUids, remainingNewCount, highestServerUid: rawHighest } = selectCatchUpUids(descUids, {
        cursorValid,
        lastSyncedUid: numericCursor,
        existingUids: matchingExistingUids,
        minLatest,
        maxFetch,
        hasSinceFilter: Boolean(!cursorValid && sinceDate),
      });

      // When migrating across mailbox UID spaces (e.g. INBOX -> All Mail) or missing a UID cursor,
      // do a lightweight envelope-only check first so already-cached emails are NOT re-downloaded.
      let skippedCachedCount = 0;
      if (!cursorValid && existingMessageIdKeys.length > 0 && descUids.length > 0) {
        const probePool = sinceDate
          ? descUids.filter((u) => !matchingExistingUids.includes(u)).slice(0, Math.max(maxFetch * 2, 60))
          : targetUids;

        if (probePool.length > 0) {
          const envelopeEntries = [];
          for await (const envMsg of client.fetch(probePool, { uid: true, envelope: true }, { uid: true })) {
            envelopeEntries.push({
              uid: Number(envMsg.uid),
              messageId: envMsg.envelope && envMsg.envelope.messageId ? envMsg.envelope.messageId : null,
            });
          }
          envelopeEntries.sort((a, b) => b.uid - a.uid);
          const filtered = filterUnsynchronizedCandidates(envelopeEntries, existingMessageIdKeys);
          skippedCachedCount = filtered.skippedCachedCount;
          targetUids = filtered.newUids.slice(0, maxFetch);
          const probedRemaining = Math.max(0, filtered.newUids.length - targetUids.length);
          const unprobedCount = sinceDate
            ? Math.max(0, descUids.filter((u) => !matchingExistingUids.includes(u)).length - probePool.length)
            : 0;
          remainingNewCount = probedRemaining + unprobedCount;
        }
      }

      let highestServerUid = rawHighest;
      if (cursorValid) {
        highestServerUid = rawHighest !== null
          ? Math.max(numericCursor, rawHighest)
          : numericCursor;
      } else if (highestServerUid === null && sinceDate) {
        const uidNext = Number(client.mailbox ? client.mailbox.uidNext : 0);
        if (Number.isFinite(uidNext) && uidNext > 1) {
          highestServerUid = uidNext - 1;
        }
      }

      const safeBatchSize = Math.max(1, Math.min(Number(batchSize) || 5, 10));
      const fetched = [];
      for (let i = 0; i < targetUids.length; i += safeBatchSize) {
        const batch = targetUids.slice(i, i + safeBatchSize);
        for await (const msg of client.fetch(batch, { uid: true, flags: true, envelope: true, source: true }, { uid: true })) {
          const doc = await parseImapMessage(account, msg, safeFolder, mailboxPath);
          fetched.push(doc);
        }
        if (i + safeBatchSize < targetUids.length) {
          await sleepMs(150);
        }
      }

      fetched.sort((a, b) => (b.timestamp - a.timestamp) || (b.uid - a.uid));
      const knownCountAfter = Math.max(matchingExistingUids.length, existingMessageIdKeys.length) + targetUids.length;
      const hasMoreOnServer = remainingNewCount > 0 || totalMessages > knownCountAfter;

      return {
        messages: fetched,
        totalMessages,
        mailboxPath,
        uidValidity,
        highestServerUid,
        hasMoreOnServer,
        remainingNewCount,
        skippedCachedCount,
        folderNotFound: false,
      };
    } finally {
      lock.release();
    }
  } finally {
    try {
      await client.logout();
    } catch {
      client.close();
    }
  }
}

async function deleteMessageOnImap(account, uid, folder = 'inbox', sourceMailboxPath = null) {
  const safeFolder = normalizeFolder(folder);
  const numericUid = Number(uid);
  if (!Number.isFinite(numericUid) || numericUid <= 0) {
    throw new Error('Invalid message UID.');
  }

  const password = decryptSecret(account.encryptedAppPassword);
  const client = await createImapClient(account, password);

  try {
    await client.connect();
    const mailboxes = await client.list();
    const explicitPath = typeof sourceMailboxPath === 'string' && sourceMailboxPath.trim()
      ? sourceMailboxPath.trim()
      : null;
    const sourcePath = explicitPath || findSpecialFolderPath(mailboxes, safeFolder);
    if (!sourcePath) {
      return { ok: true, action: 'deleted_permanently', alreadyMissing: true, mailbox: null };
    }
    const trashPath = findSpecialFolderPath(mailboxes, 'trash');

    const lock = await client.getMailboxLock(sourcePath, { readOnly: false });
    try {
      const exists = await client.fetchOne(String(numericUid), { uid: true }, { uid: true });
      if (!exists) {
        return { ok: true, action: safeFolder === 'trash' ? 'deleted_permanently' : 'moved_to_trash', alreadyMissing: true, mailbox: sourcePath };
      }

      if (safeFolder === 'trash' || !trashPath || trashPath === sourcePath) {
        const deleted = await client.messageDelete(String(numericUid), { uid: true });
        if (!deleted) {
          throw new Error('Could not permanently delete this message on Gmail.');
        }
        return { ok: true, action: 'deleted_permanently', alreadyMissing: false, mailbox: sourcePath };
      }

      const moved = await client.messageMove(String(numericUid), trashPath, { uid: true });
      if (!moved) {
        throw new Error('Could not move this message to Gmail Trash.');
      }
      return { ok: true, action: 'moved_to_trash', alreadyMissing: false, mailbox: sourcePath, trashMailbox: trashPath };
    } finally {
      lock.release();
    }
  } finally {
    try {
      await client.logout();
    } catch {
      client.close();
    }
  }
}

async function restoreMessageOnImap(account, uid) {
  const numericUid = Number(uid);
  if (!Number.isFinite(numericUid) || numericUid <= 0) {
    throw new Error('Invalid message UID.');
  }

  const password = decryptSecret(account.encryptedAppPassword);
  const client = await createImapClient(account, password);

  try {
    await client.connect();
    const mailboxes = await client.list();
    const trashPath = findSpecialFolderPath(mailboxes, 'trash');
    if (!trashPath) {
      return { ok: true, action: 'restored', alreadyMissing: true, mailbox: null, targetMailbox: 'INBOX' };
    }

    const lock = await client.getMailboxLock(trashPath, { readOnly: false });
    try {
      const exists = await client.fetchOne(String(numericUid), { uid: true }, { uid: true });
      if (!exists) {
        return { ok: true, action: 'restored', alreadyMissing: true, mailbox: trashPath, targetMailbox: 'INBOX' };
      }

      const moved = await client.messageMove(String(numericUid), 'INBOX', { uid: true });
      if (!moved) {
        throw new Error('Could not move this message back to Gmail Inbox.');
      }
      return { ok: true, action: 'restored', alreadyMissing: false, mailbox: trashPath, targetMailbox: 'INBOX' };
    } finally {
      lock.release();
    }
  } finally {
    try {
      await client.logout();
    } catch {
      client.close();
    }
  }
}

module.exports = {
  formatImapError,
  verifyImapConnection,
  fetchMessagesFromImap,
  syncCatchUpFromImap,
  searchMessagesOnImap,
  deleteMessageOnImap,
  restoreMessageOnImap,
};
