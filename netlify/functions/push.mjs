import webpush from 'web-push';
import { initializeApp, cert, getApps } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';

const db = () => {
  if (!getApps().length) initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_ADMIN_SERVICE_ACCOUNT_JSON)) });
  return getFirestore();
};
const reply = (statusCode, data) => ({ statusCode, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, body: JSON.stringify(data) });

// Keys are created once and kept in a collection no browser can read
async function keys() {
  const ref = db().doc('private/vapid');
  return db().runTransaction(async t => {
    const saved = (await t.get(ref)).data();
    if (saved) return saved;
    const fresh = webpush.generateVAPIDKeys();
    t.set(ref, fresh);
    return fresh;
  });
}

export async function notifyAdmin(message) {
  const { publicKey, privateKey } = await keys();
  webpush.setVapidDetails('https://chrispc.netlify.app', publicKey, privateKey);
  const devices = (await db().doc('private/push').get()).data() || {};
  const results = await Promise.allSettled(Object.values(devices).map(d => webpush.sendNotification(d, JSON.stringify(message), { timeout: 4000, urgency: 'high' })));
  results.forEach(r => r.status === 'rejected' && console.error('Notification failed', r.reason?.statusCode));
}

export const handler = async event => {
  try {
    if (event.httpMethod === 'GET') return reply(200, { publicKey: (await keys()).publicKey });
    if (event.httpMethod !== 'POST') return reply(405, { error: 'Not allowed' });
    db();
    const { uid } = await getAuth().verifyIdToken((event.headers.authorization || '').replace(/^Bearer /, ''));
    if ((await db().doc(`users/${uid}`).get()).data()?.role !== 'admin') return reply(403, { error: 'Admin only.' });
    const sub = JSON.parse(event.body);
    if (!sub.endpoint?.startsWith('https://')) return reply(400, { error: 'Bad subscription.' });
    const id = Buffer.from(sub.endpoint).toString('base64url').slice(-60);
    await db().doc('private/push').set({ [id]: sub }, { merge: true });
    await notifyAdmin({ title: 'Order alerts are on', body: 'You will be notified when someone pays.' });
    return reply(200, { ok: true });
  } catch (error) {
    console.error(error);
    return reply(500, { error: 'Could not turn on alerts. Check the Netlify keys.' });
  }
};
