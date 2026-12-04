// Cancela um pedido ainda NÃO pago (e ainda não em preparo), invalidando cobranças pendentes.
const { db, mp, bad, fail, clientUid } = require('./_lib');

module.exports = async (req, res) => {
  try {
    if (req.method !== 'POST') return res.status(405).end();
    const { orderId } = req.body || {};
    if (!/^[a-z0-9]{10}$/.test(String(orderId))) throw bad('Pedido inválido');
    const database = db();
    const uid = await clientUid(req);
    const ref = database.ref('orders/' + orderId);
    const order = (await ref.once('value')).val();
    if (!order) throw bad('Pedido não encontrado');
    if (order.ownerUid !== uid) throw Object.assign(new Error('Acesso restrito a este pedido'), { status: 403 });
    if (order.paid) return res.json({ paid: true });
    if (order.cancelled) return res.json({ cancelled: true });
    if ((order.st || 0) > 0) throw bad('O pedido já está em preparo e não pode ser cancelado aqui. Fale com a loja.');
    if (order.mpid) {
      const p = await mp('/v1/payments/' + encodeURIComponent(order.mpid));
      if (p.external_reference !== orderId) throw bad('Cobrança inválida');
      if (p.status === 'approved') {
        await ref.update({ paid: 1, paidAt: Date.now() });
        return res.json({ paid: true });
      }
      if (p.status === 'pending' || p.status === 'in_process') {
        await mp('/v1/payments/' + order.mpid, { method: 'PUT', body: JSON.stringify({ status: 'cancelled' }) });
      }
    }
    await ref.update({ cancelled: 1, cancelledAt: Date.now() });
    res.json({ cancelled: true });
  } catch (e) {
  console.error('TIPO DE FAIL:', typeof fail);
  console.error('EXPORTAÇÕES DO LIB:', Object.keys(require('./_lib')));

  if (typeof fail === 'function') {
    return fail(res, e);
  }

  return res.status(500).json({
    error: 'Falha ao carregar função fail',
    failType: typeof fail,
    exports: Object.keys(require('./_lib')),
  });
}
};
