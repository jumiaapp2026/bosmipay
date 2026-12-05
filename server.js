import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, "public")));

const BOSMI_URL = "https://api.bosmi.org/bsmpay/stkpushquery/v3/processrequest";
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
        // Prefixing with "!" moves/renames sourceKey instead of duplicating it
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

function normalizeLocalPhone(raw) {
  const digits = String(raw || "").replace(/\D/g, "");
  if (/^254[17]\d{8}$/.test(digits)) return `0${digits.slice(3)}`;
  if (/^[17]\d{8}$/.test(digits)) return `0${digits}`;
  if (/^0[17]\d{8}$/.test(digits)) return digits;
  return null;
}

function formatBosmiPhone(local07) {
  if (PHONE_FORMAT === "intl") return `254${local07.slice(1)}`;
  return local07;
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
    const api_key = process.env.BOSMI_API_KEY?.trim();
    const username = process.env.BOSMI_USERNAME?.trim();
    const email = process.env.BOSMI_EMAIL?.trim();
    const extra = getExtraFields();
    const aliasCfg = getKeyAliases();

    const cfgError = extra.error || aliasCfg.error;
    if (cfgError) {
      state.done++;
      state.failed++;
      console.error(`[batch:${job.batchId}] [${job.index}/${job.total}] FAIL phone=${job.phone} ${cfgError}`);
      pushRecent({ ...job, status: 500, ok: false, body: cfgError });
      if (queue.length > 0) await sleep(INTERVAL_MS);
      continue;
    }

    if (!api_key || !username || !email) {
      state.done++;
      state.failed++;
      console.error(`[batch:${job.batchId}] [${job.index}/${job.total}] FAIL phone=${job.phone} missing_env`);
      pushRecent({ ...job, status: 500, ok: false, body: "Missing BOSMI_* env vars" });
      if (queue.length > 0) await sleep(INTERVAL_MS);
      continue;
    }

    const rawPayload = {
      api_key,
      username,
      email,
      phone: formatBosmiPhone(job.phone),
      amount: job.amount,
      ...extra.fields,
    };

    if (job.reference) {
      rawPayload.reference = job.reference;
    }
    if (job.callbackUrl) {
      rawPayload.callback_url = job.callbackUrl;
    }

    const payload = applyKeyAliases(rawPayload, aliasCfg.aliases);
    const serializedBody = JSON.stringify(payload);
    const bodyBytes = Buffer.byteLength(serializedBody, "utf8");

    console.log(
      `[batch:${job.batchId}] [${job.index}/${job.total}] SEND phone=${payload.phone ?? job.phone} amount=${payload.amount ?? job.amount} ref=${payload.reference || "none"}`
    );
    console.log(
      `[bosmi:debug] keys=${Object.keys(payload).join(",")} bodyBytes=${bodyBytes} ` +
      `keyLen=${api_key.length} userLen=${username.length} emailLen=${email.length} ` +
      `phone=${payload.phone ?? payload.phone_number ?? job.phone} amount=${payload.amount} (${typeof payload.amount})`
    );

    try {
      const upstream = await fetch(BOSMI_URL, {
        method: "POST",
        redirect: "manual",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "User-Agent": "curl/8.5.0",
        },
        body: serializedBody,
        signal: AbortSignal.timeout(20000),
      });

      console.log(
        `[bosmi:meta] status=${upstream.status} bodyBytes=${bodyBytes} location=${upstream.headers.get("location") || "none"}`
      );

      const raw = (await upstream.text()).replace(/\s+/g, " ").trim();
      let parsed = null;
      try {
        parsed = JSON.parse(raw);
      } catch {}

      const ok = upstream.ok && parsed?.status !== "error" && parsed?.success !== false;
      state.done++;
      if (ok) state.ok++;
      else state.failed++;

      console.log(
        `[batch:${job.batchId}] [${job.index}/${job.total}] ${ok ? "OK" : "ERR"} status=${upstream.status} phone=${payload.phone ?? job.phone} body=${raw.slice(0, 300)}`
      );
      pushRecent({ ...job, phone: payload.phone ?? job.phone, status: upstream.status, ok, body: raw.slice(0, 200) });
    } catch (err) {
      state.done++;
      state.failed++;
      console.error(
        `[batch:${job.batchId}] [${job.index}/${job.total}] NET_ERR phone=${payload.phone ?? job.phone} msg=${err.message}`
      );
      pushRecent({ ...job, phone: payload.phone ?? job.phone, status: 0, ok: false, body: err.message });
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
  console.log("[bosmi:callback]", JSON.stringify(req.body ?? {}));
  res.json({ received: true });
});

app.get("/health", (_req, res) => {
  res.json({ ok: true, queued: queue.length, running: working });
});

app.get("/api/status", (_req, res) => {
  const extra = getExtraFields();
  const aliasCfg = getKeyAliases();
  res.json({
    ...state,
    queued: queue.length,
    intervalMs: INTERVAL_MS,
    phoneFormat: PHONE_FORMAT,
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
  const rawCb = typeof req.body?.callback_url === "string" ? req.body.callback_url.trim() : "";

  const extra = getExtraFields();
  const proto = req.headers["x-forwarded-proto"] || req.protocol || "https";
  const host = req.headers["x-forwarded-host"] || req.get("host");
  const defaultCallback =
    extra.fields?.callback_url || (host ? `${proto}://${host}/callback` : "");

  if (!Number.isInteger(amount) || amount < 1) {
    return res.status(400).json({ error: "amount must be a positive integer" });
  }

  const valid = [];
  const invalid = [];
  for (const item of rawList) {
    const trimmed = String(item || "").trim();
    if (!trimmed) continue;
    const normalized = normalizeLocalPhone(trimmed);
    if (normalized) valid.push(normalized);
    else invalid.push(trimmed);
  }

  if (valid.length === 0) {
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
  state.total += valid.length;

  valid.forEach((phone, i) => {
    const seqNum = startIndex + i + 1;
    const resolvedRef = rawRef
      ? rawRef.replace(/\{i\}/g, String(seqNum)).replace(/\{phone\}/g, phone)
      : extra.fields?.reference || "";
    const resolvedCb = rawCb || defaultCallback;

    queue.push({
      batchId: state.batchId,
      index: seqNum,
      total: state.total,
      phone,
      amount,
      reference: resolvedRef,
      callbackUrl: resolvedCb,
    });
  });

  for (const item of queue) item.total = state.total;

  console.log(
    `[batch:${state.batchId}] ENQUEUED count=${valid.length} invalid=${invalid.length} amount=${amount} interval=${INTERVAL_MS}ms phoneFormat=${PHONE_FORMAT}`
  );

  processQueue();

  return res.status(202).json({
    batchId: state.batchId,
    accepted: valid.length,
    invalid,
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
    `bosmi-stk-bot listening on :${port} interval=${INTERVAL_MS}ms phoneFormat=${PHONE_FORMAT} ` +
    `extraKeys=${Object.keys(extra.fields).join(",") || "none"} ` +
    `aliases=${Object.keys(aliasCfg.aliases).join(",") || "none"}`
  );
});
