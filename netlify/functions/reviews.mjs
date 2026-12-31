// Reviews: only delivered orders can review, and nothing shows until the admin approves.
import { getApps, initializeApp, cert } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import { notifyAdmin } from './push.mjs';

const db = () => {
  if (!getApps().length) initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_ADMIN_SERVICE_ACCOUNT_JSON)) });
  return getFirestore();
};
const reply = (statusCode, data) => ({ statusCode, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, body: JSON.stringify(data) });
const digits = v => String(v || '').replace(/\D/g, '').slice(-9);
const short = name => { const [a, b] = String(name || 'Customer').trim().split(/\s+/); return b ? `${a} ${b[0]}.` : a; };

export const handler = async event => {
  try {
    const reviews = db().collection('reviews');
    const token = (event.headers.authorization || '').replace(/^Bearer /, '');
    let admin = false;
    if (token) {
      const { uid } = await getAuth().verifyIdToken(token);
      admin = (await db().doc(`users/${uid}`).get()).data()?.role === 'admin';
      if (!admin) return reply(403, { error: 'Admin only.' });
    }
    if (event.httpMethod === 'GET') {
      const found = await (admin ? reviews : reviews.where('status', '==', 'Approved')).get();
      return reply(200, { reviews: found.docs.map(d => { const { orderId, ...r } = d.data(); return { ...r, id: admin ? d.id : undefined }; }).sort((a, b) => b.at - a.at) });
    }
    const b = JSON.parse(event.body);
    if (admin) {
      await reviews.doc(String(b.id)).update({ status: b.action === 'approve' ? 'Approved' : 'Rejected' });
      return reply(200, { ok: true });
    }
    const orderId = String(b.orderId || '').trim();
    const order = /^[A-Za-z0-9_-]{6,60}$/.test(orderId) ? (await db().doc(`orders/${orderId}`).get()).data() : null;
    if (!order || digits(b.phone).length < 9 || digits(order.phone) !== digits(b.phone)) return reply(404, { error: 'No order matches that Order ID and phone number.' });
    if (!order.delivered) return reply(400, { error: 'You can review after your order is delivered.' });
    const items = order.items || [];
    if (b.action === 'check') return reply(200, { items: items.map(x => x.productName) });
    const item = items[Number(b.item)], stars = Number(b.stars);
    if (!item || !Number.isInteger(stars) || stars < 1 || stars > 5) return reply(400, { error: 'Choose an item and 1 to 5 stars.' });
    const ref = reviews.doc(`${orderId}_${Number(b.item)}`);
    await db().runTransaction(async t => {
      if ((await t.get(ref)).exists) throw Object.assign(new Error('You have already reviewed this item.'), { shown: true });
      t.set(ref, { orderId, productId: String(item.productId || ''), product: item.productName, name: short(order.customerName), agentCode: order.agentCode || '',
        stars, comment: String(b.comment || '').trim().slice(0, 300), status: 'Pending', at: Date.now() });
    });
    await notifyAdmin({ title: `New ${stars}-star review`, body: item.productName }).catch(e => console.error(e));
    return reply(200, { ok: true });
  } catch (error) {
    console.error(error);
    return reply(error.shown ? 400 : 500, { error: error.shown ? error.message : 'Reviews are not available right now.' });
  }
};
