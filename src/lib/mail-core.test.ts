import test from 'node:test';
import assert from 'node:assert/strict';
import cryptoLib from './crypto.js';
import mailUtils from './mail-utils.js';
import dbLib from './db.js';

test('scrypt password hashing verifies matching password and rejects wrong password', () => {
  const hash = cryptoLib.hashPassword('StrongPass!99');
  assert.equal(cryptoLib.verifyPassword('StrongPass!99', hash), true);
  assert.equal(cryptoLib.verifyPassword('WrongPass', hash), false);
  assert.equal(cryptoLib.verifyPassword('StrongPass!99', 'invalid'), false);
});

test('AES-256-GCM encryptSecret / decryptSecret roundtrip and tamper rejection', () => {
  const secret = 'abcd efgh ijkl mnop';
  const encrypted = cryptoLib.encryptSecret(secret);
  assert.notEqual(encrypted, secret);
  assert.equal(cryptoLib.decryptSecret(encrypted), secret);

  const parts = encrypted.split(':');
  const tampered = `${parts[0]}:${parts[1]}:${parts[2].slice(0, -2)}00`;
  assert.throws(() => cryptoLib.decryptSecret(tampered));
});

test('extractOtpCodes finds verification codes without false year matches', () => {
  const codes1 = mailUtils.extractOtpCodes('Your login OTP', 'Use verification code 482910 to sign in before 2026.');
  assert.deepEqual(codes1, ['482910']);

  const codes2 = mailUtils.extractOtpCodes('Google Verification', 'G-774123 is your Google verification code.');
  assert.ok(codes2.includes('G-774123') || codes2.includes('774123'));

  const noCodes = mailUtils.extractOtpCodes('Annual summary 2026', 'Here is your newsletter for year 2026.');
  assert.deepEqual(noCodes, []);
});

test('sanitizeEmailHtml strips scripts, event handlers, and javascript URLs', () => {
  const dirty = '<p>Hello <a href="javascript:alert(1)" onclick="evil()">bad</a> <a href="https://example.com">ok</a><script>alert(2)</script><img src="x" onerror="alert(3)"></p>';
  const clean = mailUtils.sanitizeEmailHtml(dirty);
  assert.equal(clean.includes('<script'), false);
  assert.equal(clean.includes('onclick'), false);
  assert.equal(clean.includes('onerror'), false);
  assert.equal(clean.includes('javascript:'), false);
  assert.equal(clean.includes('https://example.com'), true);
});

test('sanitizeImapHost blocks IP literals, schemes, internal domains, and localhost', () => {
  assert.equal(mailUtils.sanitizeImapHost('imap.gmail.com'), 'imap.gmail.com');
  assert.equal(mailUtils.sanitizeImapHost('localhost'), null);
  assert.equal(mailUtils.sanitizeImapHost('metadata.google.internal'), null);
  assert.equal(mailUtils.sanitizeImapHost('127.0.0.1'), null);
  assert.equal(mailUtils.sanitizeImapHost('http://imap.gmail.com'), null);
});

test('isPrivateOrReservedIp blocks loopback, RFC1918, metadata, and IPv6 internal ranges', () => {
  assert.equal(mailUtils.isPrivateOrReservedIp('127.0.0.1'), true);
  assert.equal(mailUtils.isPrivateOrReservedIp('169.254.169.254'), true);
  assert.equal(mailUtils.isPrivateOrReservedIp('10.0.0.5'), true);
  assert.equal(mailUtils.isPrivateOrReservedIp('172.16.10.1'), true);
  assert.equal(mailUtils.isPrivateOrReservedIp('192.168.1.2'), true);
  assert.equal(mailUtils.isPrivateOrReservedIp('::1'), true);
  assert.equal(mailUtils.isPrivateOrReservedIp('::ffff:127.0.0.1'), true);
  assert.equal(mailUtils.isPrivateOrReservedIp('fd00::1'), true);
  assert.equal(mailUtils.isPrivateOrReservedIp('142.250.190.108'), false);
});

test('serializeJsonForScript escapes script-breaking characters', () => {
  const safe = mailUtils.serializeJsonForScript({ collectionName: 'a</script><script>alert(1)</script>' });
  assert.equal(safe.includes('</script>'), false);
  assert.equal(safe.includes('\\u003c/script\\u003e'), true);
});

test('normalizeAppPassword strips spaces and validates email addresses', () => {
  assert.equal(mailUtils.normalizeAppPassword('ab cd ef gh ij kl mn op'), 'abcdefghijklmnop');
  assert.equal(mailUtils.isValidEmail('user@gmail.com'), true);
  assert.equal(mailUtils.isValidEmail('not-an-email'), false);
});

test('single-collection memory DB supports latest 3, 10-chunk scroll-up history, All Mails merge, and search', async () => {
  const db = dbLib.createMemoryDatabase();
  const col = db.collection;

  // Insert 15 messages for acc_1 and 5 messages for acc_2 into ONE collection
  for (let uid = 1; uid <= 15; uid++) {
    await col.insertOne({
      _id: `message:acc_1:${uid}`,
      type: 'message',
      accountId: 'acc_1',
      accountEmail: 'first@gmail.com',
      uid,
      subject: uid === 7 ? 'Invoice from Stripe' : `First Msg ${uid}`,
      fromAddress: 'sender@example.com',
      timestamp: 1000 + uid * 10,
      snippet: `Preview ${uid}`,
    });
  }
  for (let uid = 1; uid <= 5; uid++) {
    await col.insertOne({
      _id: `message:acc_2:${uid}`,
      type: 'message',
      accountId: 'acc_2',
      accountEmail: 'second@gmail.com',
      uid,
      subject: `Second Msg ${uid}`,
      fromAddress: 'team@example.com',
      timestamp: 1005 + uid * 10,
      snippet: `Preview S${uid}`,
    });
  }

  const acc1All = await col.find({ type: 'message', accountId: 'acc_1' });
  const latest3 = mailUtils.paginateHistoryChunk(acc1All, { limit: 3 });
  assert.deepEqual(latest3.items.map((m) => m.uid), [15, 14, 13]);
  assert.equal(latest3.hasMore, true);
  assert.equal(latest3.oldestUid, 13);

  const older10 = mailUtils.paginateHistoryChunk(acc1All, { beforeUid: latest3.oldestUid, limit: 10 });
  assert.equal(older10.items.length, 10);
  assert.deepEqual(older10.items.map((m) => m.uid), [12, 11, 10, 9, 8, 7, 6, 5, 4, 3]);
  assert.equal(older10.hasMore, true);
  assert.equal(older10.oldestUid, 3);

  const tail = mailUtils.paginateHistoryChunk(acc1All, { beforeUid: older10.oldestUid, limit: 10 });
  assert.deepEqual(tail.items.map((m) => m.uid), [2, 1]);
  assert.equal(tail.hasMore, false);

  const allDocs = await col.find({ type: 'message' });
  const merged = mailUtils.mergeLatestPerAccount(allDocs, 3);
  assert.equal(merged.length, 6);
  assert.equal(merged.filter((m) => m.accountId === 'acc_1').length, 3);
  assert.equal(merged.filter((m) => m.accountId === 'acc_2').length, 3);

  const matched = allDocs.filter((m) => mailUtils.matchesSearchQuery(m, 'stripe'));
  assert.equal(matched.length, 1);
  assert.equal(matched[0].uid, 7);
});

test('single-collection DB supports projections, bulkWrite upserts, and TTL pruning', async () => {
  const db = dbLib.createMemoryDatabase();
  const col = db.collection;

  await col.bulkWrite([
    {
      updateOne: {
        filter: { _id: 'message:acc_1:1' },
        update: {
          $set: {
            _id: 'message:acc_1:1',
            type: 'message',
            accountId: 'acc_1',
            uid: 1,
            subject: 'Welcome',
            text: 'Heavy plain body',
            htmlSafe: '<p>Heavy HTML body</p>',
          },
        },
        upsert: true,
      },
    },
    {
      updateOne: {
        filter: { _id: 'refresh:expired' },
        update: {
          $set: {
            _id: 'refresh:expired',
            type: 'refresh_token',
            expiresAt: Date.now() - 1000,
          },
        },
        upsert: true,
      },
    },
  ]);

  const summary = await col.findOne(
    { _id: 'message:acc_1:1' },
    { projection: { text: 0, htmlSafe: 0 } },
  );
  assert.equal(summary.subject, 'Welcome');
  assert.equal('text' in summary, false);
  assert.equal('htmlSafe' in summary, false);

  const expired = await col.findOne({ _id: 'refresh:expired' });
  assert.equal(expired, null);
});

test('parseCorsOrigins enforces strict HTTP(S) allowlist and rejects wildcards', () => {
  const allowed = mailUtils.parseCorsOrigins(
    'https://App.Example.com/, http://localhost:5173, *, ftp://bad.example.com, not-a-url',
  );
  assert.equal(allowed.size, 2);
  assert.equal(mailUtils.isAllowedCorsOrigin('https://app.example.com', allowed), true);
  assert.equal(mailUtils.isAllowedCorsOrigin('http://localhost:5173', allowed), true);
  assert.equal(mailUtils.isAllowedCorsOrigin('https://evil.example.com', allowed), false);
  assert.equal(mailUtils.isAllowedCorsOrigin('https://app.example.com.evil.com', allowed), false);
  assert.equal(mailUtils.isAllowedCorsOrigin('not-a-url', allowed), false);
});

test('folder helpers normalize folders, preserve legacy inbox IDs, and resolve special-use IMAP paths', () => {
  assert.equal(mailUtils.normalizeFolder(undefined), 'inbox');
  assert.equal(mailUtils.normalizeFolder('junk'), 'spam');
  assert.equal(mailUtils.normalizeFolder('deleted'), 'trash');
  assert.equal(mailUtils.buildMessageId('acc_1', 'inbox', 42), 'message:acc_1:42');
  assert.equal(mailUtils.buildMessageId('acc_1', 'spam', 42), 'message:acc_1:spam:42');
  assert.equal(mailUtils.buildMessageId('acc_1', 'trash', 42), 'message:acc_1:trash:42');

  assert.deepEqual(mailUtils.resolveFolderFilter('spam'), { folder: 'spam' });
  assert.deepEqual(mailUtils.resolveFolderFilter('trash'), { folder: 'trash' });
  assert.deepEqual(mailUtils.resolveFolderFilter('unread'), { folder: 'inbox', seen: false });
  assert.deepEqual(mailUtils.resolveFolderFilter('starred'), { folder: 'inbox', flagged: true });

  const mailboxes = [
    { path: 'INBOX', name: 'INBOX', flags: new Set() },
    { path: '[Gmail]', name: '[Gmail]', flags: new Set(['\\Noselect']) },
    { path: '[Gmail]/Spam', name: 'Spam', specialUse: '\\Junk', flags: new Set() },
    { path: '[Gmail]/Trash', name: 'Trash', specialUse: '\\Trash', flags: new Set() },
  ];
  assert.equal(mailUtils.findSpecialFolderPath(mailboxes, 'inbox'), 'INBOX');
  assert.equal(mailUtils.findSpecialFolderPath(mailboxes, 'spam'), '[Gmail]/Spam');
  assert.equal(mailUtils.findSpecialFolderPath(mailboxes, 'trash'), '[Gmail]/Trash');

  const fallbackBoxes = [
    { path: 'INBOX', name: 'INBOX', flags: new Set() },
    { path: 'Junk', name: 'Junk', flags: new Set() },
    { path: '[Gmail]/Bin', name: 'Bin', flags: new Set() },
  ];
  assert.equal(mailUtils.findSpecialFolderPath(fallbackBoxes, 'spam'), 'Junk');
  assert.equal(mailUtils.findSpecialFolderPath(fallbackBoxes, 'trash'), '[Gmail]/Bin');
});

test('memory DB $in with null matches legacy inbox messages missing folder field without mixing spam or trash', async () => {
  const db = dbLib.createMemoryDatabase();
  const col = db.collection;

  await col.insertOne({ _id: 'message:acc_1:1', type: 'message', accountId: 'acc_1', uid: 1, subject: 'Legacy Inbox' });
  await col.insertOne({ _id: 'message:acc_1:2', type: 'message', accountId: 'acc_1', folder: 'inbox', uid: 2, subject: 'New Inbox' });
  await col.insertOne({ _id: 'message:acc_1:spam:1', type: 'message', accountId: 'acc_1', folder: 'spam', uid: 1, subject: 'Spam Mail' });
  await col.insertOne({ _id: 'message:acc_1:trash:1', type: 'message', accountId: 'acc_1', folder: 'trash', uid: 1, subject: 'Deleted Mail' });

  const inboxRows = await col.find({ type: 'message', accountId: 'acc_1', folder: { $in: ['inbox', null] } });
  assert.deepEqual(inboxRows.map((r) => r.subject).sort(), ['Legacy Inbox', 'New Inbox']);

  const spamRows = await col.find({ type: 'message', accountId: 'acc_1', folder: 'spam' });
  assert.deepEqual(spamRows.map((r) => r.subject), ['Spam Mail']);

  const trashRows = await col.find({ type: 'message', accountId: 'acc_1', folder: 'trash' });
  assert.deepEqual(trashRows.map((r) => r.subject), ['Deleted Mail']);
});

test('memory DB getCacheStorageStats counts only cached message documents and excludes accounts or prefs', async () => {
  const db = dbLib.createMemoryDatabase();
  const col = db.collection;

  await col.insertOne({ _id: 'account:acc_1', type: 'account', id: 'acc_1', email: 'a@gmail.com' });
  await col.insertOne({ _id: 'prefs:ui', type: 'preference', lastView: 'account', lastAccountId: 'acc_1' });
  await col.insertOne({ _id: 'message:acc_1:1', type: 'message', accountId: 'acc_1', uid: 1, subject: 'Hello', text: 'World body' });
  await col.insertOne({ _id: 'message:acc_1:spam:2', type: 'message', accountId: 'acc_1', folder: 'spam', uid: 2, subject: 'Promo' });

  const stats = await col.getCacheStorageStats(1024 * 1024);
  assert.equal(stats.messageCount, 2);
  assert.ok(stats.usedBytes > 0);
  assert.ok(stats.dbStorageBytes > stats.usedBytes);
  assert.equal(stats.totalBytes, 1024 * 1024);
});

test('sortAccountsForDisplay keeps pinned accounts first, respects sortOrder/pinnedAt, and handles legacy accounts', () => {
  assert.equal(mailUtils.MAX_PINNED_ACCOUNTS, 3);

  const raw = [
    { id: 'legacy_b', email: 'b@gmail.com', createdAt: '2026-01-02T00:00:00.000Z' },
    { id: 'unpinned_first', email: 'u1@gmail.com', pinned: false, sortOrder: 0, createdAt: '2026-01-05T00:00:00.000Z' },
    { id: 'pinned_second', email: 'p2@gmail.com', pinned: true, sortOrder: 1, pinnedAt: '2026-02-01T00:00:00.000Z', createdAt: '2026-01-04T00:00:00.000Z' },
    { id: 'legacy_a', email: 'a@gmail.com', createdAt: '2026-01-01T00:00:00.000Z' },
    { id: 'pinned_first', email: 'p1@gmail.com', pinned: true, sortOrder: 0, pinnedAt: '2026-02-02T00:00:00.000Z', createdAt: '2026-01-03T00:00:00.000Z' },
    { id: 'pinned_legacy', email: 'pl@gmail.com', pinned: true, pinnedAt: '2026-02-03T00:00:00.000Z', createdAt: '2026-01-06T00:00:00.000Z' },
  ];

  const sorted = mailUtils.sortAccountsForDisplay(raw);
  assert.deepEqual(
    sorted.map((a) => a.id),
    ['pinned_first', 'pinned_second', 'pinned_legacy', 'unpinned_first', 'legacy_a', 'legacy_b'],
  );

  // When pinned sortOrder is missing, tie-break by pinnedAt ascending
  const pinnedByTime = mailUtils.sortAccountsForDisplay([
    { id: 'p_later', pinned: true, pinnedAt: '2026-03-02T00:00:00.000Z' },
    { id: 'p_earlier', pinned: true, pinnedAt: '2026-03-01T00:00:00.000Z' },
  ]);
  assert.deepEqual(pinnedByTime.map((a) => a.id), ['p_earlier', 'p_later']);
});

test('sanitizeAccountForClient exposes pinned, pinnedAt, and sortOrder with safe defaults for legacy records', () => {
  const legacy = mailUtils.sanitizeAccountForClient({
    id: 'acc_legacy',
    email: 'legacy@gmail.com',
    encryptedAppPassword: 'secret',
  });
  assert.ok(legacy);
  assert.equal(legacy.pinned, false);
  assert.equal(legacy.pinnedAt, null);
  assert.equal(legacy.sortOrder, null);

  const pinned = mailUtils.sanitizeAccountForClient({
    id: 'acc_pinned',
    email: 'pinned@gmail.com',
    encryptedAppPassword: 'secret',
    pinned: true,
    pinnedAt: '2026-05-01T10:00:00.000Z',
    sortOrder: 2,
  });
  assert.ok(pinned);
  assert.equal(pinned.pinned, true);
  assert.equal(pinned.pinnedAt, '2026-05-01T10:00:00.000Z');
  assert.equal(pinned.sortOrder, 2);

  // Invalid numeric string becomes null
  const invalid = mailUtils.sanitizeAccountForClient({
    id: 'acc_bad',
    email: 'bad@gmail.com',
    sortOrder: '',
  });
  assert.ok(invalid);
  assert.equal(invalid.sortOrder, null);
  assert.equal(invalid.deleted, false);
  assert.equal(invalid.deletedAt, null);
});

test('soft-delete helpers identify deleted accounts, sort newest deleted first, and filter legacy docs cleanly', async () => {
  assert.equal(mailUtils.isAccountDeleted(null), false);
  assert.equal(mailUtils.isAccountDeleted({ id: 'a1' }), false);
  assert.equal(mailUtils.isAccountDeleted({ id: 'a2', deleted: false }), false);
  assert.equal(mailUtils.isAccountDeleted({ id: 'a3', deleted: true }), true);

  const sortedDeleted = mailUtils.sortDeletedAccounts([
    { id: 'd1', email: 'older@gmail.com', deleted: true, deletedAt: '2026-06-01T10:00:00.000Z' },
    { id: 'd2', email: 'newest@gmail.com', deleted: true, deletedAt: '2026-06-03T10:00:00.000Z' },
    { id: 'd3', email: 'middle@gmail.com', deleted: true, deletedAt: '2026-06-02T10:00:00.000Z' },
  ]);
  assert.deepEqual(sortedDeleted.map((a) => a.id), ['d2', 'd3', 'd1']);

  const db = dbLib.createMemoryDatabase();
  const col = db.collection;
  await col.insertOne({ _id: 'account:legacy', type: 'account', id: 'legacy', email: 'legacy@gmail.com' });
  await col.insertOne({ _id: 'account:active', type: 'account', id: 'active', email: 'active@gmail.com', deleted: false });
  await col.insertOne({ _id: 'account:gone', type: 'account', id: 'gone', email: 'gone@gmail.com', deleted: true, deletedAt: '2026-06-03T10:00:00.000Z' });

  const activeRows = await col.find({ type: 'account', deleted: { $in: [false, null] } });
  assert.deepEqual(activeRows.map((a) => a.id).sort(), ['active', 'legacy']);

  const deletedRows = await col.find({ type: 'account', deleted: true });
  assert.deepEqual(deletedRows.map((a) => a.id), ['gone']);
});

test('isSyncedRecently skips accounts synced within 5 minutes and allows older or missing timestamps', () => {
  const now = Date.parse('2026-12-21T12:00:00.000Z');
  assert.equal(mailUtils.AUTO_SYNC_MIN_INTERVAL_MS, 5 * 60 * 1000);

  assert.equal(mailUtils.isSyncedRecently(null, undefined, now), false);
  assert.equal(mailUtils.isSyncedRecently('', undefined, now), false);
  assert.equal(mailUtils.isSyncedRecently('not-a-date', undefined, now), false);
  assert.equal(mailUtils.isSyncedRecently('2026-12-21T11:59:00.000Z', undefined, now), true); // 1m ago
  assert.equal(mailUtils.isSyncedRecently('2026-12-21T11:55:01.000Z', undefined, now), true); // 4m59s ago
  assert.equal(mailUtils.isSyncedRecently('2026-12-21T11:55:00.000Z', undefined, now), false); // exactly 5m ago
  assert.equal(mailUtils.isSyncedRecently('2026-12-21T11:40:00.000Z', undefined, now), false); // 20m ago
  assert.equal(mailUtils.isSyncedRecently('2026-12-21T12:05:00.000Z', undefined, now), false); // future skew

  const customWindow = 60 * 1000;
  assert.equal(mailUtils.isSyncedRecently('2026-12-21T11:59:30.000Z', customWindow, now), true);
  assert.equal(mailUtils.isSyncedRecently('2026-12-21T11:58:00.000Z', customWindow, now), false);

  const sanitized = mailUtils.sanitizeAccountForClient({
    id: 'acc_sync',
    email: 'sync@gmail.com',
    lastSyncedAt: '2026-12-21T11:59:00.000Z',
    lastSpamSyncedAt: '2026-12-21T11:58:00.000Z',
  });
  assert.ok(sanitized);
  assert.equal(sanitized.lastSyncedAt, '2026-12-21T11:59:00.000Z');
  assert.equal(sanitized.lastSpamSyncedAt, '2026-12-21T11:58:00.000Z');
  assert.equal(sanitized.lastTrashSyncedAt, null);
});

test('hasEmailImages detects image tags with src and ACCOUNT_COLORS has 16 valid hex colors', () => {
  assert.equal(mailUtils.ACCOUNT_COLORS.length, 16);
  for (const hex of mailUtils.ACCOUNT_COLORS) {
    assert.match(hex, /^#[0-9a-fA-F]{6}$/);
  }
  assert.equal(mailUtils.hasEmailImages(''), false);
  assert.equal(mailUtils.hasEmailImages('<p>No images here</p>'), false);
  assert.equal(mailUtils.hasEmailImages('<p><img alt="blank"></p>'), false);
  assert.equal(mailUtils.hasEmailImages('<p><img src="https://example.com/pic.png" alt="Logo"></p>'), true);
  assert.equal(mailUtils.hasEmailImages("<IMG SRC='http://example.com/a.jpg'>"), true);
});

test('findSpecialFolderPath resolves Gmail All Mail for primary folder with INBOX fallback', () => {
  const gmailBoxes = [
    { path: 'INBOX', name: 'INBOX', flags: new Set() },
    { path: '[Gmail]/Todos', name: 'Todos', specialUse: '\\All', flags: new Set() },
    { path: '[Gmail]/Spam', name: 'Spam', specialUse: '\\Junk', flags: new Set() },
    { path: '[Gmail]/Trash', name: 'Trash', specialUse: '\\Trash', flags: new Set() },
  ];
  assert.equal(mailUtils.findSpecialFolderPath(gmailBoxes, 'inbox'), '[Gmail]/Todos');

  const namedBoxes = [
    { path: 'INBOX', name: 'INBOX', flags: new Set() },
    { path: '[Gmail]/All Mail', name: 'All Mail', flags: new Set() },
  ];
  assert.equal(mailUtils.findSpecialFolderPath(namedBoxes, 'inbox'), '[Gmail]/All Mail');

  // Non-Gmail server without All Mail falls back cleanly to INBOX
  const plainBoxes = [
    { path: 'INBOX', name: 'INBOX', flags: new Set() },
    { path: 'Sent', name: 'Sent', flags: new Set() },
  ];
  assert.equal(mailUtils.findSpecialFolderPath(plainBoxes, 'inbox'), 'INBOX');
  assert.equal(mailUtils.findSpecialFolderPath([], 'inbox'), 'INBOX');
});

test('computeCatchUpSinceDate applies 1-day overlap and caps lookback window', () => {
  const now = Date.parse('2026-12-22T12:00:00.000Z');
  assert.equal(mailUtils.computeCatchUpSinceDate(null, { nowMs: now }), null);
  assert.equal(mailUtils.computeCatchUpSinceDate('invalid', { nowMs: now }), null);

  // Recent sync 2h ago -> overlaps 24h back from lastSyncedAt
  const recent = mailUtils.computeCatchUpSinceDate('2026-12-22T10:00:00.000Z', { nowMs: now });
  assert.equal(recent?.toISOString(), '2026-12-21T10:00:00.000Z');

  // Very old sync 60d ago -> clamped to max 14d lookback
  const clamped = mailUtils.computeCatchUpSinceDate('2026-10-01T10:00:00.000Z', { nowMs: now });
  assert.equal(clamped?.toISOString(), '2026-12-08T12:00:00.000Z');
});

test('selectCatchUpUids catches all missed emails since cursor and respects per-sync cap', () => {
  // Normal catch-up: 6 new emails arrived since UID 100 -> grabs all 6 without gap
  assert.deepEqual(
    mailUtils.selectCatchUpUids([106, 105, 104, 103, 102, 101, 100, 99], {
      cursorValid: true,
      lastSyncedUid: 100,
      existingUids: [100, 99],
      maxFetch: 25,
    }),
    {
      targetUids: [106, 105, 104, 103, 102, 101],
      remainingNewCount: 0,
      highestServerUid: 106,
    },
  );

  // Burst arrived exceeding cap: fetches newest maxFetch and reports remainingNewCount
  const burst = Array.from({ length: 10 }, (_, i) => 200 - i);
  assert.deepEqual(
    mailUtils.selectCatchUpUids(burst, {
      cursorValid: true,
      lastSyncedUid: 150,
      existingUids: [200, 199], // skip already-cached UIDs
      maxFetch: 4,
    }),
    {
      targetUids: [198, 197, 196, 195],
      remainingNewCount: 4,
      highestServerUid: 200,
    },
  );

  // First-ever sync without cursor or since filter -> grabs only latest 3
  assert.deepEqual(
    mailUtils.selectCatchUpUids([50, 49, 48, 47, 46], {
      cursorValid: false,
      hasSinceFilter: false,
      minLatest: 3,
      maxFetch: 25,
    }),
    {
      targetUids: [50, 49, 48],
      remainingNewCount: 0,
      highestServerUid: 50,
    },
  );

  // Migration sync with since filter (no valid cursor yet) -> skips existing UIDs and respects cap
  assert.deepEqual(
    mailUtils.selectCatchUpUids([50, 49, 48, 47], {
      cursorValid: false,
      hasSinceFilter: true,
      existingUids: [49],
      maxFetch: 25,
    }),
    {
      targetUids: [50, 48, 47],
      remainingNewCount: 0,
      highestServerUid: 50,
    },
  );
});

test('normalizeMessageIdKey and filterUnsynchronizedCandidates skip already-cached emails', () => {
  assert.equal(mailUtils.normalizeMessageIdKey('  <ABC@Example.COM>  '), 'abc@example.com');
  assert.equal(mailUtils.normalizeMessageIdKey('abc@example.com'), 'abc@example.com');
  assert.equal(mailUtils.normalizeMessageIdKey(null), '');

  const envelopes = [
    { uid: 501, messageId: '<New-1@gmail.com>' },
    { uid: 500, messageId: '  <cached-1@gmail.com> ' },
    { uid: 499, messageId: 'CACHED-2@GMAIL.COM' },
    { uid: 498, messageId: null },
  ];
  const cachedIds = ['cached-1@gmail.com', '<cached-2@gmail.com>'];

  assert.deepEqual(mailUtils.filterUnsynchronizedCandidates(envelopes, cachedIds), {
    newUids: [501, 498],
    skippedCachedCount: 2,
  });
});

test('mergeSortedMessages deduplicates by _id and keeps newest emails strictly on top', () => {
  const existing = [
    { _id: 'm1', uid: 10, timestamp: 1000, seen: false },
    { _id: 'm2', uid: 11, timestamp: 2000, seen: false },
  ];
  const incoming = [
    { _id: 'm2', uid: 11, timestamp: 2000, seen: true },
    { _id: 'm3', uid: 12, timestamp: 3000, seen: false },
    { _id: 'm4', uid: 5, timestamp: 2000, seen: false },
  ];
  const merged = mailUtils.mergeSortedMessages(existing, incoming);
  assert.deepEqual(
    merged.map((m) => m._id),
    ['m3', 'm2', 'm4', 'm1'],
  );
  assert.equal(merged[1].seen, true);
});

test('MemorySingleCollection supports $or and string $lt cursor pagination across equal timestamps', async () => {
  const col = new dbLib.MemorySingleCollection();
  await col.insertOne({ _id: 'message:a:1', type: 'message', accountId: 'a', folder: 'inbox', timestamp: 5000 });
  await col.insertOne({ _id: 'message:b:2', type: 'message', accountId: 'b', folder: 'inbox', timestamp: 5000 });
  await col.insertOne({ _id: 'message:c:3', type: 'message', accountId: 'c', folder: 'inbox', timestamp: 5000 });
  await col.insertOne({ _id: 'message:d:4', type: 'message', accountId: 'd', folder: 'inbox', timestamp: 4000 });

  const page1 = await col.find(
    { type: 'message', accountId: { $in: ['a', 'b', 'c', 'd'] } },
    { sort: { timestamp: -1, _id: -1 }, limit: 2 },
  );
  assert.deepEqual(page1.map((d: any) => d._id), ['message:c:3', 'message:b:2']);

  const last = page1[page1.length - 1];
  const page2 = await col.find(
    {
      type: 'message',
      accountId: { $in: ['a', 'b', 'c', 'd'] },
      $or: [
        { timestamp: { $lt: last.timestamp } },
        { timestamp: last.timestamp, _id: { $lt: last._id } },
      ],
    },
    { sort: { timestamp: -1, _id: -1 }, limit: 2 },
  );
  assert.deepEqual(page2.map((d: any) => d._id), ['message:a:1', 'message:d:4']);
});

