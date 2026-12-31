// A customer sees one order only when both the Order ID and the phone number match.
import { getApps, initializeApp, cert } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

const reply = (statusCode, data) => ({ statusCode, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, body: JSON.stringify(data) });

export const handler = async event => {
  if (event.httpMethod !== 'POST') return reply(405, { error: 'POST only' });
  try {
    if (!getApps().length) initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_ADMIN_SERVICE_ACCOUNT_JSON)) });
    const { orderId, phone } = JSON.parse(event.body);
    const digits = v => String(v || '').replace(/\D/g, '').slice(-9);
    const id = String(orderId || '').trim();
    const order = /^[A-Za-z0-9_-]{6,60}$/.test(id) ? (await getFirestore().doc(`orders/${id}`).get()).data() : null;
    if (!order || digits(phone).length < 9 || digits(order.phone) !== digits(phone)) return reply(404, { error: 'No order matches that Order ID and phone number.' });
    const stage = order.delivered ? 'Delivered' : order.status === 'Cancelled' ? 'Cancelled' : order.paymentStatus !== 'Paid' ? 'Waiting for payment' : order.status && order.status !== 'Pending' ? order.status : 'Paid, being prepared';
    return reply(200, { stage, items: (order.items || []).map(x => `${x.productName} x${x.quantity}`), amount: order.amount });
  } catch (error) {
    console.error(error);
    return reply(500, { error: 'Tracking is not available right now.' });
  }
};
