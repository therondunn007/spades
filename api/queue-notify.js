// Vercel serverless function: send a "a seat opened up" push notification
// to the first person waiting in a Spades table's join queue.
// Called fire-and-forget by the driving host's client right after it writes
// a queueHold for that person. The Firebase service account JSON lives in
// the FIREBASE_SERVICE_ACCOUNT environment variable (set in the Vercel
// dashboard). It is never committed to the repo, and the key value never
// appears in logs or responses.
//
// Queue shape: rooms/{code}/queue/{uid} = {name, ts} (first in line = lowest
// ts, uid tiebreak). Hold shape: rooms/{code}/queueHold = {uid, seat, until}.
// Tokens shape: pushTokens/{uid}/{pushKey} = {token, at}.
// Expected no-send cases are HTTP 200 JSON; real failures are 500 with
// the error code/message so they are visible in logs, not silent.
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

// Count human seats currently held. players node: rooms/{code}/players/{seat}
// = {uid, name, ...}; be tolerant of a uid-keyed map too.
function playersCount(roomData) {
  const players = roomData.players || {};
  return Object.keys(players).length;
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
    const uid = body.uid;
    if (!room || !uid) return res.status(200).json({ sent: 0, reason: 'bad-request' });

    const db = getApp().database();
    const roomSnap = await db.ref('rooms/' + room).get();
    if (!roomSnap.exists()) return res.status(200).json({ sent: 0, reason: 'no-room' });
    const roomData = roomSnap.val();
    if (!roomData.meta) return res.status(200).json({ sent: 0, reason: 'no-room' });

    // The person being notified must actually be first in the queue.
    const queue = roomData.queue || {};
    const entries = Object.keys(queue)
      .map((k) => ({ uid: k, ts: (queue[k] && queue[k].ts) || 0 }))
      .sort((a, b) => (a.ts - b.ts) || (a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0));
    if (!entries.length || entries[0].uid !== uid) {
      return res.status(200).json({ sent: 0, reason: 'not-first' });
    }

    // And a seat must genuinely be open/held for them: either the hold names
    // them and is still live, or a seat is actually free.
    const hold = roomData.queueHold || null;
    const tableSize = Number(roomData.meta.count) || 0;
    const heldSeatFree = hold && hold.seat != null &&
      !(roomData.players && roomData.players[String(hold.seat)]);
    const holdLive = hold && hold.uid === uid && Number(hold.until) > Date.now();
    const seatOpen = tableSize > 0 && playersCount(roomData) < tableSize && heldSeatFree;
    if (!holdLive && !seatOpen) {
      return res.status(200).json({ sent: 0, reason: 'no-seat' });
    }

    const code = roomData.meta.code || room;
    const url = 'https://spades-kappa.vercel.app/?room=' + code;

    const byToken = new Map();
    const tokSnap = await db.ref('pushTokens/' + uid).get();
    if (tokSnap.exists()) collectTokens(tokSnap.val(), uid, byToken);
    const tokens = [...byToken.keys()];
    if (!tokens.length) return res.status(200).json({ sent: 0, failed: 0, tokens: 0, reason: 'no-tokens' });

    const result = await admin.messaging().sendEachForMulticast({
      tokens,
      // Data-only on purpose: a notification payload is auto-displayed by
      // FCM in the background AND shown again by firebase-messaging-sw.js,
      // which buzzed players twice for one event. Title/body ride in data;
      // the service worker shows the single notification.
      data: { title: 'A seat opened at your table', body: 'Tap to take your seat.', room: code, url, type: 'queue', tag: 'spades-queue' },
    });
    return res.status(200).json(await reportResult(db, result, byToken, tokens, 'queue-notify'));
  } catch (e) {
    console.error('queue-notify error', e && e.message ? e.message : e);
    return res.status(500).json({ error: 'queue-notify failed: ' + ((e && (e.code || e.message)) || 'unknown') });
  }
};
