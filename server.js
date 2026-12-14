const express = require("express");
const cors = require("cors");
const axios = require("axios");
const { v4: uuidv4 } = require("uuid");

const app = express();
const PORT = process.env.PORT || 3000;

// ─── Middleware ───────────────────────────────────────────────────────────────
app.use(cors()); // Accept all frontend origins
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// ─── Config ───────────────────────────────────────────────────────────────────
const GENESYSPAY_PUBLIC_KEY  = "pk_HDjeQzxAzFTichHzLCHSSjMHxNbR5qR5";
const GENESYSPAY_PRIVATE_KEY = "sk_eSA8krDNfOnufRyzHOslI6eFlR2AmBHQnz3DDLX265Z3bXeB8C9EWmnjtUtOFIQm";
const GENESYSPAY_BASE_URL = "https://genesyspay.com/api/v2";
const CALLBACK_URL = process.env.CALLBACK_URL || "https://yourserver.com/webhook";

// ─── Country / Method Map ─────────────────────────────────────────────────────
const COUNTRY_CONFIG = {
  ZM: {
    name: "Zambia",
    currency: "ZMW",
    channel: "mobile_money",
    methods: {
      mtn: "MTN",
      airtel: "Airtel",
      zamtel: "Zamtel",
    },
  },
  CD: {
    name: "Democratic Republic of Congo",
    currency: "CDF",
    channel: "mobile_money",
    methods: {
      mpesa: "M-Pesa",
      airtel: "Airtel",
      orange: "Orange",
      afrimoney: "Afrimoney",
    },
  },
};

// ─── In-memory receipt store ──────────────────────────────────────────────────
// In production, replace with a database
const receipts = {};

// Extract provider messages even when nested under data/error/details.
function extractProviderMessage(data, fallback) {
  if (typeof data === "string" && data.trim()) return data.trim();
  if (!data || typeof data !== "object") return fallback;
  const queue = [data], seen = new Set();
  while (queue.length) {
    const current = queue.shift();
    if (!current || typeof current !== "object" || seen.has(current)) continue;
    seen.add(current);
    for (const key of ["message", "error_description", "detail", "description", "failure_reason", "reason", "error"]) {
      const value = current[key];
      if (typeof value === "string" && value.trim()) return value.trim();
      if (value && typeof value === "object") queue.push(value);
    }
    for (const key of ["data", "errors", "details", "response", "meta"]) {
      const value = current[key];
      if (value && typeof value === "object") Array.isArray(value) ? queue.push(...value) : queue.push(value);
    }
  }
  return fallback;
}
function redactSensitive(value, key = "", depth = 0) {
  if (/authorization|token|secret|password|api[_-]?key|private[_-]?key/i.test(key)) return "[REDACTED]";
  if (/(phone|mobile|msisdn)/i.test(key) && value != null) {
    const digits = String(value).replace(/\D/g, "");
    return digits.length > 4 ? `${"*".repeat(digits.length - 4)}${digits.slice(-4)}` : "***";
  }
  if (depth > 7) return "[MAX_DEPTH]";
  if (Array.isArray(value)) return value.slice(0, 50).map(item => redactSensitive(item, "", depth + 1));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).slice(0, 100).map(([k, v]) => [k, redactSensitive(v, k, depth + 1)]));
  if (typeof value === "string" && value.length > 4000) return `${value.slice(0, 4000)}...[TRUNCATED]`;
  return value;
}
function getProviderErrorCode(data, fallback) {
  if (!data || typeof data !== "object") return fallback;
  return data.error_code || data.code || data.error?.code || data.data?.error_code || data.data?.code || data.data?.error?.code || fallback;
}

// ─── Helper: Build receipt object ────────────────────────────────────────────
function buildReceipt({ tx_ref, status, amount, currency, country, method, phone_number, transaction_id, message, error_code, timestamp }) {
  return {
    receipt: {
      tx_ref,
      transaction_id: transaction_id || null,
      status,       // "success" | "pending" | "failed"
      amount,
      currency,
      country,
      method,
      phone_number,
      message,
      error_code: error_code || null,
      timestamp: timestamp || new Date().toISOString(),
    },
  };
}

// ─── GET /api/countries ───────────────────────────────────────────────────────
// Returns supported countries and their methods so the frontend can build the UI
app.get("/api/countries", (req, res) => {
  const result = Object.entries(COUNTRY_CONFIG).map(([code, cfg]) => ({
    code,
    name: cfg.name,
    currency: cfg.currency,
    methods: Object.entries(cfg.methods).map(([slug, label]) => ({ slug, label })),
  }));
  res.json({ status: "success", data: result });
});

// ─── POST /api/payin ──────────────────────────────────────────────────────────
// Initiates an STK push
app.post("/api/payin", async (req, res) => {
  const { country, method, phone_number, amount } = req.body;

  // ── Validate inputs ──
  const validationErrors = {};

  if (!country) validationErrors.country = "Country is required.";
  if (!method) validationErrors.method = "Payment method is required.";
  if (!phone_number) validationErrors.phone_number = "Phone number is required.";
  if (!amount || isNaN(amount) || Number(amount) <= 0)
    validationErrors.amount = "A valid amount greater than 0 is required.";

  const config = COUNTRY_CONFIG[country];
  if (country && !config) {
    validationErrors.country = `Unsupported country code: ${country}. Supported: ZM, CD.`;
  }
  if (config && method && !config.methods[method]) {
    validationErrors.method = `Unsupported method '${method}' for ${config.name}. Supported: ${Object.keys(config.methods).join(", ")}.`;
  }

  if (Object.keys(validationErrors).length > 0) {
    return res.status(422).json({
      status: "error",
      message: "Validation failed. Please correct the errors below.",
      errors: validationErrors,
    });
  }

  // ── Build transaction reference ──
  const tx_ref = `TXN-${country}-${Date.now()}-${uuidv4().split("-")[0].toUpperCase()}`;

  // ── Call Genesyspay PayIn API ──
  try {
    const payload = {
      amount: Number(amount),
      currency: config.currency,
      country,
      channel: config.channel,
      method,
      phone_number,
      tx_ref,
      callback_url: CALLBACK_URL,
    };

    const response = await axios.post(`${GENESYSPAY_BASE_URL}/payins`, payload, {
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${GENESYSPAY_PRIVATE_KEY}`,
      },
      timeout: 30000,
    });

    const apiData = response.data;

    // Store a pending receipt
    const receipt = buildReceipt({
      tx_ref,
      status: "pending",
      amount,
      currency: config.currency,
      country: config.name,
      method: config.methods[method],
      phone_number,
      transaction_id: apiData?.data?.transaction_id || null,
      message: "STK push sent. Please check your phone and enter your PIN to complete the payment.",
      timestamp: new Date().toISOString(),
    });

    receipts[tx_ref] = receipt.receipt;

    return res.status(200).json({
      status: "success",
      message: "STK push initiated. Check your phone to complete payment.",
      ...receipt,
    });
  } catch (err) {
    const providerBody = err.response?.data ?? null;
    const httpStatus = err.response?.status || (err.code === "ECONNABORTED" ? 504 : 502);
    const errorCode = getProviderErrorCode(providerBody, err.code || "PAYMENT_PROVIDER_ERROR");
    const errorMessage = extractProviderMessage(providerBody, err.code === "ECONNABORTED"
      ? "The payment provider request timed out."
      : `The payment provider request failed (HTTP ${httpStatus}).`);
    const providerRequestId = err.response?.headers?.["x-request-id"] || err.response?.headers?.["request-id"] ||
      err.response?.headers?.["x-correlation-id"] || providerBody?.request_id || providerBody?.data?.request_id || null;

    console.error("[Genesyspay PayIn Failure]", JSON.stringify({
      timestamp: new Date().toISOString(), tx_ref, country, method, amount: Number(amount),
      http_status: httpStatus, error_code: errorCode, provider_request_id: providerRequestId,
      network_error_code: err.code || null,
      network_error_message: err.response ? null : (err.message || null),
      provider_response: redactSensitive(providerBody)
    }));

    const receipt = buildReceipt({
      tx_ref, status: "failed", amount,
      currency: config?.currency || "N/A", country: config?.name || country,
      method: config?.methods?.[method] || method, phone_number,
      transaction_id: providerBody?.transaction_id || providerBody?.data?.transaction_id || null,
      message: errorMessage, error_code: errorCode, timestamp: new Date().toISOString(),
    });
    receipts[tx_ref] = receipt.receipt;
    return res.status(httpStatus).json({
      status: "error", message: errorMessage, error_code: errorCode,
      errors: providerBody?.errors || providerBody?.data?.errors || null,
      http_status: httpStatus, provider_request_id: providerRequestId,
      note: "Provider diagnostics were recorded in server logs. Credentials and full phone numbers are not exposed.",
      ...receipt,
    });
  }
});

// ─── GET /api/receipt/:tx_ref ─────────────────────────────────────────────────
// Fetch a stored receipt by transaction reference
app.get("/api/receipt/:tx_ref", (req, res) => {
  const { tx_ref } = req.params;
  const receipt = receipts[tx_ref];

  if (!receipt) {
    return res.status(404).json({
      status: "error",
      message: `No receipt found for transaction reference: ${tx_ref}`,
      error_code: "RECEIPT_NOT_FOUND",
      note: "The transaction may not have been initiated from this server session.",
    });
  }

  return res.json({ status: "success", receipt });
});

// ─── POST /webhook ────────────────────────────────────────────────────────────
// Receives final transaction status from Genesyspay
app.post("/webhook", (req, res) => {
  const data = req.body;

  console.log("[Webhook] Received:", JSON.stringify(data, null, 2));

  const tx_ref = data?.tx_ref || data?.data?.tx_ref;
  const transaction_id = data?.transaction_id || data?.data?.transaction_id;
  const statusFromApi = data?.status || data?.data?.status;

  if (tx_ref && receipts[tx_ref]) {
    // Update the stored receipt with the final status
    receipts[tx_ref].status = statusFromApi === "success" ? "success" : "failed";
    receipts[tx_ref].transaction_id = transaction_id || receipts[tx_ref].transaction_id;
    receipts[tx_ref].message =
      statusFromApi === "success"
        ? "Payment completed successfully."
        : "Payment failed. Please try again or use a different method.";

    console.log(`[Webhook] Receipt updated for tx_ref=${tx_ref} → status=${receipts[tx_ref].status}`);
  } else {
    console.warn(`[Webhook] No matching receipt for tx_ref=${tx_ref}`);
  }

  // Always respond 200 to acknowledge receipt
  res.status(200).json({ status: "success" });
});

// ─── GET /api/status/:tx_ref ──────────────────────────────────────────────────
// Poll transaction status directly from Genesyspay
app.get("/api/status/:tx_ref", async (req, res) => {
  const { tx_ref } = req.params;

  try {
    const response = await axios.get(`${GENESYSPAY_BASE_URL}/payins?search=${encodeURIComponent(tx_ref)}`, {
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${GENESYSPAY_PRIVATE_KEY}`,
      },
      timeout: 15000,
    });

    const apiData = response.data;

    // Also update local receipt if found
    if (tx_ref && receipts[tx_ref] && apiData?.data) {
      const txData = Array.isArray(apiData.data) ? apiData.data[0] : apiData.data;
      if (txData?.status) {
        receipts[tx_ref].status = txData.status;
        receipts[tx_ref].transaction_id = txData.transaction_id || receipts[tx_ref].transaction_id;
      }
    }

    return res.json({ status: "success", data: apiData?.data || null });
  } catch (err) {
    const apiError = err.response?.data ?? null;
    const httpStatus = err.response?.status || (err.code === "ECONNABORTED" ? 504 : 502);
    const errorCode = getProviderErrorCode(apiError, err.code || "STATUS_FETCH_FAILED");
    const message = extractProviderMessage(apiError, err.code === "ECONNABORTED" ? "Status request timed out." : `Could not fetch transaction status (HTTP ${httpStatus}).`);
    console.error("[Genesyspay Status Failure]", JSON.stringify({
      timestamp: new Date().toISOString(), tx_ref, http_status: httpStatus,
      error_code: errorCode, network_error_code: err.code || null,
      provider_response: redactSensitive(apiError)
    }));
    return res.status(httpStatus).json({ status: "error", message, error_code: errorCode, http_status: httpStatus });
  }
});

// ─── 404 Handler ──────────────────────────────────────────────────────────────
app.use((req, res) => {
  res.status(404).json({
    status: "error",
    message: `Route ${req.method} ${req.path} not found.`,
    error_code: "ROUTE_NOT_FOUND",
  });
});

// ─── Global Error Handler ─────────────────────────────────────────────────────
app.use((err, req, res, next) => {
  console.error("[Server Error]", err);
  res.status(500).json({
    status: "error",
    message: "An internal server error occurred.",
    error_code: "INTERNAL_ERROR",
    note: "Please try again. If the problem continues, contact support.",
  });
});

// ─── Start Server ─────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`Genesyspay STK Server running on port ${PORT}`);
  console.log(`Supported countries: Zambia (ZM/ZMW), DR Congo (CD/CDF)`);
  console.log(`Endpoints:`);
  console.log(`  GET  /api/countries          — list countries and methods`);
  console.log(`  POST /api/payin              — initiate STK push`);
  console.log(`  GET  /api/receipt/:tx_ref    — fetch stored receipt`);
  console.log(`  GET  /api/status/:tx_ref     — poll live status from Genesyspay`);
  console.log(`  POST /webhook                — receive Genesyspay webhook callbacks`);
});
