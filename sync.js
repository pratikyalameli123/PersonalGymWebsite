/* ==========================================================================
   FILE: sync.js
   Optional Supabase Cloud Sync (Classic script exposing window.GymSync)
   ========================================================================== */
(function (global) {
  'use strict';

  var SUPABASE_URL = 'https://guqxxjtljodtbvmegizg.supabase.co';
  var SUPABASE_ANON_KEY = 'sb_publishable_hqE8CojYTDw_0vquuoV3vg_BSuCeBU2';
  var TABLE_NAME = 'user_gym';
  var DEFAULT_STORAGE_KEY = 'gymTracker.v3';
  var SESSION_KEY = 'gymTracker.syncSession.v1';
  var META_KEY = 'gymTracker.syncMeta.v1';
  var PUSH_DEBOUNCE_MS = 2000;
  var FOCUS_SYNC_COOLDOWN_MS = 30000;

  var hooks = {};
  var session = null;
  var meta = { localUpdatedAt: 0, lastSyncedAt: '', pendingPush: false, lastPushedHash: '' };
  var refreshPromise = null;
  var syncPromise = null;
  var pushTimer = null;
  var lastFocusSyncAt = 0;
  var syncState = 'local'; // 'local' | 'syncing' | 'synced' | 'error'
  var isOffline = false;
  var statusMessage = '';
  var initialized = false;
  var storageListenerBound = false;

  function readJsonStorage(key) {
    try {
      var raw = localStorage.getItem(key);
      if (!raw) return null;
      return JSON.parse(raw);
    } catch (e) {
      return null;
    }
  }

  function writeJsonStorage(key, val) {
    try {
      if (val === null || val === undefined) {
        localStorage.removeItem(key);
      } else {
        localStorage.setItem(key, JSON.stringify(val));
      }
      return true;
    } catch (e) {
      return false;
    }
  }

  function computePayloadHash(serialized) {
    var hash = 2166136261;
    for (var i = 0; i < serialized.length; i++) {
      hash ^= serialized.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(16) + ':' + serialized.length;
  }

  function fallbackHasUserContent(data) {
    if (!data || typeof data !== 'object') return false;
    if (data.weeks && typeof data.weeks === 'object') {
      var weekKeys = Object.keys(data.weeks);
      for (var i = 0; i < weekKeys.length; i++) {
        var wk = data.weeks[weekKeys[i]];
        if (wk && Array.isArray(wk.sessions) && wk.sessions.length > 0) return true;
      }
    }
    if (Array.isArray(data.bodyweight) && data.bodyweight.length > 0) return true;
    if (data.tomorrowPlan && ((data.tomorrowPlan.text && String(data.tomorrowPlan.text).trim()) || data.tomorrowPlan.workoutId)) {
      return true;
    }
    return false;
  }

  function checkHasUserContent(data) {
    if (typeof hooks.hasUserContent === 'function') {
      return Boolean(hooks.hasUserContent(data));
    }
    return fallbackHasUserContent(data);
  }

  function isNetworkOfflineError(err) {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return true;
    return Boolean(err && err.name === 'TypeError');
  }

  function getStatus() {
    var signedIn = Boolean(session && session.user);
    var state = syncState;
    if (!signedIn && state !== 'error') {
      state = 'local';
    }
    return {
      signedIn: signedIn,
      email: signedIn && session.user ? (session.user.email || '') : '',
      lastSyncedAt: meta.lastSyncedAt || '',
      pendingPush: Boolean(meta.pendingPush),
      state: state,
      offline: isOffline,
      message: statusMessage
    };
  }

  function notifyStateChange() {
    if (typeof hooks.onStatusChange === 'function') {
      hooks.onStatusChange(getStatus());
    }
  }

  function applyMetaPayload(savedMeta) {
    if (!savedMeta || typeof savedMeta !== 'object') {
      meta = { localUpdatedAt: 0, lastSyncedAt: '', pendingPush: false, lastPushedHash: '' };
      return;
    }
    meta = {
      localUpdatedAt: Number(savedMeta.localUpdatedAt) || 0,
      lastSyncedAt: typeof savedMeta.lastSyncedAt === 'string' ? savedMeta.lastSyncedAt : '',
      pendingPush: Boolean(savedMeta.pendingPush),
      lastPushedHash: typeof savedMeta.lastPushedHash === 'string' ? savedMeta.lastPushedHash : ''
    };
  }

  function loadMetaAndSession() {
    var savedSession = readJsonStorage(SESSION_KEY);
    var savedMeta = readJsonStorage(META_KEY);
    session = savedSession && typeof savedSession === 'object' && savedSession.user ? savedSession : null;
    if (!meta.pendingPush) {
      applyMetaPayload(savedMeta);
    }
    if (session && session.user && syncState === 'local' && !isOffline) {
      syncState = meta.lastSyncedAt ? 'synced' : 'local';
    }
  }

  function persistSession(nextSession) {
    session = nextSession;
    writeJsonStorage(SESSION_KEY, nextSession);
  }

  function persistMeta(patch) {
    meta = Object.assign({}, meta, patch);
    writeJsonStorage(META_KEY, meta);
  }

  function bindStorageSync() {
    if (storageListenerBound || typeof global.addEventListener !== 'function') return;
    storageListenerBound = true;
    global.addEventListener('storage', function (e) {
      if (!e) return;
      if (e.key === SESSION_KEY) {
        var savedSession = readJsonStorage(SESSION_KEY);
        var wasSignedIn = Boolean(session && session.user);
        session = savedSession && typeof savedSession === 'object' && savedSession.user ? savedSession : null;
        if (wasSignedIn && !session) {
          if (pushTimer) {
            clearTimeout(pushTimer);
            pushTimer = null;
          }
          syncState = 'local';
          isOffline = false;
          statusMessage = '';
        } else if (!wasSignedIn && session && session.user) {
          isOffline = false;
          statusMessage = '';
          syncState = meta.lastSyncedAt ? 'synced' : 'local';
        }
        notifyStateChange();
      } else if (e.key === META_KEY && !meta.pendingPush) {
        applyMetaPayload(readJsonStorage(META_KEY));
        notifyStateChange();
      }
    });
  }

  function normalizeSessionPayload(raw) {
    if (!raw || !raw.access_token || !raw.refresh_token || !raw.user || !raw.user.id) {
      throw new Error('Unexpected authentication response from Supabase.');
    }
    var expiresIn = Number(raw.expires_in) || 3600;
    return {
      access_token: raw.access_token,
      refresh_token: raw.refresh_token,
      expires_at: Math.floor(Date.now() / 1000) + expiresIn,
      user: {
        id: raw.user.id,
        email: raw.user.email || ''
      }
    };
  }

  function createHttpError(message, status) {
    var err = new Error(message);
    err.status = status;
    return err;
  }

  function refreshSession() {
    if (!session || !session.refresh_token) return Promise.resolve(null);
    if (refreshPromise) return refreshPromise;

    refreshPromise = fetch(SUPABASE_URL + '/auth/v1/token?grant_type=refresh_token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: SUPABASE_ANON_KEY
      },
      body: JSON.stringify({ refresh_token: session.refresh_token })
    }).then(function (resp) {
      if (!resp.ok) {
        if (resp.status === 400 || resp.status === 401) {
          persistSession(null);
          syncState = 'error';
          isOffline = false;
          statusMessage = 'Session expired — please sign in again.';
          notifyStateChange();
        }
        return null;
      }
      return resp.json().then(function (payload) {
        var normalized = normalizeSessionPayload(payload);
        persistSession(normalized);
        return normalized.access_token;
      });
    }).catch(function () {
      return null;
    }).then(function (token) {
      refreshPromise = null;
      return token;
    }, function () {
      refreshPromise = null;
      return null;
    });

    return refreshPromise;
  }

  function getValidAccessToken() {
    if (!session || !session.access_token) return Promise.resolve(null);
    var nowSec = Math.floor(Date.now() / 1000);
    if (session.expires_at && session.expires_at - nowSec > 60) {
      return Promise.resolve(session.access_token);
    }
    return refreshSession();
  }

  function fetchRemoteRow(token, userId) {
    var url = SUPABASE_URL + '/rest/v1/' + TABLE_NAME + '?user_id=eq.' + encodeURIComponent(userId) + '&select=data,updated_at';
    return fetch(url, {
      method: 'GET',
      headers: {
        apikey: SUPABASE_ANON_KEY,
        Authorization: 'Bearer ' + token
      }
    }).then(function (resp) {
      if (!resp.ok) {
        return resp.text().catch(function () { return ''; }).then(function (errText) {
          throw createHttpError(errText || ('Sync read failed (' + resp.status + ').'), resp.status);
        });
      }
      return resp.json().then(function (rows) {
        return Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
      });
    });
  }

  function upsertRemoteRow(token, userId, data, isoTimestamp, preferKeepalive) {
    var url = SUPABASE_URL + '/rest/v1/' + TABLE_NAME + '?on_conflict=user_id';
    var bodyStr = JSON.stringify({
      user_id: userId,
      data: data,
      updated_at: isoTimestamp
    });
    var useKeepalive = Boolean(
      (preferKeepalive || (typeof document !== 'undefined' && document.visibilityState === 'hidden'))
      && bodyStr.length < 60000
    );
    return fetch(url, {
      method: 'POST',
      keepalive: useKeepalive,
      headers: {
        'Content-Type': 'application/json',
        apikey: SUPABASE_ANON_KEY,
        Authorization: 'Bearer ' + token,
        Prefer: 'resolution=merge-duplicates,return=representation'
      },
      body: bodyStr
    }).then(function (resp) {
      if (!resp.ok) {
        return resp.text().catch(function () { return ''; }).then(function (errText) {
          throw createHttpError(errText || ('Sync write failed (' + resp.status + ').'), resp.status);
        });
      }
      return resp.json().then(function (rows) {
        return Array.isArray(rows) && rows.length > 0 ? rows[0] : { updated_at: isoTimestamp };
      });
    });
  }

  function withTokenRetry(fn) {
    return getValidAccessToken().then(function (token) {
      if (!token) return { unauthenticated: true };
      return fn(token).catch(function (err) {
        if (err && err.status === 401) {
          return refreshSession().then(function (newToken) {
            if (!newToken) return { unauthenticated: true };
            return fn(newToken);
          });
        }
        throw err;
      });
    });
  }

  function syncNow(opts) {
    opts = opts || {};
    var forcePush = Boolean(opts.forcePush);
    var keepalive = Boolean(opts.keepalive);

    if (!initialized) {
      loadMetaAndSession();
      initialized = true;
    }

    if (!session || !session.user) {
      return Promise.resolve({ ok: false, action: 'signed_out' });
    }

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      syncState = 'local';
      isOffline = true;
      statusMessage = 'Offline — changes saved locally.';
      notifyStateChange();
      return Promise.resolve({ ok: false, action: 'offline' });
    }

    if (syncPromise) return syncPromise;

    isOffline = false;
    syncState = 'syncing';
    statusMessage = 'Syncing...';
    notifyStateChange();

    syncPromise = (function () {
      var userId = session.user.id;
      return withTokenRetry(function (token) {
        return fetchRemoteRow(token, userId).then(function (remoteRow) {
          return { token: token, remoteRow: remoteRow };
        });
      }).then(function (res) {
        if (res && res.unauthenticated) {
          return { ok: false, action: 'unauthenticated' };
        }

        var token = res.token;
        var remoteRow = res.remoteRow;
        var localData = typeof hooks.getLocalData === 'function' ? hooks.getLocalData() : null;
        var storageKey = hooks.storageKey || DEFAULT_STORAGE_KEY;
        var rawLocal = null;
        try {
          rawLocal = localStorage.getItem(storageKey);
        } catch (e) {}
        var localSerialized = rawLocal || JSON.stringify(localData || {});
        var localHash = computePayloadHash(localSerialized);
        var localHasContent = checkHasUserContent(localData);
        var remoteHasContent = remoteRow && remoteRow.data ? checkHasUserContent(remoteRow.data) : false;

        var remoteMs = remoteRow && remoteRow.updated_at ? Date.parse(remoteRow.updated_at) : 0;
        var lastSyncedMs = meta.lastSyncedAt ? Date.parse(meta.lastSyncedAt) : 0;
        var localMs = meta.localUpdatedAt || 0;

        function pushLocal(timestampMs) {
          var iso = new Date(timestampMs).toISOString();
          return withTokenRetry(function (activeToken) {
            return upsertRemoteRow(activeToken, userId, localData, iso, keepalive);
          }).then(function (saved) {
            if (saved && saved.unauthenticated) {
              return { ok: false, action: 'unauthenticated' };
            }
            var savedAt = (saved && saved.updated_at) ? saved.updated_at : iso;
            persistMeta({
              localUpdatedAt: Date.parse(savedAt) || Date.now(),
              lastSyncedAt: savedAt,
              pendingPush: false,
              lastPushedHash: localHash
            });
            syncState = 'synced';
            isOffline = false;
            statusMessage = 'Synced just now';
            notifyStateChange();
            return { ok: true, action: 'pushed' };
          });
        }

        function pullRemote() {
          var applyPromise = Promise.resolve();
          if (typeof hooks.applyRemoteData === 'function' && remoteRow.data) {
            applyPromise = Promise.resolve(hooks.applyRemoteData(remoteRow.data));
          }
          return applyPromise.then(function () {
            var updatedRaw = null;
            try {
              updatedRaw = localStorage.getItem(storageKey);
            } catch (e) {}
            var syncedSerialized = updatedRaw || JSON.stringify(remoteRow.data || {});
            persistMeta({
              localUpdatedAt: remoteMs || Date.now(),
              lastSyncedAt: remoteRow.updated_at,
              pendingPush: false,
              lastPushedHash: computePayloadHash(syncedSerialized)
            });
            syncState = 'synced';
            isOffline = false;
            statusMessage = 'Updated from cloud';
            notifyStateChange();
            return { ok: true, action: 'pulled' };
          });
        }

        // 1. Remote is empty -> push initial snapshot
        if (!remoteRow) {
          return pushLocal(localMs || Date.now());
        }

        // 2. Never overwrite a non-empty remote with an empty/default local dataset
        if (!localHasContent && remoteHasContent) {
          if (remoteMs > lastSyncedMs || lastSyncedMs === 0) {
            return pullRemote();
          }
          persistMeta({ pendingPush: false });
          syncState = 'synced';
          isOffline = false;
          statusMessage = 'Up to date';
          notifyStateChange();
          return { ok: true, action: 'noop' };
        }

        // 3. Remote is empty/default while local has user content -> push local
        if (localHasContent && !remoteHasContent) {
          return pushLocal(Math.max(localMs || Date.now(), remoteMs + 1));
        }

        // 4. Last-write-wins by updated_at
        var shouldPush = forcePush
          || (meta.pendingPush && (remoteMs <= lastSyncedMs || localMs >= remoteMs));

        if (shouldPush) {
          if (!forcePush && meta.lastPushedHash && meta.lastPushedHash === localHash) {
            persistMeta({ pendingPush: false });
            if (remoteMs > lastSyncedMs) {
              return pullRemote();
            }
            syncState = 'synced';
            isOffline = false;
            statusMessage = 'Up to date';
            notifyStateChange();
            return { ok: true, action: 'noop' };
          }
          return pushLocal(Math.max(localMs || Date.now(), remoteMs + 1));
        }

        var localIsFresh = lastSyncedMs === 0 && !meta.pendingPush && !localHasContent;
        if (remoteMs > lastSyncedMs || localIsFresh) {
          return pullRemote();
        }

        syncState = 'synced';
        isOffline = false;
        statusMessage = 'Up to date';
        notifyStateChange();
        return { ok: true, action: 'noop' };
      });
    })().catch(function (err) {
      if (isNetworkOfflineError(err)) {
        syncState = 'local';
        isOffline = true;
        statusMessage = 'Offline — changes saved locally.';
        notifyStateChange();
        return { ok: false, action: 'offline' };
      }
      syncState = 'error';
      isOffline = false;
      statusMessage = (err && err.message) ? err.message : 'Sync failed';
      notifyStateChange();
      return { ok: false, action: 'error', error: statusMessage };
    }).then(function (result) {
      syncPromise = null;
      return result;
    }, function (err) {
      syncPromise = null;
      throw err;
    });

    return syncPromise;
  }

  function signIn(email, password) {
    var cleanEmail = typeof email === 'string' ? email.trim() : '';
    if (!cleanEmail || !password) {
      return Promise.reject(new Error('Enter both email and password.'));
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return Promise.reject(new Error('You are offline. Connect to the internet to sign in.'));
    }

    return fetch(SUPABASE_URL + '/auth/v1/token?grant_type=password', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: SUPABASE_ANON_KEY
      },
      body: JSON.stringify({ email: cleanEmail, password: password })
    }).catch(function (err) {
      if (isNetworkOfflineError(err)) {
        throw new Error('Could not reach server. Check your connection.');
      }
      throw err;
    }).then(function (resp) {
      return resp.json().catch(function () { return {}; }).then(function (payload) {
        if (!resp.ok) {
          throw new Error(payload.error_description || payload.msg || 'Invalid email or password.');
        }
        var normalized = normalizeSessionPayload(payload);
        persistSession(normalized);
        isOffline = false;
        syncState = 'syncing';
        statusMessage = 'Signed in — syncing...';
        lastFocusSyncAt = Date.now();
        notifyStateChange();
        return syncNow();
      });
    });
  }

  function signOut() {
    if (pushTimer) {
      clearTimeout(pushTimer);
      pushTimer = null;
    }
    var currentToken = session && session.access_token;
    persistSession(null);
    persistMeta({ lastSyncedAt: '', pendingPush: false, lastPushedHash: '' });
    syncState = 'local';
    isOffline = false;
    statusMessage = '';
    notifyStateChange();

    if (currentToken) {
      fetch(SUPABASE_URL + '/auth/v1/logout', {
        method: 'POST',
        headers: {
          apikey: SUPABASE_ANON_KEY,
          Authorization: 'Bearer ' + currentToken
        }
      }).catch(function () {});
    }
    return Promise.resolve();
  }

  function markLocalDirty() {
    var now = Date.now();
    persistMeta({ localUpdatedAt: now, pendingPush: true });
    if (!session || !session.user) return;
    if (pushTimer) clearTimeout(pushTimer);
    pushTimer = setTimeout(function () {
      pushTimer = null;
      syncNow();
    }, PUSH_DEBOUNCE_MS);
  }

  function flushPushNow() {
    if (!session || !session.user) return;
    if (!meta.pendingPush && !pushTimer) return;
    if (pushTimer) {
      clearTimeout(pushTimer);
      pushTimer = null;
    }
    return syncNow({ keepalive: true });
  }

  function syncOnFocus() {
    if (!session || !session.user) return;
    var now = Date.now();
    if (now - lastFocusSyncAt < FOCUS_SYNC_COOLDOWN_MS) return;
    lastFocusSyncAt = now;
    return syncNow();
  }

  function syncOnOnline() {
    if (!session || !session.user) return;
    if (isOffline || meta.pendingPush) {
      lastFocusSyncAt = Date.now();
      return syncNow();
    }
    return syncOnFocus();
  }

  function configure(nextHooks) {
    hooks = Object.assign({}, hooks, nextHooks || {});
  }

  function init(nextHooks) {
    if (nextHooks) configure(nextHooks);
    loadMetaAndSession();
    initialized = true;
    bindStorageSync();
    notifyStateChange();
    if (session && session.user) {
      lastFocusSyncAt = Date.now();
      return syncNow();
    }
    return Promise.resolve({ ok: true, action: 'signed_out' });
  }

  global.GymSync = {
    configure: configure,
    init: init,
    signIn: signIn,
    signOut: signOut,
    syncNow: syncNow,
    syncOnFocus: syncOnFocus,
    syncOnOnline: syncOnOnline,
    markLocalDirty: markLocalDirty,
    flushPushNow: flushPushNow,
    getStatus: getStatus
  };
})(window);
