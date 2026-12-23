/* MailPulse frontend controller (Alpine.js + Socket.IO, token held in memory only) */

window.mailPulseApp = function mailPulseApp() {
  const initial = window.__INITIAL_AUTH_STATE__ || {};

  return {
    // Auth & Session (access token in memory only; rotating refresh token in HttpOnly cookie)
    token: null,
    authenticated: false,
    authChecking: true,
    setupRequired: Boolean(initial.setupRequired),
    authSource: initial.authSource || 'none',
    adminId: '',
    authBusy: false,
    authError: '',
    _refreshPromise: null,
    _refreshTimer: null,
    authForm: {
      adminId: '',
      password: '',
      confirmPassword: '',
    },

    // Live Socket.IO state
    socket: null,
    socketConnected: false,
    isSyncing: false,
    syncAllActive: false,
    cancellingSyncAll: false,
    AUTO_SYNC_MIN_INTERVAL_MS: 5 * 60 * 1000,
    testingAccountId: null,
    syncProgress: { active: false, current: 0, total: 0, email: '' },

    // Navigation & layout
    activeView: 'all', // 'all' | 'account'
    activeAccountId: null,
    filterMode: 'all', // 'all' | 'unread' | 'starred' | 'spam' | 'trash'
    mobileDrawerOpen: false,
    mobileSearchOpen: false,
    filterDropdownOpen: false,
    _folderSynced: {},
    accountActionsOverride: {},
    accountFetchFailed: {},
    filterOptions: [
      {
        id: 'all',
        label: 'All',
        hint: 'All Mails',
        activeClass: 'bg-cyan-400 text-slate-950 font-semibold',
        inactiveIconClass: 'text-cyan-300',
        triggerClass: 'border-cyan-400/35 bg-cyan-400/12 text-cyan-100',
        menuActiveClass: 'bg-cyan-400/15 text-cyan-100',
        menuIconClass: 'text-cyan-300',
      },
      {
        id: 'unread',
        label: 'Unread',
        hint: '',
        activeClass: 'bg-violet-400 text-slate-950 font-semibold',
        inactiveIconClass: 'text-violet-300',
        triggerClass: 'border-violet-400/35 bg-violet-400/12 text-violet-100',
        menuActiveClass: 'bg-violet-400/15 text-violet-100',
        menuIconClass: 'text-violet-300',
      },
      {
        id: 'starred',
        label: 'Starred',
        hint: '',
        activeClass: 'bg-amber-400 text-slate-950 font-semibold',
        inactiveIconClass: 'text-amber-300',
        triggerClass: 'border-amber-400/35 bg-amber-400/12 text-amber-100',
        menuActiveClass: 'bg-amber-400/15 text-amber-100',
        menuIconClass: 'text-amber-300',
      },
      {
        id: 'spam',
        label: 'Spam',
        hint: '',
        activeClass: 'bg-orange-400 text-slate-950 font-semibold',
        inactiveIconClass: 'text-orange-300',
        triggerClass: 'border-orange-400/35 bg-orange-400/12 text-orange-100',
        menuActiveClass: 'bg-orange-400/15 text-orange-100',
        menuIconClass: 'text-orange-300',
      },
      {
        id: 'trash',
        label: 'Trash',
        hint: 'Deleted',
        activeClass: 'bg-rose-400 text-slate-950 font-semibold',
        inactiveIconClass: 'text-rose-300',
        triggerClass: 'border-rose-400/35 bg-rose-400/12 text-rose-100',
        menuActiveClass: 'bg-rose-400/15 text-rose-100',
        menuIconClass: 'text-rose-300',
      },
    ],

    // Data
    accounts: [],
    MAX_PINNED_ACCOUNTS: 3,
    draggedAccountId: null,
    dragOverAccountId: null,
    pinningAccountIds: {},
    reorderingAccounts: false,
    deletedAccounts: [],
    loadingDeletedAccounts: false,
    recoveringAccountId: null,
    messages: [],
    searchResults: [],
    stats: {
      accountCount: 0,
      messageCount: 0,
      unreadCount: 0,
      starredCount: 0,
      lastSyncedAt: null,
      dbMode: initial.dbMode || 'memory',
      collectionName: initial.collectionName || 'mail_vault',
      hasPersistentKey: Boolean(initial.hasPersistentKey),
      syncCooldownSec: Number(initial.syncCooldownSec || 30),
    },

    // Feed pagination (latest cached + scroll-down 10 older chunks) & pull-to-refresh
    oldestUid: null,
    oldestTimestamp: null,
    oldestId: null,
    hasMoreHistory: true,
    historyCacheExhausted: false,
    noMoreServerHistory: false,
    loadingFeed: false,
    loadingHistory: false,
    loadingServerHistory: false,
    feedError: '',
    _historyCooldownUntil: 0,
    _lastScrollTop: 0,
    pullRefreshing: false,
    pullDistance: 0,
    pullThreshold: 64,
    pullActive: false,
    _pullStartX: null,
    _pullStartY: null,
    _pullTracking: false,

    // Search
    searchQuery: '',
    searchActive: false,
    searchLoading: false,

    // Reader pane & image loading preference
    readerOpen: false,
    loadingMessage: false,
    deletingMessage: false,
    restoringMessage: false,
    togglingReadIds: {},
    togglingStarIds: {},
    loadImagesAuto: true,
    savingImagePref: false,
    loadedImageMessageIds: {},
    selectedMessage: null,
    readerMode: 'html',

    // Modals & forms
    accountModalOpen: false,
    showAppPassword: false,
    showAdvancedImap: false,
    accountFormSaving: false,
    accountFormError: '',
    colorPalette: [
      '#22d3ee', '#38bdf8', '#60a5fa', '#818cf8',
      '#a78bfa', '#c084fc', '#e879f9', '#f472b6',
      '#fb7185', '#f87171', '#fb923c', '#fbbf24',
      '#facc15', '#a3e635', '#4ade80', '#34d399',
    ],
    accountForm: {
      mode: 'create',
      id: null,
      email: '',
      appPassword: '',
      label: '',
      host: 'imap.gmail.com',
      port: 993,
      color: '#22d3ee',
      verifyNow: false,
    },

    settingsModalOpen: false,
    passwordFormSaving: false,
    passwordFormError: '',
    passwordFormSuccess: '',
    passwordForm: {
      newAdminId: '',
      currentPassword: '',
      newPassword: '',
    },

    confirmDelete: {
      open: false,
      id: null,
      email: '',
    },

    confirmDeleteMessage: {
      open: false,
      message: null,
    },

    dbInfo: {
      loading: false,
      cachedMailCount: 0,
      inboxCount: 0,
      spamCount: 0,
      trashCount: 0,
      usedBytes: 0,
      dbStorageBytes: 0,
      totalBytes: 512 * 1024 * 1024,
      accountCacheCounts: [],
    },

    cacheClear: {
      open: false,
      dropdownOpen: false,
      targetAccountId: 'all',
      targetLabel: 'All Accounts',
      targetCount: 0,
      requesting: false,
      clearing: false,
      otpInput: '',
      error: '',
    },

    permanentDelete: {
      open: false,
      requesting: false,
      deleting: false,
      account: null,
      cachedMailCount: 0,
      otpInput: '',
      error: '',
    },

    toasts: [],
    _toastSeq: 0,

    // Computed getters
    get currentAccount() {
      if (!this.activeAccountId) return null;
      return this.accounts.find((a) => a.id === this.activeAccountId) || null;
    },

    get pinnedAccounts() {
      return this.accounts.filter((a) => Boolean(a.pinned));
    },

    get unpinnedAccounts() {
      return this.accounts.filter((a) => !a.pinned);
    },

    get pinnedAccountsCount() {
      return this.pinnedAccounts.length;
    },

    get accountSections() {
      const pinned = this.pinnedAccounts;
      const unpinned = this.unpinnedAccounts;
      if (pinned.length === 0) {
        return [
          {
            key: 'saved',
            label: 'Saved Accounts',
            countText: String(this.accounts.length),
            accentClass: 'text-slate-300',
            isPinned: false,
            items: unpinned,
          },
        ];
      }
      const sections = [
        {
          key: 'pinned',
          label: 'Pinned',
          countText: `${pinned.length}/${this.MAX_PINNED_ACCOUNTS}`,
          accentClass: 'text-amber-300',
          isPinned: true,
          items: pinned,
        },
      ];
      if (unpinned.length > 0) {
        sections.push({
          key: 'others',
          label: 'Other Accounts',
          countText: String(unpinned.length),
          accentClass: 'text-slate-300',
          isPinned: false,
          items: unpinned,
        });
      }
      return sections;
    },

    get activeFolder() {
      if (this.filterMode === 'spam') return 'spam';
      if (this.filterMode === 'trash') return 'trash';
      return 'inbox';
    },

    get activeFolderLabel() {
      if (this.filterMode === 'spam') return 'Spam';
      if (this.filterMode === 'trash') return 'Trash';
      return 'All Mails';
    },

    get currentFilterMeta() {
      return this.filterOptions.find((opt) => opt.id === this.filterMode) || this.filterOptions[0];
    },

    get activeHeaderTitle() {
      if (this.activeView === 'account' && this.currentAccount) {
        return this.currentAccount.label || this.currentAccount.email;
      }
      return 'All Mails';
    },

    get displayedMessages() {
      if (this.searchActive) {
        return this.searchResults;
      }
      return this.messages;
    },

    get dbStoragePercent() {
      const total = Number(this.dbInfo.totalBytes || 0);
      const used = Number(this.dbInfo.usedBytes || 0);
      if (total <= 0 || used <= 0) return 0;
      return Math.min(100, Math.max(0.8, (used / total) * 100));
    },

    get dbStoragePercentLabel() {
      const total = Number(this.dbInfo.totalBytes || 0);
      const used = Number(this.dbInfo.usedBytes || 0);
      if (total <= 0 || used <= 0) return '0%';
      const pct = (used / total) * 100;
      if (pct < 0.1) return '<0.1%';
      return `${pct.toFixed(1)}%`;
    },

    get cacheClearTargetOptions() {
      const list = [
        {
          id: 'all',
          label: 'All Accounts',
          email: '',
          color: null,
          deleted: false,
          count: Number(this.dbInfo.cachedMailCount || 0),
        },
      ];
      const rows = Array.isArray(this.dbInfo.accountCacheCounts) ? this.dbInfo.accountCacheCounts : [];
      for (const acc of rows) {
        if (!acc || !acc.id) continue;
        list.push({
          id: acc.id,
          label: acc.email || acc.label || acc.id,
          email: acc.email || '',
          color: acc.color || '#22d3ee',
          deleted: Boolean(acc.deleted),
          count: Number(acc.cachedMailCount || 0),
        });
      }
      return list;
    },

    get selectedCacheClearTarget() {
      const options = this.cacheClearTargetOptions;
      const targetId = this.cacheClear.targetAccountId || 'all';
      return options.find((opt) => opt.id === targetId) || options[0];
    },

    get topToasts() {
      return this.toasts.filter((t) => t.position === 'top');
    },

    get bottomToasts() {
      return this.toasts.filter((t) => t.position !== 'top');
    },

    init() {
      if (this._initialized) return;
      this._initialized = true;

      // Keyboard shortcuts: / focuses search, r refreshes, Esc closes overlays
      window.addEventListener('keydown', (e) => {
        if (!this.authenticated) return;
        const tag = (e.target && e.target.tagName) ? e.target.tagName.toLowerCase() : '';
        const isTyping = tag === 'input' || tag === 'textarea' || tag === 'select';

        if (e.key === 'Escape') {
          if (this.permanentDelete.open) {
            this.cancelPermanentDelete();
          } else if (this.cacheClear.open) {
            this.cancelClearCache();
          } else if (this.confirmDeleteMessage.open) {
            this.confirmDeleteMessage.open = false;
            this.confirmDeleteMessage.message = null;
          } else if (this.confirmDelete.open) {
            this.confirmDelete.open = false;
          } else if (this.accountModalOpen) {
            this.closeAccountModal();
          } else if (this.settingsModalOpen) {
            this.settingsModalOpen = false;
          } else if (this.readerOpen) {
            this.closeReader();
          } else if (this.mobileDrawerOpen) {
            this.mobileDrawerOpen = false;
          } else if (this.filterDropdownOpen) {
            this.filterDropdownOpen = false;
          }
          return;
        }

        if (isTyping) return;

        if (e.key === '/') {
          e.preventDefault();
          if (this.$refs.searchInput && window.innerWidth >= 768) {
            this.$refs.searchInput.focus();
          } else {
            this.mobileSearchOpen = true;
            this.$nextTick(() => this.$refs.mobileSearchInput && this.$refs.mobileSearchInput.focus());
          }
        } else if (e.key.toLowerCase() === 'r' && !e.metaKey && !e.ctrlKey) {
          e.preventDefault();
          this.refreshCurrentView();
        }
      });

      this.bootstrapSession();
    },

    async bootstrapSession() {
      this.authChecking = true;
      if (initial.hasRefreshCookie) {
        try {
          // Attempt silent permanent-login restoration via rotating HttpOnly refresh cookie
          const refreshed = await this.silentRefreshToken();
          if (refreshed) {
            this.enterDashboard(refreshed);
            return;
          }
        } catch {
          // Fall through to standard status check
        }
      }
      await this.checkAuthStatus();
      this.authChecking = false;
    },

    async silentRefreshToken() {
      if (this._refreshPromise) {
        return this._refreshPromise;
      }
      this._refreshPromise = (async () => {
        try {
          const res = await fetch('/api/auth/refresh', {
            method: 'POST',
            credentials: 'same-origin',
            headers: {
              'X-Requested-With': 'MailPulse',
            },
          });
          if (!res.ok) return null;
          const data = await res.json().catch(() => null);
          if (data && data.ok && data.token) {
            return data;
          }
          return null;
        } catch {
          return null;
        } finally {
          this._refreshPromise = null;
        }
      })();
      return this._refreshPromise;
    },

    scheduleProactiveRefresh(expiresInMs) {
      if (this._refreshTimer) {
        clearTimeout(this._refreshTimer);
        this._refreshTimer = null;
      }
      const ttl = Number(expiresInMs || 15 * 60 * 1000);
      const delay = Math.max(60 * 1000, ttl - 2 * 60 * 1000);
      this._refreshTimer = setTimeout(async () => {
        if (!this.authenticated) return;
        const refreshed = await this.silentRefreshToken();
        if (refreshed && refreshed.token) {
          this.token = refreshed.token;
          this.adminId = refreshed.adminId || this.adminId;
          this.connectSocket();
          this.scheduleProactiveRefresh(refreshed.expiresInMs);
        } else {
          this.resetToLogin('Your session expired. Please sign in again.');
        }
      }, delay);
    },

    async apiFetch(url, options = {}, _retried = false) {
      const headers = { ...(options.headers || {}) };
      if (options.body && !headers['Content-Type']) {
        headers['Content-Type'] = 'application/json';
      }
      if (this.token) {
        headers.Authorization = `Bearer ${this.token}`;
      }
      const res = await fetch(url, { ...options, credentials: 'same-origin', headers });
      if (res.status === 401 && this.authenticated && !_retried && !url.startsWith('/api/auth/')) {
        const refreshed = await this.silentRefreshToken();
        if (refreshed && refreshed.token) {
          this.token = refreshed.token;
          this.connectSocket();
          this.scheduleProactiveRefresh(refreshed.expiresInMs);
          return this.apiFetch(url, options, true);
        }
        this.resetToLogin('Session expired. Please sign in again.');
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const err = new Error(data.error || `Request failed (${res.status})`);
        err.status = res.status;
        err.data = data;
        throw err;
      }
      return data;
    },

    async checkAuthStatus() {
      try {
        const res = await fetch('/api/auth/status', { credentials: 'same-origin' });
        const data = await res.json();
        this.setupRequired = Boolean(data.setupRequired);
        this.authSource = data.authSource || 'none';
        this.stats.dbMode = data.dbMode || this.stats.dbMode;
        this.stats.collectionName = data.collectionName || this.stats.collectionName;
        this.stats.hasPersistentKey = Boolean(data.hasPersistentKey);
        if (data.syncCooldownSec) this.stats.syncCooldownSec = data.syncCooldownSec;
      } catch {
        // Keep initial SSR hydrated state
      }
    },

    async submitSetup() {
      this.authError = '';
      if (this.authForm.password !== this.authForm.confirmPassword) {
        this.authError = 'Passwords do not match.';
        return;
      }
      this.authBusy = true;
      try {
        const data = await this.apiFetch('/api/auth/setup', {
          method: 'POST',
          body: JSON.stringify(this.authForm),
        });
        this.enterDashboard(data);
        this.pushToast('Admin account created. Persistent login active.', 'success');
      } catch (err) {
        this.authError = err.message;
      } finally {
        this.authBusy = false;
      }
    },

    async submitLogin() {
      this.authError = '';
      this.authBusy = true;
      try {
        const data = await this.apiFetch('/api/auth/login', {
          method: 'POST',
          body: JSON.stringify({
            adminId: this.authForm.adminId,
            password: this.authForm.password,
          }),
        });
        this.enterDashboard(data);
      } catch (err) {
        this.authError = err.message;
      } finally {
        this.authBusy = false;
      }
    },

    enterDashboard(authPayload) {
      this.token = authPayload.token;
      this.adminId = authPayload.adminId;
      this.authSource = authPayload.authSource || 'db';
      this.setupRequired = false;
      this.authenticated = true;
      this.authChecking = false;
      this.authForm.password = '';
      this.authForm.confirmPassword = '';
      this.passwordForm.newAdminId = this.adminId;
      this.connectSocket();
      this.scheduleProactiveRefresh(authPayload.expiresInMs);
      this.loadDashboardInitial();
    },

    resetToLogin(message = '') {
      if (this._refreshTimer) {
        clearTimeout(this._refreshTimer);
        this._refreshTimer = null;
      }
      this.disconnectSocket();
      this.token = null;
      this.authenticated = false;
      this.authChecking = false;
      this.accounts = [];
      this.messages = [];
      this.selectedMessage = null;
      this.readerOpen = false;
      this.authError = message;
      this.checkAuthStatus();
    },

    async logout() {
      try {
        await fetch('/api/auth/logout', {
          method: 'POST',
          credentials: 'same-origin',
          headers: {
            'X-Requested-With': 'MailPulse',
            ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
          },
        });
      } catch {
        // Ignore logout network error
      }
      this.resetToLogin('');
      this.pushToast('Signed out cleanly.', 'info');
    },

    connectSocket() {
      this.disconnectSocket();
      if (typeof window.io !== 'function' || !this.token) return;

      const socket = window.io({
        auth: { token: this.token },
        reconnection: true,
      });
      this.socket = socket;
      window.appSocket = socket;

      socket.on('connect', () => {
        this.socketConnected = true;
      });
      socket.on('disconnect', () => {
        this.socketConnected = false;
      });
      socket.on('connected', (payload) => {
        this.socketConnected = true;
        if (payload && payload.dbMode) {
          this.stats.dbMode = payload.dbMode;
        }
      });

      socket.on('account:created', (data) => {
        if (Array.isArray(data.accounts)) this.accounts = data.accounts;
        this.loadStats();
      });
      socket.on('account:updated', (data) => {
        if (Object.keys(this.pinningAccountIds).length === 0 && !this.reorderingAccounts && Array.isArray(data.accounts)) {
          this.accounts = data.accounts;
        }
        this.loadStats();
      });
      socket.on('account:reordered', (data) => {
        if (Object.keys(this.pinningAccountIds).length === 0 && !this.reorderingAccounts && Array.isArray(data.accounts)) {
          this.accounts = data.accounts;
        }
      });
      socket.on('account:deleted', (data) => {
        if (Array.isArray(data.accounts)) this.accounts = data.accounts;
        if (Array.isArray(data.deletedAccounts)) this.deletedAccounts = data.deletedAccounts;
        if (data.accountId) {
          this.messages = this.messages.filter((m) => m.accountId !== data.accountId);
          this.searchResults = this.searchResults.filter((m) => m.accountId !== data.accountId);
          if (this.selectedMessage && this.selectedMessage.accountId === data.accountId) {
            this.closeReader();
          }
        }
        if (this.activeView === 'account' && this.activeAccountId === data.accountId) {
          this.selectAllMails();
        }
        this.loadStats();
      });
      socket.on('account:recovered', (data) => {
        if (Array.isArray(data.accounts)) this.accounts = data.accounts;
        if (Array.isArray(data.deletedAccounts)) this.deletedAccounts = data.deletedAccounts;
        if (this.activeView === 'all' && !this.searchActive) {
          this.loadAllMails();
        }
        this.loadStats();
      });
      socket.on('account:permanently-deleted', (data) => {
        if (Array.isArray(data.deletedAccounts)) this.deletedAccounts = data.deletedAccounts;
        if (this.settingsModalOpen) {
          this.loadDbInfo();
        }
      });

      socket.on('sync:start', () => {
        this.isSyncing = true;
      });
      socket.on('sync:progress', (p) => {
        this.syncProgress = { active: true, current: p.current, total: p.total, email: p.email };
      });
      socket.on('sync:complete', (data) => {
        if (!this.syncAllActive) {
          this.isSyncing = false;
          this.syncProgress.active = false;
        }
        if (Array.isArray(data.accounts)) this.accounts = data.accounts;
        if (data.accountId) {
          this.setAccountFetchFailed(data.accountId, false);
          if (!data.folder || data.folder === 'inbox') {
            this.clearAccountActionsOverride(data.accountId);
          }
        }
        // Stream newly synced emails immediately into the visible feed as each account completes
        if (
          !this.searchActive
          && data.scope !== 'history'
          && Array.isArray(data.messages)
          && data.messages.length > 0
        ) {
          const eventFolder = data.folder || 'inbox';
          const matchesView = this.activeView === 'all' || this.activeAccountId === data.accountId;
          if (matchesView && eventFolder === this.activeFolder) {
            const incoming = data.messages.filter((m) => this.messageMatchesCurrentFilter(m));
            if (incoming.length > 0) {
              this.messages = this.mergeSortedMessages(this.messages, incoming);
              if (this.activeView === 'all' && !this.oldestTimestamp && this.messages.length > 0) {
                const tail = this.messages[this.messages.length - 1];
                this.oldestTimestamp = Number(tail.timestamp || 0);
                this.oldestId = String(tail._id || '');
              }
            }
          }
        }
        this.loadStats();
        if (data.scope === 'history' && data.loadedCount > 0) {
          this.pushToast(`Loaded ${data.loadedCount} older email(s) from ${data.email}`, 'success');
        } else if (data.newCount > 0) {
          this.pushToast(`${data.newCount} new email(s) synced from ${data.email}`, 'success');
        }
      });
      socket.on('sync:error', (data) => {
        if (!this.syncAllActive) {
          this.isSyncing = false;
          this.syncProgress.active = false;
        }
        if (Array.isArray(data.accounts)) this.accounts = data.accounts;
        if (data.accountId) {
          this.setAccountFetchFailed(data.accountId, true);
          this.clearAccountActionsOverride(data.accountId);
        }
        if (this.activeView === 'account' && this.activeAccountId === data.accountId) {
          this.feedError = data.error || 'Sync failed.';
        }
      });
      socket.on('sync:cancelled', (data) => {
        this.isSyncing = false;
        this.syncAllActive = false;
        this.cancellingSyncAll = false;
        this.syncProgress.active = false;
        if (Array.isArray(data.accounts)) this.accounts = data.accounts;
        this.loadStats();
      });

      socket.on('message:patched', (data) => {
        if (Array.isArray(data.accounts)) this.accounts = data.accounts;
        if (data.message) {
          this.patchLocalMessage(data.message);
        }
        this.loadStats();
      });
      socket.on('message:deleted', (data) => {
        if (Array.isArray(data.accounts)) this.accounts = data.accounts;
        this.messages = this.messages.filter((m) => m._id !== data.messageId);
        this.searchResults = this.searchResults.filter((m) => m._id !== data.messageId);
        if (this.selectedMessage && this.selectedMessage._id === data.messageId) {
          this.closeReader();
        }
        this.loadStats();
      });
      socket.on('message:restored', (data) => {
        if (Array.isArray(data.accounts)) this.accounts = data.accounts;
        this.messages = this.messages.filter((m) => m._id !== data.messageId);
        this.searchResults = this.searchResults.filter((m) => m._id !== data.messageId);
        delete this._folderSynced['all:inbox'];
        if (data.accountId) {
          delete this._folderSynced[`${data.accountId}:inbox`];
        }
        if (this.selectedMessage && this.selectedMessage._id === data.messageId) {
          this.closeReader();
        }
        this.loadStats();
      });
      socket.on('cache:cleared', (data) => {
        if (Array.isArray(data.accounts)) this.accounts = data.accounts;
        this.applyCacheClearedState(data.accountId || null);
        this.loadStats();
        if (this.settingsModalOpen) {
          this.loadDbInfo();
        }
      });
    },

    disconnectSocket() {
      if (this.socket) {
        this.socket.disconnect();
        this.socket = null;
      }
      this.socketConnected = false;
    },

    async loadDashboardInitial() {
      const [, prefsRes] = await Promise.all([
        this.loadStats(),
        this.apiFetch('/api/preferences').catch(() => null),
      ]);
      const prefs = prefsRes && prefsRes.preferences ? prefsRes.preferences : null;
      if (prefs && typeof prefs.loadImagesAuto === 'boolean') {
        this.loadImagesAuto = prefs.loadImagesAuto;
      }
      if (prefs && prefs.lastView === 'account' && prefs.lastAccountId) {
        const listRes = await this.apiFetch('/api/accounts').catch(() => null);
        const accounts = listRes && Array.isArray(listRes.accounts) ? listRes.accounts : [];
        this.accounts = accounts;
        if (accounts.some((a) => a.id === prefs.lastAccountId)) {
          await this.selectAccount(prefs.lastAccountId, { persist: false });
          return;
        }
      }
      await this.loadAllMails();
    },

    saveLastViewPreference(lastView, lastAccountId = null) {
      if (!this.authenticated) return;
      this.apiFetch('/api/preferences', {
        method: 'PUT',
        body: JSON.stringify({ lastView, lastAccountId }),
      }).catch(() => {});
    },

    async toggleLoadImagesAuto() {
      if (this.savingImagePref) return;
      const prev = this.loadImagesAuto;
      const next = !prev;
      this.loadImagesAuto = next;
      this.savingImagePref = true;
      try {
        await this.apiFetch('/api/preferences', {
          method: 'PUT',
          body: JSON.stringify({ loadImagesAuto: next }),
        });
        this.pushToast(
          next ? 'Images will now load automatically.' : 'Images will stay hidden until you click Load images.',
          'info',
        );
      } catch (err) {
        this.loadImagesAuto = prev;
        this.pushToast(err.message || 'Could not update image setting.', 'error');
      } finally {
        this.savingImagePref = false;
      }
    },

    async loadStats() {
      try {
        const data = await this.apiFetch('/api/stats');
        this.stats = { ...this.stats, ...data };
      } catch {
        // Ignore transient stat fetch error
      }
    },

    async selectAllMails({ persist = true } = {}) {
      this.activeView = 'all';
      this.activeAccountId = null;
      this.searchActive = false;
      this.feedError = '';
      this.closeReader();
      if (persist) {
        this.saveLastViewPreference('all', null);
      }
      await this.loadAllMails();
    },

    mergeSortedMessages(existing, incoming) {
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
    },

    messageMatchesCurrentFilter(msg) {
      if (!msg) return false;
      const msgFolder = msg.folder || 'inbox';
      if (msgFolder !== this.activeFolder) return false;
      if (this.filterMode === 'unread') return !msg.seen;
      if (this.filterMode === 'starred') return Boolean(msg.flagged);
      return true;
    },

    async loadAllMails() {
      this.loadingFeed = true;
      const folder = this.activeFolder;
      this._lastScrollTop = 0;
      try {
        const data = await this.apiFetch(`/api/mails/all?limit=20&filter=${encodeURIComponent(this.filterMode)}`);
        this.accounts = Array.isArray(data.accounts) ? data.accounts : [];
        this.messages = Array.isArray(data.messages) ? data.messages : [];
        this.oldestUid = null;
        this.oldestTimestamp = data.oldestTimestamp ?? null;
        this.oldestId = data.oldestId ?? null;
        this.hasMoreHistory = Boolean(data.hasMore);
        this.historyCacheExhausted = !Boolean(data.hasMoreCached);
        this.noMoreServerHistory = false;
        this.loadingServerHistory = false;

        const syncKey = `all:${folder}`;
        const hasStaleAccount = this.accounts.some((acc) => !this.isAccountSyncedRecently(acc, folder));
        const shouldAutoSync = this.accounts.length > 0 && !this._folderSynced[syncKey] && hasStaleAccount && (
          folder === 'spam'
          || folder === 'trash'
          || (folder === 'inbox' && this.filterMode === 'all' && this.messages.length === 0)
        );
        if (shouldAutoSync) {
          this._folderSynced[syncKey] = true;
          this.loadingFeed = false;
          await this.refreshAllAccounts(true, { manual: false });
        }
      } catch (err) {
        this.feedError = err.message;
      } finally {
        this.loadingFeed = false;
      }
    },

    async selectAccount(accountId, { persist = true } = {}) {
      this.activeView = 'account';
      this.activeAccountId = accountId;
      this.searchActive = false;
      this.feedError = '';
      this.closeReader();
      this.oldestUid = null;
      this.hasMoreHistory = true;
      this.historyCacheExhausted = false;
      this.noMoreServerHistory = false;
      this.loadingServerHistory = false;
      this._lastScrollTop = 0;
      if (persist) {
        this.saveLastViewPreference('account', accountId);
      }

      const folder = this.activeFolder;
      this.loadingFeed = true;
      try {
        const data = await this.apiFetch(
          `/api/accounts/${encodeURIComponent(accountId)}/messages?limit=3&filter=${encodeURIComponent(this.filterMode)}`,
        );
        this.messages = Array.isArray(data.messages) ? data.messages : [];
        this.oldestUid = data.oldestUid;
        this.hasMoreHistory = Boolean(data.hasMore);
        this.historyCacheExhausted = !Boolean(data.hasMoreCached);
        this.noMoreServerHistory = false;

        const syncKey = `${accountId}:${folder}`;
        const shouldAutoSyncInbox = this.messages.length === 0 && this.filterMode === 'all' && data.account && !data.account.lastSyncedAt;
        const shouldAutoSyncFolder = (folder === 'spam' || folder === 'trash') && !this._folderSynced[syncKey];
        if (shouldAutoSyncInbox || shouldAutoSyncFolder) {
          this._folderSynced[syncKey] = true;
          this.loadingFeed = false;
          await this.refreshAccount(accountId, true);
        }
      } catch (err) {
        this.feedError = err.message;
        this.setAccountFetchFailed(accountId, true);
        this.clearAccountActionsOverride(accountId);
      } finally {
        this.loadingFeed = false;
      }
    },

    async setFilter(mode) {
      this.filterMode = mode;
      this.filterDropdownOpen = false;
      this.closeReader();
      if (this.searchActive) {
        this.clearSearch();
      }
      if (this.activeView === 'all') {
        await this.loadAllMails();
      } else if (this.activeAccountId) {
        await this.selectAccount(this.activeAccountId);
      }
    },

    async refreshCurrentView() {
      if (this.isSyncing) return;
      if (this.activeView === 'all') {
        await this.refreshAllAccounts(false, { manual: true });
      } else if (this.activeAccountId) {
        await this.refreshAccount(this.activeAccountId, false);
      }
    },

    async refreshAccount(accountId, silentEmpty = false) {
      if (!accountId) return;
      const folder = this.activeFolder;
      this.isSyncing = true;
      this.feedError = '';
      try {
        const data = await this.apiFetch(`/api/accounts/${encodeURIComponent(accountId)}/refresh`, {
          method: 'POST',
          body: JSON.stringify({ limit: 3, folder }),
        });
        this._folderSynced[`${accountId}:${folder}`] = true;
        if (Array.isArray(data.accounts)) this.accounts = data.accounts;
        this.messages = Array.isArray(data.messages) ? data.messages : [];
        this.oldestUid = data.oldestUid;
        this.hasMoreHistory = Boolean(data.hasMore);
        if (typeof data.hasMoreCached === 'boolean') {
          this.historyCacheExhausted = !data.hasMoreCached;
          if (data.hasMoreCached || data.hasMoreOnServer) {
            this.noMoreServerHistory = false;
          }
        }
        this.setAccountFetchFailed(accountId, false);
        if (folder === 'inbox' && !data.skipped) {
          this.clearAccountActionsOverride(accountId);
        }
        if (data.cached && data.reason) {
          if (!silentEmpty) this.pushToast(data.reason, 'info');
        } else if (data.skipped) {
          if (!silentEmpty) this.pushToast('Sync is already running for this account.', 'info');
        } else if (!silentEmpty || data.newCount > 0) {
          const folderText = folder === 'inbox' ? 'All Mails' : this.activeFolderLabel;
          const remaining = Number(data.remainingNewCount || 0);
          if (data.newCount > 0 && remaining > 0) {
            this.pushToast(`Synced ${data.newCount} new email(s) from ${folderText} (${remaining} more pending — sync again).`, 'success');
          } else {
            this.pushToast(data.newCount > 0 ? `Synced ${data.newCount} new email(s) from ${folderText}.` : `${folderText} is up to date.`, 'success');
          }
        }
        this.loadStats();
      } catch (err) {
        this.feedError = err.message;
        this.setAccountFetchFailed(accountId, true);
        this.clearAccountActionsOverride(accountId);
        if (err.data && Array.isArray(err.data.accounts)) {
          this.accounts = err.data.accounts;
        }
      } finally {
        this.isSyncing = false;
      }
    },

    isAccountSyncedRecently(acc, folder = this.activeFolder) {
      if (!acc) return false;
      const ts = folder === 'spam'
        ? acc.lastSpamSyncedAt
        : (folder === 'trash' ? acc.lastTrashSyncedAt : acc.lastSyncedAt);
      if (!ts) return false;
      const syncedMs = new Date(ts).getTime();
      if (!Number.isFinite(syncedMs)) return false;
      const elapsed = Date.now() - syncedMs;
      return elapsed >= 0 && elapsed < this.AUTO_SYNC_MIN_INTERVAL_MS;
    },

    async refreshAllAccounts(silentEmpty = false, { manual = false } = {}) {
      if (this.accounts.length === 0) {
        if (!silentEmpty) this.openAddAccountModal();
        return;
      }
      const folder = this.activeFolder;
      if (!manual && this.accounts.every((acc) => this.isAccountSyncedRecently(acc, folder))) {
        this._folderSynced[`all:${folder}`] = true;
        return;
      }
      this.isSyncing = true;
      this.syncAllActive = true;
      this.cancellingSyncAll = false;
      this.feedError = '';
      try {
        const data = await this.apiFetch('/api/mails/refresh-all', {
          method: 'POST',
          body: JSON.stringify({ folder, manual }),
        });
        if (!data.cancelled) {
          this._folderSynced[`all:${folder}`] = true;
        }
        if (Array.isArray(data.accounts)) this.accounts = data.accounts;
        if (Array.isArray(data.messages) && this.activeView === 'all' && !this.searchActive) {
          const matching = data.messages.filter((m) => this.messageMatchesCurrentFilter(m));
          const hadDeepScroll = this.messages.length > 20 && Boolean(this.oldestTimestamp);
          this.messages = hadDeepScroll
            ? this.mergeSortedMessages(this.messages, matching)
            : matching;
          if (!hadDeepScroll) {
            this.oldestTimestamp = data.oldestTimestamp ?? (this.messages.length > 0 ? Number(this.messages[this.messages.length - 1].timestamp || 0) : null);
            this.oldestId = data.oldestId ?? (this.messages.length > 0 ? String(this.messages[this.messages.length - 1]._id || '') : null);
            if (typeof data.hasMoreCached === 'boolean') {
              this.historyCacheExhausted = !data.hasMoreCached;
            }
            if (typeof data.hasMore === 'boolean') {
              this.hasMoreHistory = data.hasMore;
            }
          }
        }
        if (data.cancelled) {
          this.pushToast('Sync cancelled.', 'info');
        } else {
          const failed = (data.results || []).filter((r) => !r.ok);
          if (failed.length > 0) {
            this.feedError = `${failed.length} account(s) could not sync: ${failed[0].error}`;
          } else if (!silentEmpty) {
            const folderText = folder === 'inbox' ? 'All Mails across all accounts' : `${this.activeFolderLabel} across all accounts`;
            const totalNew = (data.results || []).reduce((sum, r) => sum + Number(r.newCount || 0), 0);
            const totalPending = (data.results || []).reduce((sum, r) => sum + Number(r.remainingNewCount || 0), 0);
            if (totalNew > 0 && totalPending > 0) {
              this.pushToast(`Synced ${totalNew} new email(s) from ${folderText} (${totalPending} more pending).`, 'success');
            } else if (totalNew > 0) {
              this.pushToast(`Synced ${totalNew} new email(s) from ${folderText}.`, 'success');
            } else {
              this.pushToast(`Checked ${folderText} — up to date.`, 'success');
            }
          }
        }
        this.loadStats();
      } catch (err) {
        this.feedError = err.message;
      } finally {
        this.isSyncing = false;
        this.syncAllActive = false;
        this.cancellingSyncAll = false;
        this.syncProgress.active = false;
      }
    },

    async cancelSyncAll() {
      if (!this.syncAllActive || this.cancellingSyncAll) return;
      this.cancellingSyncAll = true;
      try {
        await this.apiFetch('/api/mails/refresh-all/cancel', { method: 'POST' });
      } catch {
        // Keep cancelling state until active refresh-all request settles
      }
    },

    // Scroll-down handler: load older cached emails in chunks of 10 strictly at the very bottom end
    onFeedScroll(event) {
      const el = event.target;
      const prevTop = this._lastScrollTop || 0;
      const curTop = el ? el.scrollTop : 0;
      this._lastScrollTop = curTop;

      if (curTop <= prevTop) {
        return;
      }
      if (
        (this.activeView !== 'account' && this.activeView !== 'all')
        || this.searchActive
        || this.loadingHistory
        || this.historyCacheExhausted
        || this.noMoreServerHistory
        || this.messages.length === 0
      ) {
        return;
      }
      if (Date.now() < this._historyCooldownUntil) return;
      const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 24;
      if (atBottom) {
        this.loadOlderHistory({ fetchFromServer: false });
      }
    },

    // Touch pull-to-refresh (Gmail-style swipe down only when strictly at top of feed)
    onFeedTouchStart(event) {
      if (this.isSyncing || this.pullRefreshing || this.loadingHistory || this.readerOpen) {
        this._pullTracking = false;
        return;
      }
      const el = this.$refs.feedScroll;
      if (!el || el.scrollTop > 0 || window.scrollY > 0 || !event.touches || event.touches.length !== 1) {
        this._pullTracking = false;
        return;
      }
      this._pullStartX = event.touches[0].clientX;
      this._pullStartY = event.touches[0].clientY;
      this._pullTracking = true;
      this.pullActive = false;
    },

    onFeedTouchMove(event) {
      if (!this._pullTracking || this.isSyncing || this.pullRefreshing || !event.touches || event.touches.length !== 1) {
        return;
      }
      const el = this.$refs.feedScroll;
      if (!el || el.scrollTop > 0 || window.scrollY > 0) {
        this._pullTracking = false;
        this._pullStartX = null;
        this._pullStartY = null;
        this.pullActive = false;
        this.pullDistance = 0;
        return;
      }
      const deltaX = event.touches[0].clientX - (this._pullStartX ?? event.touches[0].clientX);
      const rawDelta = event.touches[0].clientY - (this._pullStartY ?? event.touches[0].clientY);
      if (rawDelta <= 0 || Math.abs(deltaX) > Math.abs(rawDelta)) {
        this.pullActive = false;
        this.pullDistance = 0;
        if (rawDelta < -6) {
          // User is scrolling down through the mail list — stop tracking pull immediately
          this._pullTracking = false;
        }
        return;
      }
      if (rawDelta > 14) {
        if (event.cancelable) event.preventDefault();
        this.pullActive = true;
        this.pullDistance = Math.min(88, Math.round((rawDelta - 14) * 0.55));
      }
    },

    async onFeedTouchEnd() {
      if (!this._pullTracking) return;
      this._pullTracking = false;
      this._pullStartX = null;
      this._pullStartY = null;
      if (this.pullDistance >= this.pullThreshold && !this.isSyncing && !this.pullRefreshing) {
        this.pullRefreshing = true;
        this.pullActive = true;
        this.pullDistance = 54;
        try {
          await this.refreshCurrentView();
        } finally {
          this.pullRefreshing = false;
          this.pullActive = false;
          this.pullDistance = 0;
        }
      } else {
        this.pullActive = false;
        this.pullDistance = 0;
      }
    },

    onFeedTouchCancel() {
      this._pullTracking = false;
      this._pullStartX = null;
      this._pullStartY = null;
      if (!this.pullRefreshing) {
        this.pullActive = false;
        this.pullDistance = 0;
      }
    },

    async loadOlderHistory({ fetchFromServer = false } = {}) {
      if (this.loadingHistory) return;

      // All Mails unified view: cursor-paginate cached emails across all active accounts
      if (this.activeView === 'all') {
        if (this.historyCacheExhausted) return;
        this.loadingHistory = true;
        this.loadingServerHistory = false;
        this.feedError = '';
        try {
          const params = new URLSearchParams({
            limit: '10',
            filter: this.filterMode,
          });
          if (this.oldestTimestamp !== null && this.oldestTimestamp !== undefined) {
            params.set('beforeTimestamp', String(this.oldestTimestamp));
          }
          if (this.oldestId) {
            params.set('beforeId', String(this.oldestId));
          }
          const data = await this.apiFetch(`/api/mails/all?${params.toString()}`);
          const incoming = Array.isArray(data.messages) ? data.messages : [];
          if (incoming.length > 0) {
            this.messages = this.mergeSortedMessages(this.messages, incoming);
            this.oldestTimestamp = data.oldestTimestamp ?? this.oldestTimestamp;
            this.oldestId = data.oldestId ?? this.oldestId;
          }
          this.hasMoreHistory = Boolean(data.hasMore);
          if (typeof data.cacheExhausted === 'boolean') {
            this.historyCacheExhausted = data.cacheExhausted;
          } else if (typeof data.hasMoreCached === 'boolean') {
            this.historyCacheExhausted = !data.hasMoreCached;
          } else if (incoming.length === 0) {
            this.historyCacheExhausted = true;
          }
          if (incoming.length === 0) {
            this._historyCooldownUntil = Date.now() + 800;
          }
          if (Array.isArray(data.accounts)) this.accounts = data.accounts;
        } catch (err) {
          this._historyCooldownUntil = Date.now() + 2500;
          this.feedError = err.message;
        } finally {
          this.loadingHistory = false;
          this.loadingServerHistory = false;
        }
        return;
      }

      if (!this.activeAccountId) return;
      this.loadingHistory = true;
      this.loadingServerHistory = Boolean(fetchFromServer);
      this.feedError = '';

      try {
        const data = await this.apiFetch(`/api/accounts/${encodeURIComponent(this.activeAccountId)}/history`, {
          method: 'POST',
          body: JSON.stringify({
            beforeUid: this.oldestUid,
            limit: 10,
            folder: this.activeFolder,
            fetchFromServer: Boolean(fetchFromServer),
          }),
        });
        const incoming = Array.isArray(data.messages) ? data.messages : [];
        if (incoming.length > 0) {
          this.messages = this.mergeSortedMessages(this.messages, incoming);
          this.oldestUid = data.oldestUid ?? this.oldestUid;
        }
        this.hasMoreHistory = Boolean(data.hasMore);
        if (typeof data.cacheExhausted === 'boolean') {
          this.historyCacheExhausted = data.cacheExhausted;
        } else if (typeof data.hasMoreInCache === 'boolean') {
          this.historyCacheExhausted = !data.hasMoreInCache;
        } else if (incoming.length === 0) {
          this.historyCacheExhausted = true;
        }

        if (fetchFromServer) {
          const exhaustedServer = Boolean(data.noMoreOnServer) || incoming.length === 0;
          this.noMoreServerHistory = exhaustedServer;
          if (exhaustedServer) {
            this._historyCooldownUntil = Date.now() + 2000;
            this.pushToast(`No more older emails in ${this.activeFolderLabel} on the server.`, 'info');
          }
        } else if (incoming.length === 0) {
          this._historyCooldownUntil = Date.now() + 800;
        }

        if (Array.isArray(data.accounts)) this.accounts = data.accounts;
        this.loadStats();
      } catch (err) {
        this._historyCooldownUntil = Date.now() + 2500;
        this.feedError = err.message;
      } finally {
        this.loadingHistory = false;
        this.loadingServerHistory = false;
      }
    },

    // Search
    onSearchInput() {
      if (!this.searchQuery.trim()) {
        this.searchActive = false;
        this.searchResults = [];
        return;
      }
      this.runSearch(false);
    },

    async runSearch(live = false) {
      const q = this.searchQuery.trim();
      if (!q) {
        this.clearSearch();
        return;
      }
      this.searchActive = true;
      this.searchLoading = true;
      try {
        const scope = this.activeView === 'account' && this.activeAccountId ? this.activeAccountId : 'all';
        const data = await this.apiFetch(
          `/api/search?q=${encodeURIComponent(q)}&accountId=${encodeURIComponent(scope)}&folder=${encodeURIComponent(this.activeFolder)}&live=${live ? '1' : '0'}`,
        );
        this.searchResults = Array.isArray(data.messages) ? data.messages : [];
        if (live && data.liveErrors && data.liveErrors.length > 0) {
          this.feedError = `Live IMAP search issue: ${data.liveErrors[0].error}`;
        }
      } catch (err) {
        this.feedError = err.message;
      } finally {
        this.searchLoading = false;
      }
    },

    clearSearch() {
      this.searchQuery = '';
      this.searchActive = false;
      this.searchResults = [];
    },

    toggleMobileSearch() {
      this.mobileSearchOpen = !this.mobileSearchOpen;
      this.mobileDrawerOpen = false;
      if (this.mobileSearchOpen) {
        this.$nextTick(() => this.$refs.mobileSearchInput && this.$refs.mobileSearchInput.focus());
      }
    },

    // Reader
    async openMessage(msg) {
      this.selectedMessage = msg;
      this.readerOpen = true;
      this.readerMode = 'html';
      this.loadingMessage = true;

      try {
        const data = await this.apiFetch(`/api/messages/${encodeURIComponent(msg._id)}`);
        this.selectedMessage = data.message;
        if (!data.message.seen) {
          this.patchMessageState(data.message._id, { seen: true });
        }
      } catch (err) {
        this.pushToast(err.message, 'error');
      } finally {
        this.loadingMessage = false;
      }
    },

    closeReader() {
      this.readerOpen = false;
      this.selectedMessage = null;
    },

    emailHasImages(msg) {
      return Boolean(msg && msg.htmlSafe && /<img\b[^>]*\bsrc\s*=\s*["']?[^"'\s>]+/i.test(msg.htmlSafe));
    },

    shouldShowImages(msg) {
      return Boolean(this.loadImagesAuto || (msg && this.loadedImageMessageIds[msg._id]));
    },

    loadImagesForMessage(msg) {
      if (!msg || !msg._id) return;
      this.loadedImageMessageIds = { ...this.loadedImageMessageIds, [msg._id]: true };
    },

    stripBlockedImages(safeHtml) {
      if (!safeHtml) return '';
      return safeHtml.replace(/<img\b([^>]*)>/gi, (_match, attrs) => {
        const cleaned = String(attrs || '').replace(/\s+\bsrc\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
        return `<img data-blocked-img="1"${cleaned}>`;
      });
    },

    wrapEmailIframeHtml(safeHtml, allowImages = true) {
      const content = allowImages ? safeHtml : this.stripBlockedImages(safeHtml);
      const imgCsp = allowImages ? 'img-src https: http:;' : "img-src 'none';";
      return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; ${imgCsp}"><meta name="viewport" content="width=device-width,initial-scale=1"><style>*,*::before,*::after{box-sizing:border-box;}html,body{margin:0;padding:0;max-width:100%;overflow-x:hidden;}body{padding:14px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;font-size:14px;line-height:1.55;color:#1e293b;background:#ffffff;overflow-wrap:anywhere;word-break:break-word;}img{max-width:100% !important;height:auto !important;}img[data-blocked-img="1"]{display:none !important;}a{color:#0284c7;overflow-wrap:anywhere;}pre{white-space:pre-wrap;background:#f1f5f9;padding:10px;border-radius:6px;overflow-x:auto;}table,tbody,tr,td,th,div,section{max-width:100% !important;min-width:0 !important;}table{width:100% !important;border-collapse:collapse;}td,th{width:auto !important;}</style></head><body>${content}</body></html>`;
    },

    isTogglingStar(id) {
      return Boolean(id && this.togglingStarIds[id]);
    },

    isTogglingRead(id) {
      return Boolean(id && this.togglingReadIds[id]);
    },

    async toggleStar(msg) {
      if (!msg || this.isTogglingStar(msg._id)) return;
      const id = msg._id;
      this.togglingStarIds = { ...this.togglingStarIds, [id]: true };
      try {
        await this.patchMessageState(id, { flagged: !msg.flagged });
      } finally {
        const next = { ...this.togglingStarIds };
        delete next[id];
        this.togglingStarIds = next;
      }
    },

    async toggleRead(msg) {
      if (!msg || this.isTogglingRead(msg._id)) return;
      const id = msg._id;
      this.togglingReadIds = { ...this.togglingReadIds, [id]: true };
      try {
        await this.patchMessageState(id, { seen: !msg.seen });
      } finally {
        const next = { ...this.togglingReadIds };
        delete next[id];
        this.togglingReadIds = next;
      }
    },

    async patchMessageState(id, patch) {
      try {
        const data = await this.apiFetch(`/api/messages/${encodeURIComponent(id)}`, {
          method: 'PATCH',
          body: JSON.stringify(patch),
        });
        if (data.message) this.patchLocalMessage(data.message);
        if (Array.isArray(data.accounts)) this.accounts = data.accounts;
        this.loadStats();
      } catch (err) {
        this.pushToast(err.message, 'error');
      }
    },

    patchLocalMessage(updated) {
      this.messages = this.messages.map((m) => (m._id === updated._id ? { ...m, ...updated } : m));
      this.searchResults = this.searchResults.map((m) => (m._id === updated._id ? { ...m, ...updated } : m));
      if (this.selectedMessage && this.selectedMessage._id === updated._id) {
        this.selectedMessage = { ...this.selectedMessage, ...updated };
      }
    },

    deleteMessage(msg) {
      if (!msg || this.deletingMessage) return;
      this.confirmDeleteMessage = { open: true, message: msg };
    },

    cancelDeleteMessage() {
      if (this.deletingMessage) return;
      this.confirmDeleteMessage = { open: false, message: null };
    },

    async executeDeleteMessage() {
      const msg = this.confirmDeleteMessage.message;
      if (!msg || this.deletingMessage) return;
      this.deletingMessage = true;
      this.confirmDeleteMessage = { open: false, message: null };
      try {
        const data = await this.apiFetch(`/api/messages/${encodeURIComponent(msg._id)}`, { method: 'DELETE' });
        this.messages = this.messages.filter((m) => m._id !== msg._id);
        this.searchResults = this.searchResults.filter((m) => m._id !== msg._id);
        if (Array.isArray(data.accounts)) this.accounts = data.accounts;
        this.closeReader();

        if (data.action === 'moved_to_trash') {
          delete this._folderSynced['all:trash'];
          delete this._folderSynced[`${msg.accountId}:trash`];
          this.pushToast(
            data.alreadyMissing
              ? 'Email was already removed on Gmail. Cleared from cache.'
              : 'Moved email to Gmail Trash.',
            'success',
          );
        } else {
          this.pushToast(
            data.alreadyMissing
              ? 'Email was already deleted on Gmail. Cleared from cache.'
              : 'Permanently deleted email from Gmail.',
            'success',
          );
        }
        this.loadStats();
      } catch (err) {
        this.pushToast(err.message, 'error');
      } finally {
        this.deletingMessage = false;
      }
    },

    async restoreMessage(msg) {
      if (!msg || this.restoringMessage || this.deletingMessage) return;
      this.restoringMessage = true;
      try {
        const data = await this.apiFetch(`/api/messages/${encodeURIComponent(msg._id)}/restore`, { method: 'POST' });
        this.messages = this.messages.filter((m) => m._id !== msg._id);
        this.searchResults = this.searchResults.filter((m) => m._id !== msg._id);
        delete this._folderSynced['all:inbox'];
        if (msg.accountId) {
          delete this._folderSynced[`${msg.accountId}:inbox`];
        }
        if (Array.isArray(data.accounts)) this.accounts = data.accounts;
        this.closeReader();
        this.pushToast(
          data.alreadyMissing
            ? 'Email was already removed from Gmail Trash. Cleared from cache.'
            : 'Moved email back to Gmail Inbox.',
          'success',
        );
        this.loadStats();
      } catch (err) {
        this.pushToast(err.message, 'error');
      } finally {
        this.restoringMessage = false;
      }
    },

    // Account Add / Edit / Delete / Test
    openAddAccountModal() {
      this.accountFormError = '';
      this.showAppPassword = false;
      this.showAdvancedImap = false;
      this.accountForm = {
        mode: 'create',
        id: null,
        email: '',
        appPassword: '',
        label: '',
        host: 'imap.gmail.com',
        port: 993,
        color: '#22d3ee',
        verifyNow: false,
      };
      this.accountModalOpen = true;
    },

    openEditAccountModal(acc) {
      if (!acc) return;
      this.accountFormError = '';
      this.showAppPassword = false;
      this.showAdvancedImap = false;
      this.accountForm = {
        mode: 'edit',
        id: acc.id,
        email: acc.email,
        appPassword: '',
        label: acc.label || '',
        host: acc.host || 'imap.gmail.com',
        port: acc.port || 993,
        color: acc.color || '#22d3ee',
        verifyNow: false,
      };
      this.accountModalOpen = true;
    },

    closeAccountModal() {
      this.accountModalOpen = false;
      this.accountFormError = '';
    },

    async submitAccountForm() {
      this.accountFormError = '';
      this.accountFormSaving = true;
      try {
        if (this.accountForm.mode === 'create') {
          const data = await this.apiFetch('/api/accounts', {
            method: 'POST',
            body: JSON.stringify({
              email: this.accountForm.email,
              appPassword: this.accountForm.appPassword,
              label: this.accountForm.label,
              host: this.accountForm.host,
              port: this.accountForm.port,
              color: this.accountForm.color,
              verifyNow: this.accountForm.verifyNow,
            }),
          });
          this.accounts = Array.isArray(data.accounts) ? data.accounts : this.accounts;
          this.closeAccountModal();
          this.loadStats();
          this.pushToast(`Added ${data.account.email}.`, 'success');
          if (data.account) {
            this.selectAccount(data.account.id);
          }
        } else {
          const payload = {
            label: this.accountForm.label,
            host: this.accountForm.host,
            port: this.accountForm.port,
            color: this.accountForm.color,
          };
          if (this.accountForm.appPassword.trim()) {
            payload.appPassword = this.accountForm.appPassword;
          }
          const data = await this.apiFetch(`/api/accounts/${encodeURIComponent(this.accountForm.id)}`, {
            method: 'PUT',
            body: JSON.stringify(payload),
          });
          this.accounts = Array.isArray(data.accounts) ? data.accounts : this.accounts;
          if (payload.appPassword && this.activeAccountId === this.accountForm.id) {
            this.feedError = '';
          }
          this.closeAccountModal();
          this.pushToast(payload.appPassword ? 'Account & App Password updated.' : 'Account updated.', 'success');
        }
      } catch (err) {
        this.accountFormError = err.message;
      } finally {
        this.accountFormSaving = false;
      }
    },

    deleteAccount(id) {
      const acc = this.accounts.find((a) => a.id === id);
      if (!acc) return;
      this.confirmDelete = { open: true, id: acc.id, email: acc.email };
    },

    async executeDeleteAccount() {
      const id = this.confirmDelete.id;
      this.confirmDelete.open = false;
      this.closeAccountModal();
      try {
        const data = await this.apiFetch(`/api/accounts/${encodeURIComponent(id)}`, { method: 'DELETE' });
        this.accounts = Array.isArray(data.accounts) ? data.accounts : [];
        if (Array.isArray(data.deletedAccounts)) {
          this.deletedAccounts = data.deletedAccounts;
        }
        this.messages = this.messages.filter((m) => m.accountId !== id);
        this.searchResults = this.searchResults.filter((m) => m.accountId !== id);
        if (this.selectedMessage && this.selectedMessage.accountId === id) {
          this.closeReader();
        }
        if (this.activeView === 'account' && this.activeAccountId === id) {
          this.selectAllMails();
        }
        this.loadStats();
        this.pushToast('Account moved to Deleted Accounts. Recover it anytime from Settings.', 'info');
      } catch (err) {
        this.pushToast(err.message, 'error');
      }
    },

    async togglePinAccount(acc) {
      if (!acc || this.pinningAccountIds[acc.id]) return;
      const wantPinned = !acc.pinned;
      if (wantPinned && this.pinnedAccountsCount >= this.MAX_PINNED_ACCOUNTS) {
        this.pushToast(`You can pin up to ${this.MAX_PINNED_ACCOUNTS} accounts.`, 'error');
        return;
      }

      const previous = [...this.accounts];
      const nowIso = new Date().toISOString();
      const updatedLocal = {
        ...acc,
        pinned: wantPinned,
        pinnedAt: wantPinned ? nowIso : null,
        sortOrder: wantPinned ? this.pinnedAccounts.length : null,
      };
      const remaining = this.accounts.filter((a) => a.id !== acc.id);
      const nextPinned = wantPinned
        ? [...remaining.filter((a) => Boolean(a.pinned)), updatedLocal]
        : remaining.filter((a) => Boolean(a.pinned));
      const nextUnpinned = wantPinned
        ? remaining.filter((a) => !a.pinned)
        : [...remaining.filter((a) => !a.pinned), updatedLocal];
      this.accounts = [...nextPinned, ...nextUnpinned];

      this.pinningAccountIds = { ...this.pinningAccountIds, [acc.id]: true };
      try {
        const data = await this.apiFetch(`/api/accounts/${encodeURIComponent(acc.id)}/pin`, {
          method: 'PATCH',
          body: JSON.stringify({ pinned: wantPinned }),
        });
        const remainingPending = { ...this.pinningAccountIds };
        delete remainingPending[acc.id];
        this.pinningAccountIds = remainingPending;
        if (Object.keys(remainingPending).length === 0 && Array.isArray(data.accounts)) {
          this.accounts = data.accounts;
        }
        this.pushToast(wantPinned ? `Pinned ${acc.label || acc.email}.` : `Unpinned ${acc.label || acc.email}.`, 'info');
      } catch (err) {
        const remainingPending = { ...this.pinningAccountIds };
        delete remainingPending[acc.id];
        this.pinningAccountIds = remainingPending;
        if (Object.keys(remainingPending).length === 0) {
          this.accounts = previous;
        }
        this.pushToast(err.message, 'error');
      }
    },

    onAccountDragStart(acc, event) {
      if (!acc || this.reorderingAccounts) return;
      this.draggedAccountId = acc.id;
      this.dragOverAccountId = null;
      if (event && event.dataTransfer) {
        event.dataTransfer.effectAllowed = 'move';
        try {
          event.dataTransfer.setData('text/plain', acc.id);
        } catch {
          // Ignore browsers that block setData
        }
      }
    },

    onAccountDragOver(acc, event) {
      if (!this.draggedAccountId || !acc || this.draggedAccountId === acc.id) return;
      const dragged = this.accounts.find((a) => a.id === this.draggedAccountId);
      if (!dragged || Boolean(dragged.pinned) !== Boolean(acc.pinned)) return;
      if (event && event.dataTransfer) {
        event.dataTransfer.dropEffect = 'move';
      }
      if (this.dragOverAccountId !== acc.id) {
        this.dragOverAccountId = acc.id;
      }
    },

    onAccountDragLeave(acc) {
      if (acc && this.dragOverAccountId === acc.id) {
        this.dragOverAccountId = null;
      }
    },

    async onAccountDrop(targetAcc, event) {
      if (event) event.preventDefault();
      const sourceId = this.draggedAccountId || (event && event.dataTransfer ? event.dataTransfer.getData('text/plain') : '');
      this.draggedAccountId = null;
      this.dragOverAccountId = null;

      if (!sourceId || !targetAcc || sourceId === targetAcc.id || this.reorderingAccounts) return;
      const sourceAcc = this.accounts.find((a) => a.id === sourceId);
      if (!sourceAcc || Boolean(sourceAcc.pinned) !== Boolean(targetAcc.pinned)) return;

      const isPinned = Boolean(sourceAcc.pinned);
      const group = [...(isPinned ? this.pinnedAccounts : this.unpinnedAccounts)];
      const fromIdx = group.findIndex((a) => a.id === sourceId);
      const toIdx = group.findIndex((a) => a.id === targetAcc.id);
      if (fromIdx === -1 || toIdx === -1 || fromIdx === toIdx) return;

      const [moved] = group.splice(fromIdx, 1);
      group.splice(toIdx, 0, moved);

      const nextAccounts = isPinned
        ? [...group, ...this.unpinnedAccounts]
        : [...this.pinnedAccounts, ...group];

      await this.persistAccountOrder(nextAccounts);
    },

    onAccountDragEnd() {
      this.draggedAccountId = null;
      this.dragOverAccountId = null;
    },

    async moveAccount(acc, direction) {
      if (!acc || this.reorderingAccounts) return;
      const isPinned = Boolean(acc.pinned);
      const group = [...(isPinned ? this.pinnedAccounts : this.unpinnedAccounts)];
      const idx = group.findIndex((a) => a.id === acc.id);
      const nextIdx = idx + direction;
      if (idx === -1 || nextIdx < 0 || nextIdx >= group.length) return;

      const [moved] = group.splice(idx, 1);
      group.splice(nextIdx, 0, moved);

      const nextAccounts = isPinned
        ? [...group, ...this.unpinnedAccounts]
        : [...this.pinnedAccounts, ...group];

      await this.persistAccountOrder(nextAccounts);
    },

    async persistAccountOrder(nextAccounts) {
      const previous = [...this.accounts];
      const orderedIds = nextAccounts.map((a) => a.id);
      this.accounts = nextAccounts;
      this.reorderingAccounts = true;
      try {
        const data = await this.apiFetch('/api/accounts/reorder', {
          method: 'PUT',
          body: JSON.stringify({ orderedIds }),
        });
        if (Array.isArray(data.accounts)) {
          this.accounts = data.accounts;
        }
      } catch (err) {
        this.accounts = previous;
        this.pushToast(err.message, 'error');
      } finally {
        this.reorderingAccounts = false;
      }
    },

    setAccountFetchFailed(accountId, failed) {
      if (!accountId) return;
      const next = { ...this.accountFetchFailed };
      if (failed) {
        next[accountId] = true;
      } else {
        delete next[accountId];
      }
      this.accountFetchFailed = next;
    },

    clearAccountActionsOverride(accountId) {
      if (!accountId) return;
      if (this.accountActionsOverride[accountId] === undefined) return;
      const next = { ...this.accountActionsOverride };
      delete next[accountId];
      this.accountActionsOverride = next;
    },

    isAccountSyncStale(account) {
      if (!account || !account.lastSyncedAt) return true;
      const syncedAtMs = new Date(account.lastSyncedAt).getTime();
      if (!Number.isFinite(syncedAtMs)) return true;
      return Date.now() - syncedAtMs > 12 * 60 * 60 * 1000;
    },

    shouldAutoOpenAccountActions(account) {
      if (!account) return false;
      if (account.status === 'error' || Boolean(account.lastError)) return true;
      if (this.accountFetchFailed[account.id]) return true;
      return this.isAccountSyncStale(account);
    },

    get accountActionsOpen() {
      const account = this.currentAccount;
      if (!account) return false;
      const override = this.accountActionsOverride[account.id];
      if (typeof override === 'boolean') return override;
      return this.shouldAutoOpenAccountActions(account);
    },

    toggleAccountActions() {
      const account = this.currentAccount;
      if (!account) return;
      this.accountActionsOverride = {
        ...this.accountActionsOverride,
        [account.id]: !this.accountActionsOpen,
      };
    },

    async testConnection(accountId) {
      if (!accountId || this.testingAccountId) return;
      this.feedError = '';
      this.testingAccountId = accountId;
      try {
        const data = await this.apiFetch(`/api/accounts/${encodeURIComponent(accountId)}/test`, { method: 'POST' });
        if (Array.isArray(data.accounts)) this.accounts = data.accounts;
        this.setAccountFetchFailed(accountId, false);
        this.pushToast(`IMAP connected (${data.totalMessages} messages in INBOX).`, 'success');
      } catch (err) {
        this.feedError = err.message;
        this.setAccountFetchFailed(accountId, true);
        this.clearAccountActionsOverride(accountId);
        if (err.data && Array.isArray(err.data.accounts)) this.accounts = err.data.accounts;
      } finally {
        this.testingAccountId = null;
      }
    },

    // Admin password update
    async submitPasswordChange() {
      this.passwordFormError = '';
      this.passwordFormSuccess = '';
      this.passwordFormSaving = true;
      try {
        const data = await this.apiFetch('/api/auth/change-password', {
          method: 'POST',
          body: JSON.stringify(this.passwordForm),
        });
        this.adminId = data.adminId;
        if (data.token) {
          this.token = data.token;
          this.connectSocket();
        }
        this.passwordForm.currentPassword = '';
        this.passwordForm.newPassword = '';
        this.passwordFormSuccess = 'Admin credentials updated. Other sessions signed out.';
      } catch (err) {
        this.passwordFormError = err.message;
      } finally {
        this.passwordFormSaving = false;
      }
    },

    // Settings & DB Management
    openSettingsModal() {
      this.settingsModalOpen = true;
      this.mobileDrawerOpen = false;
      this.loadDbInfo();
      this.loadDeletedAccounts();
    },

    async loadDeletedAccounts() {
      this.loadingDeletedAccounts = true;
      try {
        const data = await this.apiFetch('/api/accounts/deleted');
        this.deletedAccounts = Array.isArray(data.deletedAccounts) ? data.deletedAccounts : [];
      } catch {
        // Keep current list on transient error
      } finally {
        this.loadingDeletedAccounts = false;
      }
    },

    async recoverAccount(acc) {
      if (!acc || this.recoveringAccountId) return;
      this.recoveringAccountId = acc.id;
      try {
        const data = await this.apiFetch(`/api/accounts/${encodeURIComponent(acc.id)}/recover`, {
          method: 'POST',
        });
        if (Array.isArray(data.accounts)) {
          this.accounts = data.accounts;
        }
        if (Array.isArray(data.deletedAccounts)) {
          this.deletedAccounts = data.deletedAccounts;
        } else {
          this.deletedAccounts = this.deletedAccounts.filter((item) => item.id !== acc.id);
        }
        if (this.activeView === 'all' && !this.searchActive) {
          this.loadAllMails();
        }
        this.loadStats();
        this.pushToast(`Recovered ${acc.label || acc.email}.`, 'success');
      } catch (err) {
        this.pushToast(err.message, 'error');
      } finally {
        this.recoveringAccountId = null;
      }
    },

    async requestPermanentDeleteOtp(acc) {
      const target = acc || this.permanentDelete.account;
      if (!target || this.permanentDelete.requesting || this.permanentDelete.deleting) return;
      this.permanentDelete.requesting = true;
      this.permanentDelete.account = target;
      this.permanentDelete.error = '';
      try {
        const data = await this.apiFetch(`/api/accounts/${encodeURIComponent(target.id)}/delete-otp`, {
          method: 'POST',
        });
        this.permanentDelete = {
          open: true,
          requesting: false,
          deleting: false,
          account: target,
          cachedMailCount: Number(data.cachedMailCount ?? target.indexedCount ?? 0),
          otpInput: '',
          error: '',
        };
        this.pushToast(`Delete account OTP for ${target.email}: ${data.otp} (valid for 2m)`, 'info', 15000, 'top');
        this.$nextTick(() => {
          if (this.$refs.permDeleteOtpInput) this.$refs.permDeleteOtpInput.focus();
        });
      } catch (err) {
        this.permanentDelete.requesting = false;
        this.pushToast(err.message, 'error', 5000, 'top');
      }
    },

    cancelPermanentDelete(force = false) {
      if (this.permanentDelete.deleting && !force) return;
      this.permanentDelete = {
        open: false,
        requesting: false,
        deleting: false,
        account: null,
        cachedMailCount: 0,
        otpInput: '',
        error: '',
      };
    },

    async executePermanentDelete() {
      const target = this.permanentDelete.account;
      if (!target || this.permanentDelete.deleting) return;
      const otp = String(this.permanentDelete.otpInput || '').replace(/\D+/g, '').slice(0, 4);
      if (otp.length !== 4) {
        this.permanentDelete.error = 'Please enter the 4-digit OTP code.';
        return;
      }
      this.permanentDelete.deleting = true;
      this.permanentDelete.error = '';
      try {
        const data = await this.apiFetch(`/api/accounts/${encodeURIComponent(target.id)}/permanent-delete`, {
          method: 'POST',
          body: JSON.stringify({ otp }),
        });
        if (Array.isArray(data.deletedAccounts)) {
          this.deletedAccounts = data.deletedAccounts;
        } else {
          this.deletedAccounts = this.deletedAccounts.filter((item) => item.id !== target.id);
        }
        if (data.dbInfo) {
          this.dbInfo = { ...this.dbInfo, ...data.dbInfo, loading: false };
        }
        const removedMsgs = Number(data.deletedMessagesCount || 0);
        this.cancelPermanentDelete(true);
        this.pushToast(
          removedMsgs > 0
            ? `Permanently deleted ${target.email} and ${removedMsgs} cached email(s).`
            : `Permanently deleted ${target.email}.`,
          'success',
          5000,
          'top',
        );
      } catch (err) {
        this.permanentDelete.error = err.message;
      } finally {
        this.permanentDelete.deleting = false;
      }
    },

    applyCacheClearedState(clearedAccountId = null) {
      if (!clearedAccountId) {
        this.messages = [];
        this.searchResults = [];
        this._folderSynced = {};
        this.oldestUid = null;
        this.oldestTimestamp = null;
        this.oldestId = null;
        this.hasMoreHistory = false;
        this.historyCacheExhausted = false;
        this.noMoreServerHistory = false;
        this.loadingServerHistory = false;
        this.closeReader();
        return;
      }

      this.messages = this.messages.filter((m) => m.accountId !== clearedAccountId);
      this.searchResults = this.searchResults.filter((m) => m.accountId !== clearedAccountId);
      for (const key of Object.keys(this._folderSynced)) {
        if (key.startsWith(`${clearedAccountId}:`) || key.startsWith('all:')) {
          delete this._folderSynced[key];
        }
      }
      if (this.activeView === 'account' && this.activeAccountId === clearedAccountId) {
        this.oldestUid = null;
        this.hasMoreHistory = false;
        this.historyCacheExhausted = false;
        this.noMoreServerHistory = false;
        this.loadingServerHistory = false;
      } else if (this.activeView === 'all') {
        const tail = this.messages.length > 0 ? this.messages[this.messages.length - 1] : null;
        this.oldestTimestamp = tail ? Number(tail.timestamp || 0) : null;
        this.oldestId = tail ? String(tail._id || '') : null;
      }
      if (this.selectedMessage && this.selectedMessage.accountId === clearedAccountId) {
        this.closeReader();
      }
    },

    selectCacheClearTarget(targetId) {
      this.cacheClear.targetAccountId = targetId || 'all';
      this.cacheClear.dropdownOpen = false;
      this.cacheClear.error = '';
    },

    async loadDbInfo() {
      this.dbInfo.loading = true;
      try {
        const data = await this.apiFetch('/api/db/info');
        if (data && data.dbInfo) {
          this.dbInfo = { ...this.dbInfo, ...data.dbInfo, loading: false };
          const validIds = new Set(['all', ...(data.dbInfo.accountCacheCounts || []).map((a) => a.id)]);
          if (!validIds.has(this.cacheClear.targetAccountId)) {
            this.cacheClear.targetAccountId = 'all';
          }
        } else {
          this.dbInfo.loading = false;
        }
      } catch {
        this.dbInfo.loading = false;
      }
    },

    async requestClearCacheOtp() {
      if (this.cacheClear.requesting) return;
      const target = this.selectedCacheClearTarget;
      const isSpecific = target && target.id !== 'all';
      this.cacheClear.dropdownOpen = false;
      this.cacheClear.requesting = true;
      this.cacheClear.error = '';
      try {
        const data = await this.apiFetch('/api/db/cache/request-otp', {
          method: 'POST',
          body: JSON.stringify({ accountId: isSpecific ? target.id : null }),
        });
        this.cacheClear.otpInput = '';
        this.cacheClear.error = '';
        this.cacheClear.targetAccountId = data.targetAccountId || 'all';
        this.cacheClear.targetLabel = data.targetEmail || 'All Accounts';
        this.cacheClear.targetCount = Number(data.cachedMailCount || 0);
        this.cacheClear.open = true;
        this.pushToast(
          `Cache clear OTP (${this.cacheClear.targetLabel}): ${data.otp} (valid for 2m)`,
          'info',
          15000,
          'top',
        );
        this.$nextTick(() => {
          if (this.$refs.clearCacheOtpInput) this.$refs.clearCacheOtpInput.focus();
        });
      } catch (err) {
        this.pushToast(err.message, 'error');
      } finally {
        this.cacheClear.requesting = false;
      }
    },

    cancelClearCache() {
      if (this.cacheClear.clearing) return;
      this.cacheClear.open = false;
      this.cacheClear.otpInput = '';
      this.cacheClear.error = '';
    },

    async executeClearCache() {
      if (this.cacheClear.clearing) return;
      const otp = String(this.cacheClear.otpInput || '').replace(/\D+/g, '').slice(0, 4);
      if (otp.length !== 4) {
        this.cacheClear.error = 'Please enter the 4-digit OTP code.';
        return;
      }
      const targetId = this.cacheClear.targetAccountId && this.cacheClear.targetAccountId !== 'all'
        ? this.cacheClear.targetAccountId
        : null;
      this.cacheClear.clearing = true;
      this.cacheClear.error = '';
      try {
        const data = await this.apiFetch('/api/db/cache/clear', {
          method: 'POST',
          body: JSON.stringify({ otp, accountId: targetId }),
        });
        if (Array.isArray(data.accounts)) this.accounts = data.accounts;
        if (data.dbInfo) {
          this.dbInfo = { ...this.dbInfo, ...data.dbInfo, loading: false };
          const validIds = new Set(['all', ...(data.dbInfo.accountCacheCounts || []).map((a) => a.id)]);
          if (!validIds.has(this.cacheClear.targetAccountId)) {
            this.cacheClear.targetAccountId = 'all';
          }
        }
        this.applyCacheClearedState(data.accountId || null);
        this.cacheClear.open = false;
        this.cacheClear.otpInput = '';
        this.loadStats();
        const scopeText = data.email ? ` for ${data.email}` : ' from database';
        this.pushToast(`Cleared ${data.deletedCount || 0} cached email(s)${scopeText}.`, 'success');
      } catch (err) {
        this.cacheClear.error = err.message;
      } finally {
        this.cacheClear.clearing = false;
      }
    },

    // Utilities
    async copyCode(code) {
      try {
        await navigator.clipboard.writeText(code);
        this.pushToast(`Copied code ${code}`, 'success');
      } catch {
        this.pushToast(`Code: ${code}`, 'info');
      }
    },

    pushToast(message, type = 'info', durationMs = 4200, position = 'bottom') {
      const id = ++this._toastSeq;
      this.toasts.push({ id, message, type, position });
      setTimeout(() => this.dismissToast(id), durationMs);
    },

    dismissToast(id) {
      this.toasts = this.toasts.filter((t) => t.id !== id);
    },

    formatRelativeTime(iso) {
      if (!iso) return '';
      const diffMs = Date.now() - new Date(iso).getTime();
      const mins = Math.floor(diffMs / 60000);
      if (mins < 1) return 'just now';
      if (mins < 60) return `${mins}m ago`;
      const hrs = Math.floor(mins / 60);
      if (hrs < 24) return `${hrs}h ago`;
      return `${Math.floor(hrs / 24)}d ago`;
    },

    formatDateShort(iso) {
      if (!iso) return '';
      const d = new Date(iso);
      const now = new Date();
      if (d.toDateString() === now.toDateString()) {
        return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      }
      return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
    },

    formatDateFull(iso) {
      if (!iso) return '';
      return new Date(iso).toLocaleString([], {
        dateStyle: 'medium',
        timeStyle: 'short',
      });
    },

    formatBytes(bytes) {
      const n = Number(bytes || 0);
      if (n < 1024) return `${n} B`;
      if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
      return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    },
  };
};
