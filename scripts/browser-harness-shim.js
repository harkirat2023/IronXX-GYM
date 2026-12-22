/* Local-only Firebase compat shim for the IRONX browser harness. */
(function () {
  'use strict';

  var TOKEN = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJvd25lciI6dHJ1ZSwidWlkIjoib3duZXItaGFybmVzcyJ9.aGFybmVzcy1zaWduYXR1cmU';

  function call(payload) {
    return fetch('/__harness/firestore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).then(function (res) {
      return res.json().then(function (data) {
        if (!res.ok) {
          var err = new Error((data && data.error) || 'Harness Firestore error.');
          err.code = 'unavailable';
          throw err;
        }
        return data;
      });
    });
  }

  function makeDocSnapshot(id, data) {
    var exists = data !== null && data !== undefined;
    return { id: id, exists: exists, data: function () { return exists ? data : undefined; } };
  }

  function makeQuerySnapshot(docs) {
    return { docs: docs, empty: docs.length === 0, size: docs.length };
  }

  function makeDocRef(collectionName, id) {
    return {
      id: id,
      path: collectionName + '/' + id,
      get: function () {
        return call({ op: 'get', collection: collectionName, id: id }).then(function (data) {
          return makeDocSnapshot(id, data.exists ? data.data : null);
        });
      },
      set: function (data, options) {
        return call({ op: 'set', collection: collectionName, id: id, data: data || {}, merge: Boolean(options && options.merge) }).then(function () { return undefined; });
      },
      update: function (data) {
        return call({ op: 'update', collection: collectionName, id: id, data: data || {} }).then(function () { return undefined; });
      },
      delete: function () {
        return call({ op: 'delete', collection: collectionName, id: id }).then(function () { return undefined; });
      },
    };
  }

  function makeQuery(state) {
    var query = {
      collectionName: state.collection,
      where: function (field, op, value) {
        return makeQuery(Object.assign({}, state, { filters: state.filters.concat([[field, op, value]]) }));
      },
      orderBy: function (field, direction) {
        return makeQuery(Object.assign({}, state, { orderBy: state.orderBy.concat([{ field: field, direction: direction === 'desc' ? 'desc' : 'asc' }]) }));
      },
      limit: function (n) {
        return makeQuery(Object.assign({}, state, { limit: n }));
      },
      startAt: function (value) {
        return makeQuery(Object.assign({}, state, { startAt: value }));
      },
      endAt: function (value) {
        return makeQuery(Object.assign({}, state, { endAt: value }));
      },
      get: function () {
        return call({ op: 'query', query: {
          collection: state.collection,
          filters: state.filters,
          orderBy: state.orderBy,
          limit: state.limit,
          startAt: state.startAt,
          endAt: state.endAt,
        } }).then(function (result) {
          return makeQuerySnapshot((result.docs || []).map(function (doc) { return makeDocSnapshot(doc.id, doc.data); }));
        });
      },
      doc: function (id) {
        var resolvedId = id === undefined ? 'auto_' + state.collection + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8) : String(id);
        return makeDocRef(state.collection, resolvedId);
      },
      add: function (data) {
        return call({ op: 'add', collection: state.collection, data: data || {} }).then(function (result) {
          return makeDocRef(state.collection, result.id);
        });
      },
    };
    return query;
  }

  function firestore() {
    return {
      collection: function (name) {
        return makeQuery({ collection: String(name), filters: [], orderBy: [], limit: null, startAt: null, endAt: null });
      },
    };
  }

  var ownerUser = {
    uid: 'owner-harness',
    email: 'owner@ironx.local',
    displayName: 'Owner',
    getIdToken: function () { return Promise.resolve(TOKEN); },
    getIdTokenResult: function () { return Promise.resolve({ token: TOKEN, claims: { owner: true, uid: 'owner-harness' } }); },
  };

  var authInstance = {
    currentUser: ownerUser,
    onAuthStateChanged: function (cb) {
      Promise.resolve().then(function () { cb(ownerUser); });
      return function () {};
    },
    signOut: function () {
      authInstance.currentUser = null;
      return Promise.resolve();
    },
  };

  window.firebase = {
    initializeApp: function () { return { name: '[DEFAULT]' }; },
    auth: function () { return authInstance; },
    firestore: function () { return firestore(); },
  };
})();
