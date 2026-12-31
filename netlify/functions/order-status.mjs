// Purchased and Delivered. Stock and money are only ever changed here.
import crypto from 'node:crypto';
import { getApps, initializeApp, cert } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { summary } from './wallet.mjs';
import { notifyAdmin } from './push.mjs';

const db = () => {
  if (!getApps().length) initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_ADMIN_SERVICE_ACCOUNT_JSON)) });
  return getFirestore();
};
const reply = (statusCode, data) => ({ statusCode, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
const fail = message => Object.assign(new Error(message), { shown: true });
const list = s => s.docs.map(d => ({ ...d.data(), id: d.id }));

// Takes the items out of stock (or puts them back) exactly once
export async function setPurchased(orderId, value, strict = false) {
  const ref = db().doc(`orders/${orderId}`);
  await db().runTransaction(async t => {
    const order = (await t.get(ref)).data();
    if (!order) throw fail('Order not found.');
    if (order.delivered) throw fail('This order is already delivered.');
    if (!!order.purchased === value) return;
    const products = list(await t.get(db().collection('products')));
    const taken = value ? {} : order.taken || {};
    if (value) for (const item of order.items || []) {
      const p = products.find(x => item.productId ? x.id === String(item.productId) : x.name === item.productName);
      if (strict && (!p || (p.stock !== undefined && Number(p.stock) < (taken[p.id] || 0) + Number(item.quantity)))) throw fail('Sorry, this item was just taken. Contact us on WhatsApp for your refund.');
      if (p) taken[p.id] = (taken[p.id] || 0) + Math.min(Number(item.quantity) || 0, Number(p.stock) || 0);
    }
    for (const [id, n] of Object.entries(taken)) {
      const p = products.find(x => x.id === id);
      if (p) t.update(db().doc(`products/${id}`), { stock: Math.max(0, (Number(p.stock) || 0) + (value ? -n : n)), delivered: false });
    }
    t.update(ref, { purchased: value, taken: value ? taken : {} });
  });
}

async function deliver(orderId) {
  const ref = db().doc(`orders/${orderId}`);
  const users = list(await db().collection('users').where('role', '==', 'agent').get());
  const id = crypto.createHash('sha256').update(orderId).digest('hex').slice(0, 32);
  const payout = await db().runTransaction(async t => {
    const order = (await t.get(ref)).data();
    if (!order) throw fail('Order not found.');
    if (order.delivered) throw fail('Already delivered.');
    if (order.paymentStatus !== 'Paid' || !order.purchased) throw fail('The order must be Paid and Purchased first.');
    const agent = order.agentCode && users.find(u => u.id.slice(0, 8) === order.agentCode);
    let pay = null, note = '';
    if (agent && Number(order.agentProfit) > 0) {
      const orders = list(await t.get(db().collection('orders').where('agentCode', '==', order.agentCode)))
        .map(o => o.id === orderId ? { ...o, status: 'Delivered' } : o);
      const done = list(await t.get(db().collection('withdrawals').where('uid', '==', agent.id)));
      // never more than is still owed, even if it was already withdrawn
      const amount = Math.min(Number(order.agentProfit), summary(orders, done).available);
      if (agent.blocked) note = 'The agent is blocked, so nothing was sent.';
      else if (!agent.momoPhone) note = 'The agent has not saved a MoMo number. The profit is in their wallet.';
      else if (amount <= 0) note = 'Nothing is owed (already paid or withdrawn).';
      else pay = { uid: agent.id, name: agent.name || agent.email, amount, phone: agent.momoPhone, network: agent.momoNetwork, status: 'Pending', at: Date.now() };
    }
    if (pay) t.set(db().doc(`withdrawals/${id}`), pay);
    for (const pid of Object.keys(order.taken || {})) t.set(db().doc(`products/${pid}`), { delivered: true }, { merge: true });
    t.update(ref, { delivered: true, status: 'Delivered', deliveredAt: FieldValue.serverTimestamp() });
    return { pay, note };
  });
  if (!payout.pay) return payout.note || 'Marked delivered.';
  const p = payout.pay;
  return `Marked delivered. Send GH₵${p.amount} to ${p.name} (${p.network} ${p.phone}), then tap I have paid under Withdrawals.`;
}

// The browser sends the price and agent profit, so work them out again from the database
async function expected(order) {
  const products = list(await db().collection('products').get());
  const store = order.agentCode ? (await db().doc(`agentStores/${order.agentCode}`).get()).data() : null;
  let goods = 0, profit = 0, short = false;
  for (const item of order.items || []) {
    const p = products.find(x => item.productId ? x.id === String(item.productId) : x.name === item.productName);
    const qty = Math.max(1, Math.floor(Number(item.quantity) || 1));
    if (!p) throw fail('A product in this order no longer exists. Check the order by hand.');
    if (p.stock !== undefined && Number(p.stock) < qty) short = true;
    const base = Number(p.salePrice && p.salePrice < p.price ? p.salePrice : p.price);
    const extra = Math.round(Math.min(Math.max((!store?.blocked && Number(store?.markups?.[p.id])) || 0, 0), base * 0.08) * 100) / 100;
    goods += (base + extra) * qty;
    profit += extra * qty;
  }
  const delivery = { accra: 150, kumasi: 50, outside: 150 }[order.deliveryZone] || 0;
  return { amount: Math.round((goods + delivery) * 100) / 100, profit: Math.round(profit * 100) / 100, short };
}

export const handler = async event => {
  try {
    db();
    const first = JSON.parse(event.body || '{}');
    if (first.action === 'placed') {
      const ref = db().doc(`orders/${String(first.orderId)}`);
      const order = (await ref.get()).data();
      // one alert per order
      if (order && !order.alerted) {
        await ref.update({ alerted: true });
        // hold the items now, so nobody else can buy them while the payment is checked
        let soldOut = '';
        try { await setPurchased(String(first.orderId), true, true); }
        catch (error) { if (!error.shown) throw error; soldOut = error.message; }
        await notifyAdmin({ title: soldOut ? `SOLD OUT order, refund GH₵${order.amount}?` : `New order: GH₵${order.amount}`, body: `${(order.items || []).map(x => x.productName).join(', ')}. Check your MoMo.`, tag: ref.id });
        if (soldOut) return reply(409, { error: soldOut });
      }
      return reply(200, { message: 'ok' });
    }
    const { uid } = await getAuth().verifyIdToken((event.headers.authorization || '').replace(/^Bearer /, ''));
    if ((await db().doc(`users/${uid}`).get()).data()?.role !== 'admin') return reply(403, { error: 'Admin only.' });
    const { orderId, action, value } = JSON.parse(event.body);
    if (action === 'delivered') return reply(200, { message: await deliver(String(orderId)) });
    if (action === 'paid') {
      const ref = db().doc(`orders/${String(orderId)}`);
      const order = (await ref.get()).data();
      if (!order) throw fail('Order not found.');
      const real = await expected(order);
      if (!value.force && !order.purchased && real.short) return reply(409, { error: 'Not enough stock left. Refund this customer, or confirm anyway.' });
      if (!value.force && Number(order.amount) < real.amount - 0.01) return reply(409, { error: `This order shows GH₵${order.amount}, but the price is GH₵${real.amount}. Check what you received.` });
      await ref.update({ paymentStatus: 'Paid', paidAt: FieldValue.serverTimestamp(), agentProfit: real.profit });
      await setPurchased(String(orderId), true);
      return reply(200, { message: 'Payment confirmed.' });
    }
    await setPurchased(String(orderId), !!value);
    return reply(200, { message: value ? 'Marked purchased.' : 'Purchased removed. No money was refunded.' });
  } catch (error) {
    console.error(error);
    return reply(error.shown ? 400 : 500, { error: error.shown ? error.message : 'Something went wrong. Please try again.' });
  }
};
