import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, "public")));

const BOSMI_URL =
  process.env.BOSMI_URL?.trim() || "https://pay.bosmi.org/api/apps/initiate/v1/stkpush";
const CALLBACK_URL = "https://inspect.hookdeck.com/e/blnzrf5lhuebb7";
const INTERVAL_MS = Number(process.env.INTERVAL_MS || 4000);
const PHONE_FORMAT = (process.env.PHONE_FORMAT || "local").toLowerCase();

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

function getStkCallbackItems(payload) {
  const items =
    payload?.Body?.stkCallback?.CallbackMetadata?.Item ||
    payload?.stkCallback?.CallbackMetadata?.Item;
  return Array.isArray(items) ? items : [];
}

function extractMpesaReceipt(payload) {
  if (!payload || typeof payload !== "object") return null;

  const directKeys = [
    "MpesaReceiptNumber",
    "mpesa_receipt_number",
    "mpesaReceiptNumber",
    "ReceiptNumber",
    "receipt_number",
    "transaction_code",
    "TransactionCode",
    "tx_ref",
  ];

  for (const key of directKeys) {
    if (payload[key]) return String(payload[key]).trim();
  }

  const items = getStkCallbackItems(payload);
  const receiptItem = items.find(
    (item) =>
      item?.Name === "MpesaReceiptNumber" ||
      item?.Name === "ReceiptNumber" ||
      item?.Name === "TransactionCode"
  );
  if (receiptItem?.Value) return String(receiptItem.Value).trim();

  return null;
}

function extractCallbackPhone(payload) {
  if (!payload || typeof payload !== "object") return "";
  const direct = payload.phone || payload.PhoneNumber || payload.msisdn || "";
  if (direct) return String(direct).trim();

  const items = getStkCallbackItems(payload);
  const phoneItem = items.find(
    (item) => item?.Name === "PhoneNumber" || item?.Name === "MSISDN"
  );
  return phoneItem?.Value ? String(phoneItem.Value).trim() : "";
}

function extractCallbackAmount(payload) {
  if (!payload || typeof payload !== "object") return "";
  const direct = payload.amount ?? payload.Amount ?? "";
  if (direct !== "") return String(direct).trim();

  const items = getStkCallbackItems(payload);
  const amountItem = items.find((item) => item?.Name === "Amount");
  return amountItem?.Value !== undefined ? String(amountItem.Value).trim() : "";
}

function extractCallbackReference(payload) {
  if (!payload || typeof payload !== "object") return "";
  return String(
    payload.reference ||
      payload.Reference ||
      payload.AccountReference ||
      payload.checkout_request_id ||
      payload.CheckoutRequestID ||
      ""
  ).trim();
}

function isCallbackSuccess(payload) {
  if (!payload || typeof payload !== "object") return false;

  const stkCode = payload?.Body?.stkCallback?.ResultCode ?? payload?.ResultCode;
  if (stkCode !== undefined) {
    return Number(stkCode) === 0;
  }

  if (payload.success === true || payload.paid === true) return true;
  const status = String(payload.status ?? payload.state ?? "").toLowerCase();
  return ["success", "succeeded", "completed", "paid", "ok", "0"].includes(status);
}

function csvEscape(value) {
  const str = String(value ?? "");
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function receiptsToCsv(records) {
  const headers = ["receipt", "phone", "amount", "reference", "receivedAt"];
  const lines = [headers.join(",")];
  for (const row of records) {
    lines.push(headers.map((col) => csvEscape(row[col])).join(","));
  }
  return lines.join("\n");
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const queue = [];
let working = false;
let stopRequested = false;
let batchSeq = 0;

// In-memory store for captured successful M-Pesa transactions
const successfulReceipts = [];
const seenReceiptCodes = new Set();

function recordSuccessfulReceipt(record) {
  if (record.receipt && record.receipt !== "UNKNOWN") {
    if (seenReceiptCodes.has(record.receipt)) {
      return { inserted: false };
    }
    seenReceiptCodes.add(record.receipt);
  }
  successfulReceipts.unshift(record);
  return { inserted: true };
}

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
      phone: outboundPhone,
      amount: String(job.amount),
      ...extra.fields,
    };

    if (job.reference) {
      rawFields.reference = job.reference;
    }
    if (job.callbackUrl) {
      rawFields.callback_url = job.callbackUrl;
    }

    const finalFields = applyKeyAliases(rawFields, aliasCfg.aliases);
    const { form, approxBytes } = buildMultipartForm(finalFields);

    console.log(
      `[batch:${job.batchId}] [${job.index}/${job.total}] SEND local=${job.localPhone} outbound=${finalFields.phone ?? outboundPhone} amount=${finalFields.amount ?? job.amount} app=${finalFields.appName || appName}`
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
        `[batch:${job.batchId}] [${job.index}/${job.total}] ${ok ? "OK" : "ERR"} status=${upstream.status} local=${job.localPhone} outbound=${finalFields.phone ?? outboundPhone} body=${raw.slice(0, 300)}`
      );
      pushRecent({
        ...job,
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
        `[batch:${job.batchId}] [${job.index}/${job.total}] NET_ERR local=${job.localPhone} outbound=${outboundPhone} msg=${err.message}`
      );
      pushRecent({
        ...job,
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
  const receipt = extractMpesaReceipt(payload);
  const phone = extractCallbackPhone(payload);
  const amount = extractCallbackAmount(payload);
  const reference = extractCallbackReference(payload);
  const success = isCallbackSuccess(payload);

  console.log("[bosmi:callback]", JSON.stringify(payload));

  if (success) {
    const cleanReceipt = receipt || "UNKNOWN";
    const { inserted } = recordSuccessfulReceipt({
      receipt: cleanReceipt,
      phone,
      amount,
      reference,
      receivedAt: new Date().toISOString(),
      raw: payload,
    });

    console.log(
      `[mpesa:success] receipt=${cleanReceipt} phone=${phone || "n/a"} amount=${amount || "n/a"} stored=${inserted} totalStored=${successfulReceipts.length}`
    );
  } else {
    console.log(
      `[mpesa:non-success] receipt=${receipt || "none"} reason=${payload.ResultDesc || payload.message || payload.status || "not completed"}`
    );
  }

  res.json({ received: true });
});

app.get("/api/receipts", (req, res) => {
  const format = String(req.query.format || "").toLowerCase();
  const wantsCsv =
    format === "csv" || String(req.headers.accept || "").toLowerCase().includes("text/csv");

  if (wantsCsv) {
    const csv = receiptsToCsv(successfulReceipts);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="mpesa-receipts.csv"');
    return res.send(csv);
  }

  return res.json({
    count: successfulReceipts.length,
    receipts: successfulReceipts,
  });
});

app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    queued: queue.length,
    running: working,
    storedReceipts: successfulReceipts.length,
  });
});

app.get("/api/status", (_req, res) => {
  const extra = getExtraFields();
  const aliasCfg = getKeyAliases();
  res.json({
    ...state,
    queued: queue.length,
    storedReceipts: successfulReceipts.length,
    intervalMs: INTERVAL_MS,
    phoneFormat: PHONE_FORMAT,
    endpoint: BOSMI_URL,
    callbackUrl: CALLBACK_URL,
    extraKeys: Object.keys(extra.fields),
    extraError: extra.error,
    keyAliases: aliasCfg.aliases,
    aliasError: aliasCfg.error,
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

  const rawRef = typeof req.body?.reference === "string" ? req.body.reference.trim() : "";

  const extra = getExtraFields();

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
    const resolvedRef = rawRef
      ? rawRef.replace(/\{i\}/g, String(seqNum)).replace(/\{phone\}/g, localPhone)
      : extra.fields?.reference || "";

    queue.push({
      batchId: state.batchId,
      index: seqNum,
      total: state.total,
      localPhone,
      phone: localPhone,
      amount,
      reference: resolvedRef,
      callbackUrl: CALLBACK_URL,
    });
  });

  for (const item of queue) item.total = state.total;

  console.log(
    `[batch:${state.batchId}] ENQUEUED count=${normalizedPhones.length} invalid=${invalid.length} sampleLocal=${normalizedPhones[0]} amount=${amount} interval=${INTERVAL_MS}ms phoneFormat=${PHONE_FORMAT} callback=${CALLBACK_URL}`
  );

  processQueue();

  return res.status(202).json({
    batchId: state.batchId,
    accepted: normalizedPhones.length,
    normalizedPhones,
    invalid,
    queued: queue.length,
    intervalMs: INTERVAL_MS,
    phoneFormat: PHONE_FORMAT,
    callbackUrl: CALLBACK_URL,
  });
});

const port = process.env.PORT || 3000;
app.listen(port, "0.0.0.0", () => {
  const extra = getExtraFields();
  const aliasCfg = getKeyAliases();
  console.log(
    `bosmi-stk-bot listening on :${port} url=${BOSMI_URL} callback=${CALLBACK_URL} interval=${INTERVAL_MS}ms phoneFormat=${PHONE_FORMAT} ` +
    `extraKeys=${Object.keys(extra.fields).join(",") || "none"} ` +
    `aliases=${Object.keys(aliasCfg.aliases).join(",") || "none"}`
  );
});
