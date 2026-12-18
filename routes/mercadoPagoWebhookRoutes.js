const { externalHandler } = require("../lib/externalOrderIngress");
// routes/mercadoPagoWebhookRoutes.js
const express = require("express");
const router = express.Router();

const { mpWebhook } = require("../controllers/mercadoPagoWebhookController");

// Mercado Pago recomenda POST
router.post("/mercadopago/webhook", externalHandler(mpWebhook));

module.exports = router;
