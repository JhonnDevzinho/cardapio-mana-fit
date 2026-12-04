
// Funções compartilhadas das rotas de pagamento (Vercel Serverless Functions).

const admin = require('firebase-admin');

const bad = (m) => Object.assign(new Error(m), { status: 400 });

const FEE = Number(process.env.DELIVERY_FEE || 6);

// Inicialização do Firebase
function db() {
  if (!admin.apps.length) {
    const serviceAccount = JSON.parse(
      process.env.FIREBASE_SERVICE_ACCOUNT
    );

    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
      databaseURL: process.env.FIREBASE_DATABASE_URL,
    });
  }

  return admin.database();
}

// Comunicação com a API do Mercado Pago
async function mp(path, opt = {}) {
  const r = await fetch('https://api.mercadopago.com' + path, {
    ...opt,
    headers: {
      Authorization: 'Bearer ' + process.env.MP_ACCESS_TOKEN,
      'Content-Type': 'application/json',
      ...(opt.headers || {}),
    },
  });

  const j = await r.json().catch(() => ({}));

  if (!r.ok) {
    console.error('MP status:', r.status);
    console.error('MP request-id:', r.headers.get('x-request-id'));
    console.error('MP resposta:', JSON.stringify(j));

    throw Object.assign(
      new Error(j.message || 'Erro no Mercado Pago'),
      {
        status: r.status,
        body: j,
      }
    );
  }

  return j;
}

// URL base do site
const base = () => {
  const configured = process.env.SITE_URL || (process.env.VERCEL_URL ? 'https://' + process.env.VERCEL_URL : '');
  if (!configured) throw Object.assign(new Error('Configure SITE_URL ou VERCEL_URL'), { status: 503 });
  let url;
  try { url = new URL(configured); }
  catch (_) { throw Object.assign(new Error('SITE_URL inválida'), { status: 503 }); }
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw Object.assign(new Error('SITE_URL inválida'), { status: 503 });
  }
  return url.origin;
};

// Busca os dados de um pedido no Firebase
async function clientUid(req) {
  const match = String(req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
  if (!match) throw Object.assign(new Error('Autenticação necessária'), { status: 401 });

  try {
    const decoded = await admin.auth().verifyIdToken(match[1]);
    return decoded.uid;
  } catch (_) {
    throw Object.assign(new Error('Sessão inválida ou expirada'), { status: 401 });
  }
}

// Busca o pedido somente para o cliente autenticado que o criou.
async function loadOrder(id, req) {
  if (!/^[a-z0-9]{10}$/.test(String(id))) {
    throw bad('Pedido inválido');
  }

  const d = db();
  const uid = await clientUid(req);

  const [o, m] = await Promise.all([
    d.ref('orders/' + id).once('value'),
    d.ref('config/products').once('value'),
  ]);

  const order = o.val();

  if (!order) throw bad('Pedido não encontrado');
  if (order.ownerUid !== uid) {
    throw Object.assign(new Error('Acesso restrito a este pedido'), { status: 403 });
  }

  if (order.cancelled) {
    throw bad('Pedido cancelado');
  }

  return {
    order,
    products: m.val() || [],
  };
}

// Recalcula o valor do pedido usando os preços salvos no Firebase
function amount(order, products) {
  const list = Array.isArray(products) ? products : Object.values(products || {});
  const by = {};
  for (const product of list) {
    if (product && product.id) by[product.id] = product;
  }

  const items = Array.isArray(order.items) ? order.items : Object.values(order.items || {});
  if (!items.length || items.length > 50) throw bad('Itens inválidos');
  if (!['entrega', 'retirada'].includes(order.mode)) throw bad('Modo inválido');

  let cents = 0;
  for (const item of items) {
    if (!item || typeof item !== 'object') throw bad('Item inválido');
    const product = by[item.pid];
    if (!product) throw bad('Item inválido');

    const quantity = Number(item.q);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 99) {
      throw bad('Quantidade inválida');
    }

    let unit;
    if (Array.isArray(product.optionGroups) && product.optionGroups.length) {
      const selected = item.groupSel || {};
      if (typeof selected !== 'object' || Array.isArray(selected)) throw bad('Opções inválidas');
      if (Object.keys(selected).some(key => !/^(0|[1-9]\d*)$/.test(key) || Number(key) >= product.optionGroups.length)) {
        throw bad('Opções inválidas');
      }

      const basePrice = Number(product.price || 0);
      if (!Number.isFinite(basePrice) || basePrice < 0) throw bad('Preço inválido');
      unit = Math.round(basePrice * 100);

      for (let index = 0; index < product.optionGroups.length; index++) {
        const group = product.optionGroups[index];
        const hasChoice = Object.prototype.hasOwnProperty.call(selected, index);
        if (!hasChoice) {
          if (group.required) throw bad('Escolha uma opção');
          continue;
        }

        const choice = Number(selected[index]);
        if (!Number.isInteger(choice) || choice < 0 || !Array.isArray(group.options) || choice >= group.options.length) {
          throw bad('Opção inválida');
        }
        const option = group.options[choice];
        const optionPrice = Number(option && option.p);
        if (!option || option.so || !Number.isFinite(optionPrice) || optionPrice < 0) {
          throw bad('Opção indisponível');
        }
        unit += Math.round(optionPrice * 100);
      }
    } else if (product.opts && Object.keys(product.opts).length) {
      const selected = item.sel || {};
      if (typeof selected !== 'object' || Array.isArray(selected)) throw bad('Opções inválidas');
      const singleChoice = product.singleChoice === true;
      if (singleChoice) {
        const basePrice = Number(product.price || 0);
        if (!Number.isFinite(basePrice) || basePrice < 0) throw bad('Preço inválido');
        unit = Math.round(basePrice * 100);
      } else {
        unit = 0;
      }

      let selectedCount = 0;
      for (const key of Object.keys(selected)) {
        const count = Number(selected[key]);
        if (!Number.isInteger(count) || count < 0 || (singleChoice && count > 1)) {
          throw bad('Opção inválida');
        }
        if (!count) continue;

        const option = product.opts[key];
        const optionPrice = Number(option && option.p);
        if (!option || option.so || !Number.isFinite(optionPrice) || optionPrice < 0) {
          throw bad('Opção inválida');
        }
        selectedCount += count;
        unit += Math.round(optionPrice * 100) * count;
      }

      if (singleChoice ? selectedCount !== 1 : selectedCount < 1) {
        throw bad('Escolha uma opção');
      }
    } else {
      const price = Number(product.price);
      if (!Number.isFinite(price) || price < 0) throw bad('Preço inválido');
      unit = Math.round(price * 100);
    }

    cents += unit * quantity;
    if (!Number.isSafeInteger(cents)) throw bad('Valor inválido');
  }

  const fee = order.mode === 'retirada' ? 0 : Number(FEE);
  if (!Number.isFinite(fee) || fee < 0) throw bad('Taxa inválida');
  return (cents + Math.round(fee * 100)) / 100;
}

function fail(res, e) {
  console.error(
    e && (e.body || e.stack || e.message)
  );

  res
    .status(e && e.status && e.status < 500 ? e.status : 500)
    .json({
      error: e.message || 'Erro',
    });
}

// Exportação das funções compartilhadas
module.exports = {
  db,
  mp,
  base,
  bad,
  loadOrder,
  clientUid,
  amount,
  fail,
};
