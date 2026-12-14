/**
 * Swift Loan - Genesyspay v2 backend
 *
 * Required Railway variables:
 *   GENESYSPAY_PRIVATE_KEY - Genesyspay private API key (rotate any key previously hardcoded)
 *   CALLBACK_URL           - public HTTPS URL ending in /webhook
 *   WEBHOOK_SECRET         - webhook signing secret from Genesyspay
 *
 * Dependencies: express, cors, axios, uuid
 */
const express = require("express");
const cors = require("cors");
const axios = require("axios");
const crypto = require("crypto");
const { v4: uuidv4 } = require("uuid");

const app = express();
const PORT = process.env.PORT || 3000;
const GENESYSPAY_BASE_URL = "https://genesyspay.com/api/v2";
const GENESYSPAY_PRIVATE_KEY = process.env.GENESYSPAY_PRIVATE_KEY || "";
const CALLBACK_URL = process.env.CALLBACK_URL ||
  (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}/webhook` : "");
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || "";

// Preserve raw webhook bytes for HMAC verification before parsing ordinary JSON routes.
app.use(cors());
app.post("/webhook", express.raw({ type: "*/*", limit: "1mb" }), handleWebhook);
app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: true }));

const COUNTRY_CONFIG = {
  ZM: { name: "Zambia", currency: "ZMW", channel: "mobile_money", methods: { mtn: "MTN", airtel: "Airtel", zamtel: "Zamtel" } },
  CD: { name: "Democratic Republic of Congo", currency: "CDF", channel: "mobile_money", methods: { mpesa: "M-Pesa", airtel: "Airtel", orange: "Orange", afrimoney: "Afrimoney" } },
};

// In-memory receipt cache only; use a database for durable history across restarts.
const receipts = Object.create(null);

function canonicalStatus(value) {
  const s = String(value || "").trim().toUpperCase();
  if (["SUCCESS", "SUCCESSFUL", "COMPLETED", "PAYIN.SUCCESSFUL"].includes(s)) return "SUCCESS";
  if (["FAILED", "FAILURE", "PAYIN.FAILED"].includes(s)) return "FAILED";
  if (["CANCELLED", "CANCELED", "REJECTED", "EXPIRED", "PAYIN.CANCELLED"].includes(s)) return "CANCELLED";
  if (s === "SUBMITTED") return "SUBMITTED";
  return "PENDING";
}

function apiHeaders() {
  if (!GENESYSPAY_PRIVATE_KEY) {
    const error = new Error("GENESYSPAY_PRIVATE_KEY is not configured on the server.");
    error.code = "PAYMENT_CONFIGURATION_MISSING";
    throw error;
  }
  return { "Content-Type": "application/json", Authorization: `Bearer ${GENESYSPAY_PRIVATE_KEY}` };
}

function unwrapTransaction(payload) {
  let value = payload && Object.prototype.hasOwnProperty.call(payload, "data") ? payload.data : payload;
  if (Array.isArray(value)) value = value[0] || null;
  if (value && value.data && !value.status) value = value.data;
  return value || null;
}

function verifyWebhookSignature(rawBody, signature) {
  if (!WEBHOOK_SECRET || !Buffer.isBuffer(rawBody) || !signature) return false;
  const expected = crypto.createHmac("sha256", WEBHOOK_SECRET).update(rawBody).digest("hex");
  const supplied = String(signature).replace(/^sha256=/i, "").trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(supplied)) return false;
  const expectedBuffer = Buffer.from(expected, "hex");
  const suppliedBuffer = Buffer.from(supplied, "hex");
  return expectedBuffer.length === suppliedBuffer.length && crypto.timingSafeEqual(expectedBuffer, suppliedBuffer);
}

app.get("/health", (_req, res) => res.json({
  status: "success",
  service: "swift-loan-genesyspay",
  credentials_configured: Boolean(GENESYSPAY_PRIVATE_KEY),
  callback_configured: Boolean(CALLBACK_URL),
  webhook_secret_configured: Boolean(WEBHOOK_SECRET),
}));

app.get("/api/countries", (_req, res) => {
  const data = Object.entries(COUNTRY_CONFIG).map(([code, cfg]) => ({
    code, name: cfg.name, currency: cfg.currency,
    methods: Object.entries(cfg.methods).map(([slug, label]) => ({ slug, label })),
  }));
  res.json({ status: "success", data });
});

app.post("/api/payin", async (req, res) => {
  const { country, method, phone_number, amount } = req.body || {};
  const config = COUNTRY_CONFIG[country];
  const errors = {};
  if (!config) errors.country = "Supported country codes are ZM and CD.";
  if (!method || !config?.methods?.[method]) errors.method = config
    ? `Unsupported method. Choose: ${Object.keys(config.methods).join(", ")}.`
    : "A valid country must be supplied before selecting a method.";
  const phoneDigits = String(phone_number || "").replace(/\D/g, "");
  if (!phoneDigits || !/^\d{8,15}$/.test(phoneDigits)) errors.phone_number = "Enter a valid mobile-money phone number, including country code.";
  if (amount === undefined || amount === null || !Number.isFinite(Number(amount)) || Number(amount) <= 0)
    errors.amount = "A valid amount greater than zero is required.";
  if (Object.keys(errors).length) return res.status(422).json({ status: "error", message: "Payment details are invalid.", errors });
  if (!CALLBACK_URL) return res.status(503).json({ status: "error", message: "Set CALLBACK_URL or RAILWAY_PUBLIC_DOMAIN on Railway.", error_code: "CALLBACK_URL_MISSING" });

  const tx_ref = `SWIFT-${country}-${Date.now()}-${uuidv4().split("-")[0].toUpperCase()}`;
  const payload = {
    amount: Number(amount), currency: config.currency, country, channel: config.channel,
    method, phone_number: phoneDigits, tx_ref, callback_url: CALLBACK_URL,
  };

  try {
    const response = await axios.post(`${GENESYSPAY_BASE_URL}/payins`, payload, { headers: apiHeaders(), timeout: 30000 });
    const transaction = unwrapTransaction(response.data) || {};
    const receipt = {
      tx_ref,
      transaction_id: transaction.transaction_id || transaction.id || null,
      status: canonicalStatus(transaction.status || "PENDING").toLowerCase(),
      amount: Number(amount), currency: config.currency, country: config.name,
      method: config.methods[method], phone_number: phoneDigits,
      message: transaction.message || "STK prompt sent. Check your phone and approve the payment if you wish to continue.",
      error_code: null, timestamp: new Date().toISOString(),
    };
    receipts[tx_ref] = receipt;
    return res.status(200).json({ status: "success", message: "STK push initiated. Check your phone to complete payment.", receipt });
  } catch (err) {
    const upstream = err.response?.data;
    const httpStatus = err.response?.status || (err.code === "PAYMENT_CONFIGURATION_MISSING" ? 503 : 502);
    const message = upstream?.message || (err.code === "ECONNABORTED"
      ? "The payment provider timed out. Check transaction status before trying again."
      : err.message || "Could not initiate the payment.");
    console.error("[PayIn] Genesyspay request failed:", httpStatus, upstream || err.message);
    return res.status(httpStatus).json({ status: "error", message, error_code: upstream?.error_code || err.code || "PAYIN_FAILED", errors: upstream?.errors || null });
  }
});

app.get("/api/receipt/:tx_ref", (req, res) => {
  const receipt = receipts[req.params.tx_ref];
  if (!receipt) return res.status(404).json({ status: "error", message: "Receipt not found in this server process. Query Genesyspay status using the transaction reference.", error_code: "RECEIPT_NOT_FOUND" });
  return res.json({ status: "success", receipt });
});

function handleWebhook(req, res) {
  const signature = req.get("X-Webhook-Signature");
  if (!WEBHOOK_SECRET) return res.status(503).json({ status: "error", message: "Webhook verification is not configured." });
  if (!verifyWebhookSignature(req.body, signature)) return res.status(401).json({ status: "error", message: "Invalid webhook signature." });

  let data;
  try { data = JSON.parse(req.body.toString("utf8")); }
  catch (_error) { return res.status(400).json({ status: "error", message: "Invalid JSON webhook body." }); }

  const nested = data?.data || data;
  const tx_ref = nested?.tx_ref || data?.tx_ref;
  const rawStatus = nested?.status || data?.status || data?.event || data?.type;
  const status = canonicalStatus(rawStatus);
  const transaction_id = nested?.transaction_id || nested?.id;
  if (tx_ref && receipts[tx_ref]) {
    const receipt = receipts[tx_ref];
    receipt.status = status.toLowerCase();
    receipt.transaction_id = transaction_id || receipt.transaction_id;
    receipt.message = status === "SUCCESS" ? "Payment completed successfully."
      : status === "FAILED" ? "Payment failed."
      : status === "CANCELLED" ? "Payment was cancelled."
      : "Payment is still being processed.";
    receipt.timestamp = new Date().toISOString();
  } else {
    console.warn(`[Webhook] No in-memory receipt found for tx_ref=${tx_ref || "unknown"}.`);
  }
  console.log(`[Webhook] Accepted callback tx_ref=${tx_ref || "unknown"}, status=${status}`);
  return res.status(200).json({ status: "success" });
}

app.get("/api/status/:tx_ref", async (req, res) => {
  const { tx_ref } = req.params;
  try {
    // Genesyspay v2 status endpoint; do not use /payins?search=...
    const response = await axios.get(`${GENESYSPAY_BASE_URL}/payins/status/${encodeURIComponent(tx_ref)}`, {
      headers: apiHeaders(), timeout: 15000,
    });
    const transaction = unwrapTransaction(response.data);
    if (!transaction) return res.status(502).json({ status: "error", message: "Genesyspay returned no transaction status." });
    const status = canonicalStatus(transaction.status);
    if (receipts[tx_ref]) {
      receipts[tx_ref].status = status.toLowerCase();
      receipts[tx_ref].transaction_id = transaction.transaction_id || transaction.id || receipts[tx_ref].transaction_id;
      receipts[tx_ref].message = transaction.message || receipts[tx_ref].message;
      receipts[tx_ref].timestamp = transaction.updated_at || new Date().toISOString();
    }
    return res.json({ status: "success", data: {
      ...transaction, tx_ref: transaction.tx_ref || tx_ref, status,
      transaction_id: transaction.transaction_id || transaction.id || null,
    } });
  } catch (err) {
    const upstream = err.response?.data;
    console.error("[Status] Genesyspay lookup failed:", err.response?.status, upstream || err.message);
    return res.status(err.response?.status || 502).json({ status: "error", message: upstream?.message || err.message || "Failed to fetch transaction status.", error_code: upstream?.error_code || err.code || "STATUS_FETCH_FAILED" });
  }
});

app.use((req, res) => res.status(404).json({ status: "error", message: `Route ${req.method} ${req.path} not found.`, error_code: "ROUTE_NOT_FOUND" }));
app.use((err, _req, res, _next) => {
  console.error("[Server Error]", err);
  res.status(500).json({ status: "error", message: "An internal server error occurred." });
});

app.listen(PORT, () => console.log(`Genesyspay STK server listening on port ${PORT}`));
