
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
  const list = Array.isArray(products)
    ? products
    : Object.values(products || {});

  const by = {};

  list.forEach((p) => {
    if (p) by[p.id] = p;
  });

  let cents = 0;

  const items = Array.isArray(order.items)
    ? order.items
    : Object.values(order.items || {});

  if (!items.length) {
    throw bad('Pedido sem itens');
  }

  for (const it of items) {
    const p = by[it.pid];

    if (!p) {
      throw bad('Item inválido');
    }

    const q = Math.max(
      1,
      Math.min(99, parseInt(it.q) || 1)
    );

    let unit;

    if (p.opts && Object.keys(p.opts).length) {
      const sel = it.sel || {};
      const singleChoice = p.singleChoice === true;
      unit = singleChoice ? Math.round(Number(p.price) * 100) : 0;

      if (singleChoice && Object.values(sel).reduce((sum, value) => sum + (parseInt(value) || 0), 0) !== 1) {
        throw bad('Escolha uma opção');
      }

      for (const k of Object.keys(sel)) {
        const n = parseInt(sel[k]) || 0;

        if (n < 0 || (singleChoice && n > 1)) {
          throw bad('Opção inválida');
        }

        if (!n) continue;

        const op = p.opts[k];

        if (!op) {
          throw bad('Opção inválida');
        }

        unit += Math.round(Number(op.p) * 100) * n;
      }

      if (!unit) {
        throw bad('Item sem opção escolhida');
      }
    } else {
      unit = Math.round(Number(p.price) * 100);
    }

    cents += unit * q;
  }

  const fee = order.mode === 'retirada' ? 0 : FEE;

  return (cents + Math.round(fee * 100)) / 100;
}

// Tratamento de erros das funções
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
