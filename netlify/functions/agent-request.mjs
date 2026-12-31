// Agent applications: anyone can send one; only the admin can list or remove them.
import { getApps, initializeApp, cert } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { notifyAdmin } from './push.mjs';

const db = () => {
  if (!getApps().length) initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_ADMIN_SERVICE_ACCOUNT_JSON)) });
  return getFirestore();
};
const reply = (statusCode, data) => ({ statusCode, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, body: JSON.stringify(data) });

export const handler = async event => {
  try {
    const list = db().collection('agentRequests');
    if (event.httpMethod === 'POST') {
      const b = JSON.parse(event.body), clean = (v, n) => String(v || '').trim().slice(0, n);
      const r = { name: clean(b.name, 80), email: clean(b.email, 120).toLowerCase(), phone: clean(b.phone, 20), location: clean(b.location, 120), reason: clean(b.reason, 500), momoPhone: clean(b.momoPhone, 10), momoNetwork: clean(b.momoNetwork, 3) };
      if (!/^0\d{9}$/.test(r.momoPhone) || !['MTN', 'VOD', 'ATL'].includes(r.momoNetwork)) return reply(400, { error: 'Enter your 10-digit MoMo number and choose the network.' });
      if (!r.name || !/^\S+@\S+\.\S+$/.test(r.email) || r.phone.length < 9 || !r.location) return reply(400, { error: 'Fill in your name, email, phone and location.' });
      const ref = list.doc(Buffer.from(r.email).toString('base64url'));
      if ((await ref.get()).exists) return reply(200, { ok: true });
      if ((await list.limit(200).get()).size >= 200) return reply(429, { error: 'Requests are full. Try again later.' });
      await ref.set({ ...r, createdAt: FieldValue.serverTimestamp() });
      await notifyAdmin({ title: 'New agent request', body: `${r.name} wants to be an agent.`, tag: ref.id }).catch(e => console.error(e));
      return reply(200, { ok: true });
    }
    const { uid } = await getAuth().verifyIdToken((event.headers.authorization || '').replace(/^Bearer /, ''));
    if ((await db().doc(`users/${uid}`).get()).data()?.role !== 'admin') return reply(403, { error: 'Admin only.' });
    if (event.httpMethod === 'DELETE') { await list.doc(String(JSON.parse(event.body).id)).delete(); return reply(200, { ok: true }); }
    const found = await list.limit(200).get();
    return reply(200, { requests: found.docs.map(d => { const x = d.data(); return { ...x, id: d.id, createdAt: x.createdAt?.toDate?.().toLocaleString('en-GB') || '' }; }) });
  } catch (error) {
    console.error(error);
    return reply(500, { error: 'Something went wrong. Please try again later.' });
  }
};
