require('dotenv').config();
const express = require('express');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

const API_URL =
  process.env.BOSMI_API_URL ||
  'https://api.bosmi.org/bsmpay/stkpushquery/v3/processrequest';
const INTERVAL_MS = Number(process.env.INTERVAL_MS || 4000);

app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const state = {
  running: false,
  stopRequested: false,
  batchId: null,
  total: 0,
  processed: 0,
  succeeded: 0,
  failed: 0,
  currentPhone: null,
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function logEvent(event, data = {}) {
  console.log(
    JSON.stringify({
      ts: new Date().toISOString(),
      event,
      ...data,
    })
  );
}

function normalizePhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (/^254[17]\d{8}$/.test(digits)) return '0' + digits.slice(3);
  if (/^0[17]\d{8}$/.test(digits)) return digits;
  if (/^[17]\d{8}$/.test(digits)) return '0' + digits;
  return null;
}

function parsePhones(input) {
  const items = Array.isArray(input)
    ? input
    : String(input || '').split(/[\s,;]+/);

  const valid = [];
  const invalid = [];

  for (const item of items) {
    const trimmed = String(item || '').trim();
    if (!trimmed) continue;
    const normalized = normalizePhone(trimmed);
    if (normalized) valid.push(normalized);
    else invalid.push(trimmed);
  }

  return { valid, invalid };
}

async function runBatch({ batchId, phones, amount, email }) {
  state.running = true;
  state.stopRequested = false;
  state.batchId = batchId;
  state.total = phones.length;
  state.processed = 0;
  state.succeeded = 0;
  state.failed = 0;
  state.currentPhone = null;

  logEvent('batch_start', {
    batchId,
    total: phones.length,
    amount,
    intervalMs: INTERVAL_MS,
    apiUrl: API_URL,
  });

  for (let i = 0; i < phones.length; i++) {
    if (state.stopRequested) {
      logEvent('batch_stopped', {
        batchId,
        processed: state.processed,
        total: state.total,
      });
      break;
    }

    const phone = phones[i];
    state.currentPhone = phone;

    const payload = {
      api_key: process.env.BOSMI_API_KEY,
      username: process.env.BOSMI_USERNAME,
      email: email || process.env.BOSMI_EMAIL,
      phone,
      amount: Number(amount),
    };

    logEvent('stk_sending', {
      batchId,
      index: i + 1,
      total: phones.length,
      phone,
      amount: payload.amount,
    });

    const startedAt = Date.now();
    try {
      const response = await fetch(API_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      const rawText = await response.text();
      let parsedBody = rawText;
      try {
        parsedBody = JSON.parse(rawText);
      } catch (_) {}

      const durationMs = Date.now() - startedAt;

      if (response.ok) {
        state.succeeded += 1;
        logEvent('stk_response', {
          batchId,
          index: i + 1,
          total: phones.length,
          phone,
          status: response.status,
          durationMs,
          body: parsedBody,
        });
      } else {
        state.failed += 1;
        logEvent('stk_http_error', {
          batchId,
          index: i + 1,
          total: phones.length,
          phone,
          status: response.status,
          durationMs,
          body: parsedBody,
        });
      }
    } catch (err) {
      state.failed += 1;
      logEvent('stk_network_error', {
        batchId,
        index: i + 1,
        total: phones.length,
        phone,
        durationMs: Date.now() - startedAt,
        error: err.message,
      });
    }

    state.processed += 1;

    if (i < phones.length - 1 && !state.stopRequested) {
      logEvent('waiting', { batchId, waitMs: INTERVAL_MS });
      await sleep(INTERVAL_MS);
    }
  }

  logEvent('batch_complete', {
    batchId,
    total: state.total,
    processed: state.processed,
    succeeded: state.succeeded,
    failed: state.failed,
  });

  state.running = false;
  state.currentPhone = null;
}

app.get('/health', (req, res) => {
  res.status(200).json({ ok: true, running: state.running });
});

app.get('/api/status', (req, res) => {
  res.json(state);
});

app.post('/api/stop', (req, res) => {
  if (!state.running) {
    return res.json({ ok: true, message: 'No active batch.' });
  }
  state.stopRequested = true;
  logEvent('stop_requested', { batchId: state.batchId });
  res.json({ ok: true, message: 'Stopping after current request.' });
});

app.post('/api/start', (req, res) => {
  if (state.running) {
    return res.status(409).json({ error: 'A batch is already running.' });
  }

  if (!process.env.BOSMI_API_KEY || !process.env.BOSMI_USERNAME) {
    return res.status(500).json({
      error: 'Missing BOSMI_API_KEY or BOSMI_USERNAME in environment variables.',
    });
  }

  const amount = Number(req.body.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    return res.status(400).json({ error: 'Amount must be greater than 0.' });
  }

  const email = (req.body.email || process.env.BOSMI_EMAIL || '').trim();
  if (!email) {
    return res.status(400).json({ error: 'Email is required.' });
  }

  const { valid, invalid } = parsePhones(req.body.phones);
  if (valid.length === 0) {
    return res.status(400).json({ error: 'No valid Kenyan numbers found.', invalid });
  }

  const batchId = `batch_${Date.now()}`;
  res.status(202).json({
    ok: true,
    batchId,
    queued: valid.length,
    invalid,
    intervalMs: INTERVAL_MS,
  });

  runBatch({ batchId, phones: valid, amount, email }).catch((err) => {
    logEvent('batch_crash', { batchId, error: err.message });
    state.running = false;
    state.currentPhone = null;
  });
});

app.listen(PORT, () => {
  logEvent('server_started', { port: PORT, intervalMs: INTERVAL_MS, apiUrl: API_URL });
});
