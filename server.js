import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const BOSMI_URL = "https://api.bosmi.org/bsmpay/stkpushquery/v3/processrequest";
const INTERVAL_MS = Number(process.env.INTERVAL_MS || 4000);

function getApiKeys() {
  const numbered = Object.keys(process.env)
    .filter((k) => /^BOSMI_API_KEY_\d+$/.test(k) && process.env[k]?.trim())
    .sort((a, b) => Number(a.split("_").pop()) - Number(b.split("_").pop()))
    .map((k) => process.env[k].trim());

  if (numbered.length > 0) return numbered;
  if (process.env.BOSMI_API_KEY?.trim()) return [process.env.BOSMI_API_KEY.trim()];
  return [];
}

function normalizeLocalPhone(raw) {
  const digits = String(raw || "").replace(/\D/g, "");
  if (/^254[17]\d{8}$/.test(digits)) return `0${digits.slice(3)}`;
  if (/^[17]\d{8}$/.test(digits)) return `0${digits}`;
  if (/^0[17]\d{8}$/.test(digits)) return digits;
  return null;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const queue = [];
let working = false;
let stopRequested = false;
let keyCursor = 0;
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
    const keys = getApiKeys();
    const username = process.env.BOSMI_USERNAME?.trim();
    const email = process.env.BOSMI_EMAIL?.trim();

    if (keys.length === 0 || !username || !email) {
      state.done++;
      state.failed++;
      console.error(`[batch:${job.batchId}] [${job.index}/${job.total}] FAIL phone=${job.phone} missing_env`);
      pushRecent({ ...job, status: 500, ok: false, body: "Missing BOSMI_* env vars" });
      if (queue.length > 0) await sleep(INTERVAL_MS);
      continue;
    }

    const keySlot = (keyCursor % keys.length) + 1;
    const api_key = keys[keyCursor % keys.length];
    keyCursor++;

    console.log(
      `[batch:${job.batchId}] [${job.index}/${job.total}] SEND phone=${job.phone} amount=${job.amount} key=#${keySlot}`
    );

    try {
      const upstream = await fetch(BOSMI_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          api_key,
          username,
          email,
          phone: job.phone,
          amount: job.amount,
        }),
        signal: AbortSignal.timeout(20000),
      });

      const raw = (await upstream.text()).replace(/\s+/g, " ").trim();
      const ok = upstream.ok;
      state.done++;
      if (ok) state.ok++;
      else state.failed++;

      console.log(
        `[batch:${job.batchId}] [${job.index}/${job.total}] ${ok ? "OK" : "ERR"} status=${upstream.status} phone=${job.phone} body=${raw.slice(0, 300)}`
      );
      pushRecent({ ...job, status: upstream.status, ok, body: raw.slice(0, 200) });
    } catch (err) {
      state.done++;
      state.failed++;
      console.error(
        `[batch:${job.batchId}] [${job.index}/${job.total}] NET_ERR phone=${job.phone} msg=${err.message}`
      );
      pushRecent({ ...job, status: 0, ok: false, body: err.message });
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

app.get("/health", (_req, res) => {
  res.json({ ok: true, queued: queue.length, running: working });
});

app.get("/api/status", (_req, res) => {
  res.json({ ...state, queued: queue.length, intervalMs: INTERVAL_MS });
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
    queue.push({
      batchId: state.batchId,
      index: startIndex + i + 1,
      total: state.total,
      phone,
      amount,
    });
  });

  // Keep total accurate on queued items if appended mid-batch
  for (const item of queue) item.total = state.total;

  console.log(
    `[batch:${state.batchId}] ENQUEUED count=${valid.length} invalid=${invalid.length} amount=${amount} interval=${INTERVAL_MS}ms`
  );

  processQueue();

  return res.status(202).json({
    batchId: state.batchId,
    accepted: valid.length,
    invalid,
    queued: queue.length,
    intervalMs: INTERVAL_MS,
  });
});

const port = process.env.PORT || 3000;
app.listen(port, "0.0.0.0", () => {
  console.log(`bosmi-stk-bot listening on :${port} interval=${INTERVAL_MS}ms keys=${getApiKeys().length}`);
});
