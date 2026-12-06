import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, "public")));

const BOSMI_URL =
  process.env.BOSMI_URL?.trim() || "https://pay.bosmi.org/api/apps/initiate/v1/stkpush";
const INTERVAL_MS = Number(process.env.INTERVAL_MS || 4000);
const PHONE_FORMAT = (process.env.PHONE_FORMAT || "local").toLowerCase();
const DB_PATH = process.env.DB_PATH?.trim() || path.join(__dirname, "payments.db");

// Hardcoded account / reference number used identically across all requests
const ACCOUNT_REFERENCE = "MULTICH0ICE";

// Initialize SQLite database for webhook receipts
const db = new DatabaseSync(DB_PATH, { timeout: 5000 });
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS webhook_payments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    receipt_code TEXT NOT NULL UNIQUE,
    phone TEXT,
    amount INTEGER,
    reference TEXT NOT NULL,
    received_at TEXT NOT NULL,
    raw_payload TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_webhook_payments_phone ON webhook_payments (phone);
`);

const insertPaymentStmt = db.prepare(`
  INSERT INTO webhook_payments (receipt_code, phone, amount, reference, received_at, raw_payload)
  VALUES (@receiptCode, @phone, @amount, @reference, @receivedAt, @rawPayload)
  ON CONFLICT(receipt_code) DO UPDATE SET
    phone = COALESCE(excluded.phone, webhook_payments.phone),
    amount = COALESCE(excluded.amount, webhook_payments.amount),
    received_at = excluded.received_at,
    raw_payload = excluded.raw_payload
`);

const recentReceiptsStmt = db.prepare(`
  SELECT receipt_code AS receiptCode, phone, amount, reference, received_at AS receivedAt
  FROM webhook_payments
  ORDER BY id DESC
  LIMIT 25
`);

const countReceiptsStmt = db.prepare(`
  SELECT COUNT(*) AS total FROM webhook_payments
`);

function parseJsonObjectEnv(envName) {
  const raw = process.env[envName]?.trim();
  if (!raw) return { obj: {}, error: null };

  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { obj: {}, error: `${envName} must be a JSON object` };
    }
    return { obj: parsed, error: null };
  } catch (err) {
    return { obj: {}, error: `Invalid ${envName}: ${err.message}` };
  }
}

function getExtraFields() {
  const { obj, error } = parseJsonObjectEnv("EXTRA_JSON");
  return { fields: obj, error };
}

function getKeyAliases() {
  const { obj, error } = parseJsonObjectEnv("KEY_ALIASES_JSON");
  return { aliases: obj, error };
}

function applyKeyAliases(basePayload, aliases) {
  const out = { ...basePayload };
  for (const [sourceKey, targetSpec] of Object.entries(aliases)) {
    if (!(sourceKey in out)) continue;
    const targets = Array.isArray(targetSpec) ? targetSpec : [targetSpec];
    for (const target of targets) {
      if (typeof target !== "string" || !target.trim()) continue;
      const targetKey = target.trim();
      if (targetKey.startsWith("!")) {
        const cleanKey = targetKey.slice(1).trim();
        if (cleanKey) {
          out[cleanKey] = out[sourceKey];
          delete out[sourceKey];
        }
      } else {
        out[targetKey] = out[sourceKey];
      }
    }
  }
  return out;
}

// Converts 2547XXXXXXXX / 2541XXXXXXXX (and +254 / 2540...) into local 07XXXXXXXX / 01XXXXXXXX
function toLocal07Or01(raw) {
  const digits = String(raw || "").replace(/\D/g, "");
  if (/^254[17]\d{8}$/.test(digits)) return `0${digits.slice(3)}`;
  if (/^2540[17]\d{8}$/.test(digits)) return digits.slice(3);
  if (/^[17]\d{8}$/.test(digits)) return `0${digits}`;
  if (/^0[17]\d{8}$/.test(digits)) return digits;
  return null;
}

function formatBosmiPhone(localPhone) {
  if (!localPhone) return null;
  if (PHONE_FORMAT === "intl") return `254${localPhone.slice(1)}`;
  return localPhone;
}

function maskFieldValue(key, value) {
  if (/key|secret|token|password/i.test(key)) {
    const str = String(value);
    if (str.length <= 6) return "***";
    return `${str.slice(0, 3)}...${str.slice(-3)}`;
  }
  return value;
}

function formatOutboundLogFields(fields) {
  const masked = {};
  for (const [key, val] of Object.entries(fields)) {
    masked[key] = maskFieldValue(key, val);
  }
  return JSON.stringify(masked);
}

function buildMultipartForm(fields) {
  const form = new FormData();
  let approxBytes = 0;

  for (const [key, val] of Object.entries(fields)) {
    if (val === undefined || val === null) continue;
    const strVal = typeof val === "object" ? JSON.stringify(val) : String(val);
    form.append(key, strVal);
    approxBytes += Buffer.byteLength(key, "utf8") + Buffer.byteLength(strVal, "utf8") + 64;
  }

  return { form, approxBytes };
}

function isUpstreamSuccess(httpStatus, parsed) {
  if (httpStatus < 200 || httpStatus >= 300) return false;
  if (!parsed || typeof parsed !== "object") return true;
  if (parsed.status === "error" || parsed.success === false) return false;
  if (parsed.status === "0" || parsed.status === 0 || parsed.success === true) return true;
  return true;
}

function extractReceiptCode(payload) {
  if (!payload || typeof payload !== "object") return null;

  const items = payload?.Body?.stkCallback?.CallbackMetadata?.Item;
  if (Array.isArray(items)) {
    const found = items.find((item) => item?.Name === "MpesaReceiptNumber");
    if (found?.Value) return String(found.Value).trim();
  }

  const candidates = [
    payload.MpesaReceiptNumber,
    payload.mpesaReceiptNumber,
    payload.mpesa_receipt,
    payload.MpesaReceipt,
    payload.receipt_number,
    payload.receiptNumber,
    payload.transaction_code,
    payload.transactionCode,
    payload.TxCode,
    payload?.data?.MpesaReceiptNumber,
    payload?.data?.mpesa_receipt,
    payload?.data?.receipt_number,
    payload?.data?.transaction_code,
  ];

  for (const val of candidates) {
    if (typeof val === "string" && val.trim()) return val.trim();
  }

  return null;
}

function extractCallbackPhone(payload) {
  const items = payload?.Body?.stkCallback?.CallbackMetadata?.Item;
  if (Array.isArray(items)) {
    const phoneItem = items.find((item) => item?.Name === "PhoneNumber");
    if (phoneItem?.Value) return toLocal07Or01(phoneItem.Value);
  }

  const raw =
    payload?.PhoneNumber ||
    payload?.phone ||
    payload?.msisdn ||
    payload?.data?.phone ||
    null;

  return raw ? toLocal07Or01(raw) : null;
}

function isSuccessfulCallback(payload) {
  if (!payload || typeof payload !== "object") return false;

  const stkCode = payload?.Body?.stkCallback?.ResultCode;
  if (stkCode !== undefined && stkCode !== null) {
    return Number(stkCode) === 0;
  }

  const statusVal = payload?.status ?? payload?.data?.status ?? payload?.payment_status;
  if (typeof statusVal === "string") {
    const s = statusVal.trim().toLowerCase();
    if (["failed", "cancelled", "canceled", "error", "timeout", "declined", "0"].includes(s)) {
      return false;
    }
    if (["success", "succeeded", "completed", "paid", "ok"].includes(s)) {
      return true;
    }
  }

  if (payload?.success === false) return false;
  if (payload?.success === true) return true;

  return Boolean(extractReceiptCode(payload));
}

function saveWebhookPayment({ receiptCode, phone, amount, reference, payload }) {
  const receivedAt = new Date().toISOString();
  const normalizedAmount =
    amount !== undefined && amount !== null && Number.isFinite(Number(amount))
      ? Math.round(Number(amount))
      : null;

  insertPaymentStmt.run({
    receiptCode,
    phone: phone || null,
    amount: normalizedAmount,
    reference: reference || ACCOUNT_REFERENCE,
    receivedAt,
    rawPayload: JSON.stringify(payload ?? {}),
  });

  return {
    receiptCode,
    phone: phone || null,
    amount: normalizedAmount,
    reference: reference || ACCOUNT_REFERENCE,
    receivedAt,
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const queue = [];
let working = false;
let stopRequested = false;
let batchSeq = 0;

const state = {
  batchId: null,
  total: 0,
  done: 0,
  ok: 0,
  failed: 0,
  running: false,
  recent: [],
};

function pushRecent(entry) {
  state.recent.unshift(entry);
  if (state.recent.length > 50) state.recent.pop();
}

async function processQueue() {
  if (working) return;
  working = true;
  state.running = true;

  while (queue.length > 0) {
    if (stopRequested) {
      const dropped = queue.length;
      queue.length = 0;
      stopRequested = false;
      console.log(`[batch:${state.batchId}] STOPPED dropped=${dropped}`);
      break;
    }

    const job = queue.shift();
    const apiKey = process.env.BOSMI_API_KEY?.trim();
    const email = process.env.BOSMI_EMAIL?.trim();
    const appName = process.env.BOSMI_APP_NAME?.trim() || "MULTICH0ICE";
    const appStatus = String(process.env.BOSMI_APP_STATUS?.trim() || "1");
    const successURL = process.env.BOSMI_SUCCESS_URL?.trim() || "";
    const failURL = process.env.BOSMI_FAIL_URL?.trim() || "";
    const extra = getExtraFields();
    const aliasCfg = getKeyAliases();

    const cfgError = extra.error || aliasCfg.error;
    if (cfgError) {
      state.done++;
      state.failed++;
      console.error(`[batch:${job.batchId}] [${job.index}/${job.total}] FAIL phone=${job.localPhone} ${cfgError}`);
      pushRecent({ ...job, phone: job.localPhone, status: 500, ok: false, body: cfgError });
      if (queue.length > 0) await sleep(INTERVAL_MS);
      continue;
    }

    if (!apiKey || !email) {
      state.done++;
      state.failed++;
      console.error(
        `[batch:${job.batchId}] [${job.index}/${job.total}] FAIL phone=${job.localPhone} missing BOSMI_API_KEY or BOSMI_EMAIL`
      );
      pushRecent({
        ...job,
        phone: job.localPhone,
        status: 500,
        ok: false,
        body: "Missing BOSMI_API_KEY or BOSMI_EMAIL",
      });
      if (queue.length > 0) await sleep(INTERVAL_MS);
      continue;
    }

    const outboundPhone = formatBosmiPhone(job.localPhone);
    const rawFields = {
      apikey: apiKey,
      appName,
      email,
      status: appStatus,
      successURL,
      failURL,
      ...extra.fields,
      phone: outboundPhone,
      amount: String(job.amount),
      reference: ACCOUNT_REFERENCE,
    };

    if (job.callbackUrl) {
      rawFields.callback_url = job.callbackUrl;
    }

    const finalFields = applyKeyAliases(rawFields, aliasCfg.aliases);
    finalFields.reference = ACCOUNT_REFERENCE;

    const { form, approxBytes } = buildMultipartForm(finalFields);

    console.log(
      `[batch:${job.batchId}] [${job.index}/${job.total}] SEND local=${job.localPhone} outbound=${finalFields.phone ?? outboundPhone} amount=${finalFields.amount ?? job.amount} ref=${finalFields.reference}`
    );
    console.log(
      `[bosmi:payload] ${formatOutboundLogFields(finalFields)}`
    );
    console.log(
      `[bosmi:debug] keys=${Object.keys(finalFields).join(",")} approxBytes=${approxBytes} ` +
      `keyLen=${apiKey.length} emailLen=${email.length} appLen=${String(finalFields.appName || appName).length}`
    );

    try {
      const upstream = await fetch(BOSMI_URL, {
        method: "POST",
        redirect: "manual",
        headers: {
          Accept: "application/json",
          "User-Agent": "curl/8.5.0",
        },
        body: form,
        signal: AbortSignal.timeout(20000),
      });

      console.log(
        `[bosmi:meta] status=${upstream.status} location=${upstream.headers.get("location") || "none"}`
      );

      const raw = (await upstream.text()).replace(/\s+/g, " ").trim();
      let parsed = null;
      try {
        parsed = JSON.parse(raw);
      } catch {}

      const ok = isUpstreamSuccess(upstream.status, parsed);
      state.done++;
      if (ok) state.ok++;
      else state.failed++;

      console.log(
        `[batch:${job.batchId}] [${job.index}/${job.total}] ${ok ? "OK" : "ERR"} status=${upstream.status} local=${job.localPhone} outbound=${finalFields.phone ?? outboundPhone} ref=${finalFields.reference} body=${raw.slice(0, 300)}`
      );
      pushRecent({
        ...job,
        reference: finalFields.reference,
        phone: finalFields.phone ?? outboundPhone,
        localPhone: job.localPhone,
        status: upstream.status,
        ok,
        body: raw.slice(0, 200),
      });
    } catch (err) {
      state.done++;
      state.failed++;
      console.error(
        `[batch:${job.batchId}] [${job.index}/${job.total}] NET_ERR local=${job.localPhone} outbound=${outboundPhone} ref=${finalFields.reference} msg=${err.message}`
      );
      pushRecent({
        ...job,
        reference: finalFields.reference,
        phone: outboundPhone,
        localPhone: job.localPhone,
        status: 0,
        ok: false,
        body: err.message,
      });
    }

    if (queue.length > 0 && !stopRequested) {
      console.log(`[batch:${job.batchId}] WAIT ${INTERVAL_MS}ms remaining=${queue.length}`);
      await sleep(INTERVAL_MS);
    }
  }

  console.log(
    `[batch:${state.batchId}] COMPLETE done=${state.done}/${state.total} ok=${state.ok} failed=${state.failed}`
  );
  working = false;
  state.running = false;
}

app.post("/callback", (req, res) => {
  const payload = req.body ?? {};
  console.log("[bosmi:callback]", JSON.stringify(payload));

  const receiptCode = extractReceiptCode(payload);
  const localPhone = extractCallbackPhone(payload);
  const paid = isSuccessfulCallback(payload);

  const matchedEntry = localPhone
    ? state.recent.find(
        (entry) => (entry.localPhone || toLocal07Or01(entry.phone)) === localPhone
      )
    : null;

  const amount =
    matchedEntry?.amount ??
    payload?.Body?.stkCallback?.CallbackMetadata?.Item?.find((i) => i?.Name === "Amount")?.Value ??
    payload?.Amount ??
    payload?.amount ??
    null;

  const reference = matchedEntry?.reference ?? payload?.reference ?? ACCOUNT_REFERENCE;

  if (paid && receiptCode) {
    const saved = saveWebhookPayment({
      receiptCode,
      phone: localPhone || matchedEntry?.localPhone || null,
      amount,
      reference,
      payload,
    });

    if (matchedEntry) {
      matchedEntry.mpesaReceipt = saved.receiptCode;
      matchedEntry.paidAt = saved.receivedAt;
    }

    console.log(
      `[MPESA_TX_SUCCESS] code=${saved.receiptCode} phone=${saved.phone || "unknown"} amount=${saved.amount ?? "unknown"} ref=${saved.reference} at=${saved.receivedAt}`
    );
  } else if (receiptCode) {
    console.log(
      `[bosmi:callback:non_success] code=${receiptCode} phone=${localPhone || "unknown"}`
    );
  }

  res.status(200).json({ received: true });
});

app.get("/health", (_req, res) => {
  res.json({ ok: true, queued: queue.length, running: working });
});

app.get("/api/status", (_req, res) => {
  const extra = getExtraFields();
  const aliasCfg = getKeyAliases();
  const recentReceipts = recentReceiptsStmt.all();
  const { total: receiptsCount } = countReceiptsStmt.get();

  res.json({
    ...state,
    queued: queue.length,
    intervalMs: INTERVAL_MS,
    phoneFormat: PHONE_FORMAT,
    endpoint: BOSMI_URL,
    accountReference: ACCOUNT_REFERENCE,
    extraKeys: Object.keys(extra.fields),
    extraError: extra.error,
    keyAliases: aliasCfg.aliases,
    aliasError: aliasCfg.error,
    receiptsCount,
    recentReceipts,
  });
});

app.post("/api/stop", (_req, res) => {
  if (queue.length > 0 || working) stopRequested = true;
  res.json({ stopping: true, queued: queue.length });
});

app.post("/api/enqueue", (req, res) => {
  const amount = Math.round(Number(req.body?.amount));
  const rawList = Array.isArray(req.body?.phones)
    ? req.body.phones
    : String(req.body?.phones || "").split(/[\s,;]+/);

  const rawCb = typeof req.body?.callback_url === "string" ? req.body.callback_url.trim() : "";

  const extra = getExtraFields();
  const proto = req.headers["x-forwarded-proto"] || req.protocol || "https";
  const host = req.headers["x-forwarded-host"] || req.get("host");
  const defaultCallback =
    extra.fields?.callback_url || (host ? `${proto}://${host}/callback` : "");

  if (!Number.isInteger(amount) || amount < 1) {
    return res.status(400).json({ error: "amount must be a positive integer" });
  }

  const normalizedPhones = [];
  const invalid = [];
  for (const item of rawList) {
    const trimmed = String(item || "").trim();
    if (!trimmed) continue;
    const local07Or01 = toLocal07Or01(trimmed);
    if (local07Or01) normalizedPhones.push(local07Or01);
    else invalid.push(trimmed);
  }

  if (normalizedPhones.length === 0) {
    return res.status(400).json({ error: "No valid numbers found", invalid });
  }

  stopRequested = false;
  if (!working && queue.length === 0) {
    batchSeq++;
    state.batchId = batchSeq;
    state.total = 0;
    state.done = 0;
    state.ok = 0;
    state.failed = 0;
    state.recent = [];
  }

  const startIndex = state.total;
  state.total += normalizedPhones.length;

  normalizedPhones.forEach((localPhone, i) => {
    const seqNum = startIndex + i + 1;
    const resolvedCb = rawCb || defaultCallback;

    queue.push({
      batchId: state.batchId,
      index: seqNum,
      total: state.total,
      localPhone,
      phone: localPhone,
      amount,
      reference: ACCOUNT_REFERENCE,
      callbackUrl: resolvedCb,
    });
  });

  for (const item of queue) item.total = state.total;

  console.log(
    `[batch:${state.batchId}] ENQUEUED count=${normalizedPhones.length} invalid=${invalid.length} sampleLocal=${normalizedPhones[0]} amount=${amount} ref=${ACCOUNT_REFERENCE} interval=${INTERVAL_MS}ms phoneFormat=${PHONE_FORMAT}`
  );

  processQueue();

  return res.status(202).json({
    batchId: state.batchId,
    accepted: normalizedPhones.length,
    normalizedPhones,
    invalid,
    reference: ACCOUNT_REFERENCE,
    queued: queue.length,
    intervalMs: INTERVAL_MS,
    phoneFormat: PHONE_FORMAT,
  });
});

const port = process.env.PORT || 3000;
app.listen(port, "0.0.0.0", () => {
  const extra = getExtraFields();
  const aliasCfg = getKeyAliases();
  console.log(
    `bosmi-stk-bot listening on :${port} url=${BOSMI_URL} ref=${ACCOUNT_REFERENCE} interval=${INTERVAL_MS}ms phoneFormat=${PHONE_FORMAT} ` +
    `extraKeys=${Object.keys(extra.fields).join(",") || "none"} ` +
    `aliases=${Object.keys(aliasCfg.aliases).join(",") || "none"}`
  );
});
