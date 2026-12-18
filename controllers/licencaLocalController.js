const { licenseDeadline, licenseExpiration } = require('../utils/localLicensePolicy');

module.exports = function licencaLocal(req, res) {
  // Uma API da loja nunca emite um novo comprovante de validação na nuvem.
  if (process.env.MOVYO_LAN_DIAGNOSTICS === '1') return res.status(503).json({ code: 'VALIDACAO_NUVEM_NECESSARIA' });
  const restaurant = req.restaurante;
  if (!restaurant || !req.restauranteId) return res.status(401).json({ code: 'SESSAO_INVALIDA' });
  const checkedAt = Date.now();
  const expiresAt = licenseExpiration(restaurant);
  if (expiresAt !== null && expiresAt <= checkedAt) return res.status(403).json({ code: 'LICENCA_VENCIDA' });
  res.setHeader('Cache-Control', 'no-store');
  return res.json({
    _id: String(req.restauranteId), ativo: true,
    validacaoLocal: { checkedAt, expiresAt, deadline: licenseDeadline(checkedAt, expiresAt) },
  });
};
