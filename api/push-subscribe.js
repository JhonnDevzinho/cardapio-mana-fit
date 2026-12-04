const { db, fail } = require('./_lib');

module.exports = async (req, res) => {
  try {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Método não permitido' });
    const { role, deviceId, subscription } = req.body || {};
    if (!['client', 'merchant'].includes(role) || (role === 'merchant' && !/^[a-f0-9]{32}$/.test(String(deviceId || '')))) {
      return res.status(400).json({ error: 'Dispositivo inválido' });
    }
    function isAllowedPushEndpoint(value) {
  let url;
  try { url = new URL(String(value)); } catch (_) { return false; }
  if (url.protocol !== 'https:' || url.username || url.password) return false;
  const host = url.hostname.toLowerCase().replace(/\\.$/, '');
  return host === 'fcm.googleapis.com' ||
    host === 'fcmregistrations.googleapis.com' ||
    host === 'updates.push.services.mozilla.com' ||
    host === 'web.push.apple.com' ||
    host.endsWith('.notify.windows.com');
}

if (!subscription?.endpoint || !subscription?.keys?.p256dh || !subscription?.keys?.auth || !isAllowedPushEndpoint(subscription.endpoint)) {
      return res.status(400).json({ error: 'Inscrição push inválida' });
    }
    const database = db();
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!token) return res.status(401).json({ error: 'Autenticação necessária' });
    const decoded = await require('firebase-admin').auth().verifyIdToken(token);
    if (role === 'client' && String(deviceId) !== decoded.uid) {
      return res.status(403).json({ error: 'Dispositivo não pertence a esta sessão' });
    }
    if (role === 'merchant') {
      if (decoded.email_verified !== true) return res.status(403).json({ error: 'Verifique o e-mail do lojista' });
      const merchantEmail = String(process.env.MERCHANT_EMAIL || '').trim().toLowerCase();
      if (!merchantEmail || String(decoded.email || '').toLowerCase() !== merchantEmail) {
        return res.status(403).json({ error: 'Acesso restrito ao lojista' });
      }
    }
    await database.ref(`push/${role}/${deviceId}`).set({ subscription, updatedAt: Date.now() });
    return res.status(200).json({ ok: true });
  } catch (error) {
    if (error.code === 'auth/argument-error' || error.code === 'auth/id-token-expired' || error.code === 'auth/invalid-id-token') {
      return res.status(401).json({ error: 'Sessão do lojista expirada. Entre novamente.' });
    }
    return fail(res, error);
  }
};
