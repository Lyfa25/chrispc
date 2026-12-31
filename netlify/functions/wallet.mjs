// Agent wallet and withdrawals. Money is calculated and sent only here, never in the browser.
import crypto from 'node:crypto';
import { getApps, initializeApp, cert } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { notifyAdmin } from './push.mjs';

const db = () => {
  if (!getApps().length) initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_ADMIN_SERVICE_ACCOUNT_JSON)) });
  return getFirestore();
};
const reply = (statusCode, data) => ({ statusCode, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, body: JSON.stringify(data) });
const round = n => Math.round(n * 100) / 100;
const list = snap => snap.docs.map(d => ({ ...d.data(), id: d.id }));

// Commission counts once the customer has paid; it can be withdrawn once the order is delivered.
export function summary(orders, withdrawals) {
  const paid = orders.filter(o => o.paymentStatus === 'Paid' && o.status !== 'Cancelled');
  const total = l => round(l.reduce((n, x) => n + Number(x.agentProfit ?? x.amount ?? 0), 0));
  const delivered = total(paid.filter(o => ['Delivered', 'Completed'].includes(o.status)));
  const earned = total(paid);
  const by = (...s) => round(withdrawals.filter(w => s.includes(w.status)).reduce((n, w) => n + w.amount, 0));
  return { earned, pending: round(earned - delivered), available: round(delivered - by('Pending', 'Processing', 'Paid')), withdrawn: by('Paid') };
}

export const handler = async event => {
  try {
    db();
    const { uid } = await getAuth().verifyIdToken((event.headers.authorization || '').replace(/^Bearer /, ''));
    const user = (await db().doc(`users/${uid}`).get()).data();
    const admin = user?.role === 'admin';
    if (!admin && !(user?.role === 'agent' && !user.blocked)) return reply(403, { error: 'Not allowed.' });
    const all = db().collection('withdrawals');
    const mine = all.where('uid', '==', uid);
    const orders = db().collection('orders').where('agentCode', '==', uid.slice(0, 8));
    const newest = l => l.sort((a, b) => b.at - a.at);
    if (event.httpMethod === 'GET') {
      if (admin) return reply(200, { withdrawals: newest(list(await all.get())) });
      const w = list(await mine.get());
      return reply(200, { ...summary(list(await orders.get()), w), withdrawals: newest(w) });
    }
    const b = JSON.parse(event.body);
    if (!admin && b.momo) {
      if (!/^0\d{9}$/.test(b.phone) || !['MTN', 'VOD', 'ATL'].includes(b.network)) return reply(400, { error: 'Enter a 10-digit MoMo number and network.' });
      await db().doc(`users/${uid}`).update({ momoPhone: b.phone, momoNetwork: b.network });
      return reply(200, { ok: true });
    }
    if (!admin) {
      const amount = round(Number(b.amount));
      if (!(amount >= 1) || !/^0\d{9}$/.test(b.phone) || !['MTN', 'VOD', 'ATL'].includes(b.network)) return reply(400, { error: 'Enter at least GH₵1, a 10-digit MoMo number and the network.' });
      // the lock document makes two requests at once wait for each other
      await db().runTransaction(async t => {
        const lock = db().doc(`walletLocks/${uid}`);
        await t.get(lock);
        const funds = summary(list(await t.get(orders)), list(await t.get(mine))).available;
        if (amount > funds) throw Object.assign(new Error(`You can withdraw up to GH₵${funds}.`), { shown: true });
        t.set(lock, { at: Date.now() });
        t.set(all.doc(crypto.randomUUID()), { uid, name: user.name || user.email, amount, phone: b.phone, network: b.network, status: 'Pending', at: Date.now() });
      });
      await notifyAdmin({ title: 'Withdrawal request', body: `${user.name || user.email}: GH₵${amount}` }).catch(e => console.error(e));
      return reply(200, { ok: true });
    }
    const ref = all.doc(String(b.id));
    // only a Pending request can be approved or rejected, and only once
    const w = await db().runTransaction(async t => {
      const data = (await t.get(ref)).data();
      if (data?.status !== 'Pending') throw Object.assign(new Error('This request was already handled.'), { shown: true });
      t.update(ref, { status: b.action === 'approve' ? 'Paid' : 'Rejected', handledAt: FieldValue.serverTimestamp() });
      return data;
    });
    // no money is sent here: the admin pays by MoMo and records it
    return reply(200, { status: b.action === 'approve' ? 'Paid' : 'Rejected' });
  } catch (error) {
    console.error(error);
    return reply(error.shown ? 400 : 500, { error: error.shown ? error.message : 'Something went wrong. Please try again.' });
  }
};
