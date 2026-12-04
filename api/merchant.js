const admin = require('firebase-admin');
const { db, fail, amount } = require('./_lib');

function merchantOrder(id, order, products) {
  try {
    const total = amount(order, products);
    const list = Array.isArray(products) ? products : Object.values(products || {});
    const by = {};
    for (const product of list) {
      if (product && product.id) by[product.id] = product;
    }
    const sourceItems = Array.isArray(order.items) ? order.items : Object.values(order.items || {});
    const items = sourceItems.map(item => {
      const product = by[item.pid];
      let opts = [];
      if (Array.isArray(product.optionGroups) && product.optionGroups.length) {
        const selected = item.groupSel || {};
        opts = Object.keys(selected).map(key => {
          const group = product.optionGroups[Number(key)];
          const option = group && group.options && group.options[Number(selected[key])];
          return group && option ? group.name + ': ' + option.n : null;
        }).filter(Boolean);
      } else if (product.opts) {
        const selected = item.sel || {};
        opts = Object.keys(selected).flatMap(key => {
          const count = Number(selected[key]);
          const option = product.opts[key];
          return option && Number.isInteger(count) && count > 0 ? [count + 'x ' + option.n] : [];
        });
      }
      return { ...item, name: product.name, em: product.em || item.em, opts };
    });
    return { ...order, id, total, items };
  } catch (_) {
    return { ...order, id, total: 0, items: [], invalidOrder: true };
  }
}

async function verifyMerchant(req) {
  db(); // Inicializa o Firebase Admin antes da validação do token.
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!token) throw Object.assign(new Error('Autenticação necessária'), { status: 401 });
  const decoded = await admin.auth().verifyIdToken(token);
  if (decoded.email_verified !== true) throw Object.assign(new Error('Verifique o e-mail do lojista'), { status: 403 });
  const allowed = String(process.env.MERCHANT_EMAIL || '').trim().toLowerCase();
  if (!allowed) throw Object.assign(new Error('Configure MERCHANT_EMAIL na Vercel'), { status: 503 });
  if (!decoded.email || decoded.email.toLowerCase() !== allowed) {
    throw Object.assign(new Error('Acesso restrito ao lojista'), { status: 403 });
  }
}

module.exports = async (req, res) => {
  try {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Método não permitido' });
    await verifyMerchant(req);
    const { action, orderId, st, config } = req.body || {};
    const database = db();

    if (action === 'orders') {
      const [snapshot, productsSnapshot] = await Promise.all([
        database.ref('orders').orderByChild('at').limitToLast(60).once('value'),
        database.ref('config/products').once('value'),
      ]);
      const products = productsSnapshot.val() || [];
      const orders = Object.entries(snapshot.val() || {})
        .map(([id, order]) => merchantOrder(id, order, products))
        .sort((a, b) => b.at - a.at);
      return res.status(200).json({ orders });
    }

    if (action === 'config') {
      if (!config || !Array.isArray(config.products) || !Array.isArray(config.cats)) {
        return res.status(400).json({ error: 'Cardápio inválido' });
      }
      await database.ref('config').set(config);
      return res.status(200).json({ ok: true });
    }

    if (!/^[a-z0-9]{10}$/.test(String(orderId || ''))) {
      return res.status(400).json({ error: 'Pedido inválido' });
    }
    const ref = database.ref('orders/' + orderId);
    const snapshot = await ref.once('value');
    const order = snapshot.val();
    if (!order) return res.status(404).json({ error: 'Pedido não encontrado' });

    let total;
    if (action === 'status' || action === 'paid') {
      try {
        const products = (await database.ref('config/products').once('value')).val() || [];
        total = amount(order, products);
      } catch (_) {
        return res.status(400).json({ error: 'Pedido inválido' });
      }
    }

    if (action === 'status') {
      const next = Number(st);
      const max = order.mode === 'entrega' ? 2 : 3;
      if (!Number.isInteger(next) || next !== Number(order.st) + 1 || next > max) {
        return res.status(400).json({ error: 'Atualização de status inválida' });
      }
      await ref.update({ st: next, total });
      return res.status(200).json({ ok: true, st: next });
    }

    if (action === 'paid') {
      await ref.update({ paid: 1, paidAt: Date.now(), total });
      return res.status(200).json({ ok: true });
    }

    return res.status(400).json({ error: 'Ação inválida' });
  } catch (error) {
    return fail(res, error);
  }
};
