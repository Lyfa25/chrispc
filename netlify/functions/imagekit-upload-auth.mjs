// Gives a signed-in admin a short-lived permission to upload one photo to ImageKit.
import crypto from 'node:crypto';
import { initializeApp, cert, getApps } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';

const reply = (statusCode, data) => ({ statusCode, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, body: JSON.stringify(data) });

export const handler = async event => {
  if (event.httpMethod !== 'GET') return reply(405, { error: 'GET only' });
  const idToken = (event.headers.authorization || '').replace(/^Bearer /, '');
  if (!idToken) return reply(401, { error: 'Sign in first.' });
  try {
    if (!getApps().length) initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_ADMIN_SERVICE_ACCOUNT_JSON)) });
    const { uid } = await getAuth().verifyIdToken(idToken);
    const user = (await getFirestore().doc(`users/${uid}`).get()).data();
    if (user?.role !== 'admin') return reply(403, { error: 'Admin only.' });
    const token = crypto.randomUUID();
    const expire = Math.floor(Date.now() / 1000) + 600;
    const signature = crypto.createHmac('sha1', process.env.IMAGEKIT_PRIVATE_KEY).update(token + expire).digest('hex');
    return reply(200, { token, expire, signature });
  } catch (error) {
    console.error(error);
    return reply(500, { error: 'Upload permission failed. Check the Netlify keys.' });
  }
};
