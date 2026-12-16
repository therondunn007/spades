// Vercel serverless function: send a "the host started the game" push
// notification to the other players seated at a Spades table.
// Called by the host's client right after they start the game from the
// lobby (mpHostStart). Mirrors api/notify.js (join notifications) and
// api/queue-notify.js (seat-open notifications).
// The Firebase service account JSON lives in the FIREBASE_SERVICE_ACCOUNT
// environment variable (set in the Vercel dashboard). It is never committed
// to the repo, and the key value never appears in logs or responses.
const admin = require('firebase-admin');

let app = null;
function getApp() {
  if (app) return app;
  if (!process.env.FIREBASE_SERVICE_ACCOUNT) {
    throw new Error('FIREBASE_SERVICE_ACCOUNT not configured');
  }
  const sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
  app = admin.initializeApp({
    credential: admin.credential.cert(sa),
    databaseURL: 'https://spades-multiplayer-65d6c-default-rtdb.firebaseio.com',
  });
  return app;
}

// players node shape: rooms/{code}/players/{seat} = {uid, name, ...}
// Be tolerant: also accept a uid-keyed map.
function seatedUids(roomData) {
  const players = roomData.players || {};
  const uids = [];
  for (const key of Object.keys(players)) {
    const p = players[key];
    if (p && typeof p === 'object' && typeof p.uid === 'string') uids.push(p.uid);
    else if (p && typeof p === 'object' && typeof p.name === 'string') uids.push(key);
    else if (typeof p === 'string') uids.push(p);
  }
  return uids;
}


// Collect pushTokens/{uid} entries as token -> [db paths], so identical
// tokens are sent once and every copy of a dead token can be pruned.
function collectTokens(val, uid, byToken) {
  const add = (token, key) => {
    if (typeof token !== 'string' || !token) return;
    if (!byToken.has(token)) byToken.set(token, []);
    byToken.get(token).push('pushTokens/' + uid + (key ? '/' + key : ''));
  };
  if (typeof val === 'string') add(val, null);
  else if (val && typeof val === 'object') {
    for (const k of Object.keys(val)) {
      const t = val[k];
      if (typeof t === 'string') add(t, k);
      else if (t && typeof t.token === 'string') add(t.token, k);
    }
  }
}

// Prune tokens FCM says are dead; surface the first failure code instead
// of a bare failed count, so a broken send is diagnosable from the
// response / Vercel logs rather than silent.
async function reportResult(db, result, byToken, tokens, label) {
  const dead = [];
  let firstErr = null;
  (result.responses || []).forEach((r, i) => {
    if (r.success || !r.error) return;
    if (!firstErr) firstErr = r.error;
    if (r.error.code === 'messaging/registration-token-not-registered' ||
        r.error.code === 'messaging/invalid-registration-token') {
      for (const path of byToken.get(tokens[i]) || []) dead.push(path);
    }
  });
  for (const path of dead) await db.ref(path).remove().catch(() => {});
  if (result.failureCount) {
    console.error(label + ' push failures: ' + result.failureCount + '/' + tokens.length +
      (firstErr ? ' first=' + (firstErr.code || firstErr.message || 'unknown') : '') +
      ' pruned=' + dead.length);
  }
  return { sent: result.successCount, failed: result.failureCount, tokens: tokens.length,
    pruned: dead.length,
    ...(firstErr ? { reason: firstErr.code || 'send error' } : {}) };
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  try {
    const body = req.body || {};
    const room = body.room;
    const hostUid = body.hostUid;
    const hostName = body.hostName;
    if (!room || !hostUid) return res.status(400).json({ error: 'room and hostUid required' });

    const db = getApp().database();
    const roomSnap = await db.ref('rooms/' + room).get();
    if (!roomSnap.exists()) return res.status(404).json({ error: 'no such room' });
    const roomData = roomSnap.val();

    // Only the room's actual host may trigger this, or nobody can spam
    // notifications at strangers by guessing room codes.
    const host = roomData.meta && roomData.meta.hostUid;
    if (host !== hostUid) return res.status(403).json({ error: 'caller is not the host of this table' });

    const code = (roomData.meta && roomData.meta.code) || room;
    const url = 'https://spades-kappa.vercel.app/?room=' + code;
    const name = String(hostName || 'The host').slice(0, 40);

    const byToken = new Map();
    for (const uid of seatedUids(roomData)) {
      if (uid === hostUid) continue;
      const tokSnap = await db.ref('pushTokens/' + uid).get();
      if (tokSnap.exists()) collectTokens(tokSnap.val(), uid, byToken);
    }
    const tokens = [...byToken.keys()];
    if (!tokens.length) return res.status(200).json({ sent: 0, failed: 0, tokens: 0, reason: 'no tokens for other players' });

    const result = await admin.messaging().sendEachForMulticast({
      tokens,
      // Data-only on purpose: a notification payload is auto-displayed by
      // FCM in the background AND shown again by firebase-messaging-sw.js,
      // which buzzed players twice for one event. Title/body ride in data;
      // the service worker shows the single notification.
      data: { title: name + ' started the game', body: 'Tap to jump in.', room: code, url: url, type: 'start', hostName: name, tag: 'spades-game-start' },
    });
    return res.status(200).json(await reportResult(db, result, byToken, tokens, 'game-start'));
  } catch (e) {
    console.error('game-start error', e && e.message ? e.message : e);
    return res.status(500).json({ error: 'game-start failed: ' + ((e && (e.code || e.message)) || 'unknown') });
  }
};
