// ============================================================
// CRYPTOBOT SERVER v12 — PAPER + LIVE TRADING
//
// Modo paper: igual que v11 (simula apuestas)
// Modo live:  coloca órdenes reales via @polymarket/clob-client
//
// Data sources (100% Polymarket/Pyth):
//   assetPrice : Pyth Network Hermes SSE (~400ms)
//   refPrice   : Gamma API (question text)
//   odds       : CLOB API Polymarket
//   trading    : CLOB API + SDK (solo en modo live)
// ============================================================

import http from 'http';
import https from 'https';
import crypto from 'crypto';
import { URL } from 'url';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { config } from 'dotenv';

config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = parseInt(process.env.PORT || '3456');
const MODE = process.env.MODE || 'paper';

// ── TRADING MODULE (loaded conditionally) ────────────────────
let tradingClient = null;
let tradingReady = false;

async function initTrading() {
  if (MODE !== 'live') {
    console.log('[Trading] Modo PAPER — no se cargan credenciales.');
    return;
  }

  const pk = process.env.PRIVATE_KEY;
  const funder = process.env.FUNDER_ADDRESS;
  const sigType = parseInt(process.env.SIGNATURE_TYPE || '1');

  if (!pk || !funder) {
    console.log('[Trading] ⚠️  PRIVATE_KEY o FUNDER_ADDRESS no configurados.');
    console.log('[Trading] Ejecuta: npm run setup');
    console.log('[Trading] Funcionando en modo PAPER como fallback.');
    return;
  }

  try {
    const { ClobClient } = await import('@polymarket/clob-client');
    const { Wallet } = await import('@ethersproject/wallet');

    const signer = new Wallet(pk);
    const apiKey = process.env.CLOB_API_KEY;
    const secret = process.env.CLOB_SECRET;
    const passphrase = process.env.CLOB_PASSPHRASE;

    let creds;
    if (apiKey && secret && passphrase) {
      creds = { key: apiKey, secret, passphrase };
    } else {
      console.log('[Trading] Derivando API credentials...');
      const tempClient = new ClobClient('https://clob.polymarket.com', 137, signer);
      creds = await tempClient.createOrDeriveApiKey();
      console.log('[Trading] API credentials derivadas correctamente.');
    }

    tradingClient = new ClobClient(
      'https://clob.polymarket.com',
      137,
      signer,
      creds,
      sigType,
      funder,
    );

    tradingReady = true;
    console.log(`[Trading] ✅ MODO LIVE activo — wallet: ${signer.address}`);
    console.log(`[Trading] Funder: ${funder}`);

  } catch(err) {
    console.log('[Trading] ❌ Error inicializando:', err.message);
    console.log('[Trading] Funcionando en modo PAPER como fallback.');
  }
}

// Place order on Polymarket — GTC at aggressive price for immediate fill
// Accepts partial fills. If order goes to book unfilled, cancels it.
// Returns actual amount spent and shares received.
async function placeRealOrder(tokenId, price, sizeDollars, side, negRisk, tickSize) {
  if (!tradingReady || !tradingClient) return { success: false, error: 'Trading not ready' };

  try {
    const { Side, OrderType } = await import('@polymarket/clob-client');
    const orderSide = side === 'BUY' ? Side.BUY : Side.SELL;

    // Calculate shares: dollars / price
    const shares = sizeDollars / price;
    if (shares < 5) {
      console.log(`[Trade] ⚠️ ${shares.toFixed(2)} shares < 5 mínimo. Cancelando.`);
      return { success: false, error: 'Below 5 shares minimum' };
    }

    // Price +3¢ above market to ensure fill
    const aggPrice = Math.min(parseFloat((price + 0.03).toFixed(2)), 0.99);

    console.log(`[Trade] GTC: ${shares.toFixed(2)} sh @ ${(aggPrice*100).toFixed(1)}¢ (~$${sizeDollars.toFixed(2)})`);

    const resp = await tradingClient.createAndPostOrder(
      {
        tokenID: tokenId,
        price: aggPrice,
        side: orderSide,
        size: parseFloat(shares.toFixed(2)),
      },
      { tickSize: tickSize || '0.01', negRisk: negRisk || false },
      OrderType.GTC,
    );

    console.log(`[Trade] Response:`, JSON.stringify(resp));

    if (resp.success === true && resp.status === 'matched') {
      const spent = parseFloat(resp.takingAmount || sizeDollars);
      const got = parseFloat(resp.makingAmount || shares);
      console.log(`[Trade] ✅ MATCHED: $${spent.toFixed(2)} → ${got.toFixed(2)} shares`);
      return { success: true, matched: true, data: resp, effectiveDollars: spent, sharesGot: got };
    } else if (resp.success === true && resp.status === 'live') {
      // Partially filled or pending — cancel remainder
      const spent = parseFloat(resp.takingAmount || '0');
      const got = parseFloat(resp.makingAmount || '0');

      // Cancel the unfilled part
      console.log(`[Trade] ⏳ Orden parcial/pendiente — cancelando resto...`);
      try { await tradingClient.cancelOrder(resp.orderID); } catch(e) {}

      if (got >= 1) {
        // Got at least some shares — count as successful partial fill
        console.log(`[Trade] ✅ PARCIAL: $${spent.toFixed(2)} → ${got.toFixed(2)} shares (resto cancelado)`);
        return { success: true, matched: true, partial: true, data: resp, effectiveDollars: spent, sharesGot: got };
      } else {
        console.log(`[Trade] ❌ Sin fill — orden cancelada`);
        return { success: false, error: 'No fill, cancelled', data: resp };
      }
    } else if (resp.error || resp.errorMsg) {
      return { success: false, error: resp.error || resp.errorMsg, data: resp };
    }
    return { success: false, error: 'Unknown response', data: resp };

  } catch(err) {
    console.log(`[Trade] ❌ Error:`, err.message);
    return { success: false, error: err.message };
  }
}

// ── AUTO-REDEEM: Claim winning positions automatically ────────
// After a market resolves, winning shares need to be redeemed
// to convert them back to USDC in the wallet.
async function autoRedeem(conditionId, tokenIds) {
  if (!tradingReady || !tradingClient) return;

  try {
    // The CLOB client may not expose redeem directly.
    // Polymarket uses the CTF (Conditional Token Framework) contract.
    // We'll use the gasless relayer endpoint if available.
    console.log(`[Redeem] Intentando reclamar ganancias para conditionId: ${conditionId}`);

    // Try via trading client if method exists
    if (typeof tradingClient.redeemPositions === 'function') {
      const resp = await tradingClient.redeemPositions(conditionId);
      console.log(`[Redeem] ✅ Ganancias reclamadas:`, JSON.stringify(resp));
      return true;
    }

    // Fallback: call the Polymarket relayer API directly for gasless redeem
    const redeemPayload = {
      conditionId: conditionId,
    };

    // Use the gasless transaction endpoint
    const resp = await fetch('https://clob.polymarket.com/redeem', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(redeemPayload),
    });

    if (resp.ok) {
      console.log(`[Redeem] ✅ Ganancias reclamadas via API`);
      return true;
    } else {
      const err = await resp.text();
      console.log(`[Redeem] ⚠️ No se pudo reclamar: ${err}`);
      return false;
    }

  } catch(err) {
    console.log(`[Redeem] ⚠️ Error reclamando:`, err.message);
    return false;
  }
}

// ── Verify bet result via Polymarket API (authoritative) ─────
async function verifyBetResult(slug, betDir) {
  // Try Gamma API first
  try {
    const data = await get(`https://gamma-api.polymarket.com/markets?slug=${slug}`, 8000, 2);
    const arr = Array.isArray(data) ? data : (data.data || []);
    const m = arr.find(x => x.slug === slug);
    if (m && (m.resolved || m.closed)) {
      let outcome = null;
      try {
        const prices = typeof m.outcomePrices === 'string'
          ? JSON.parse(m.outcomePrices) : (m.outcomePrices || []);
        const upPrice = parseFloat(prices[0]) || 0;
        if (upPrice > 0.9) outcome = 'UP';
        else if (upPrice < 0.1) outcome = 'DOWN';
      } catch(e) {}

      if (outcome) {
        const won = betDir === outcome;
        console.log(`[Verify] ${slug}: resultado=${outcome}, apuesta=${betDir} → ${won ? 'WIN' : 'LOSS'}`);
        if (won && m.conditionId) autoRedeem(m.conditionId);
        return { resolved: true, outcome, won };
      }
      return { resolved: true, outcome: null, won: null };
    }
    if (m) return { resolved: false, outcome: null, won: null };
  } catch(e) {
    console.log(`[Verify] Gamma API error: ${e.message} — intentando CLOB...`);
  }

  // Fallback: use CLOB token price after expiry
  try {
    const mkt = STATE.marketsBySlug.get(slug);
    if (mkt && mkt.upTokenId) {
      const p = await get(`https://clob.polymarket.com/price?token_id=${mkt.upTokenId}&side=buy`, 4000, 1);
      const upPrice = parseFloat(p.price);
      let outcome = null;
      if (upPrice > 0.85) outcome = 'UP';
      else if (upPrice < 0.15) outcome = 'DOWN';
      if (outcome) {
        const won = betDir === outcome;
        console.log(`[Verify] ${slug} via CLOB: UP=${(upPrice*100).toFixed(1)}¢ → ${outcome}, apuesta=${betDir} → ${won ? 'WIN' : 'LOSS'}`);
        return { resolved: true, outcome, won };
      }
    }
  } catch(e2) {}

  return null;
}

// ── HTTP HELPER ──────────────────────────────────────────────
function get(targetUrl, timeoutMs = 8000, retries = 1) {
  return new Promise((resolve, reject) => {
    const attempt = (n) => {
      const u = new URL(targetUrl);
      const req = https.request({
        hostname: u.hostname,
        path: u.pathname + u.search,
        method: 'GET',
        headers: {
          'User-Agent': 'Mozilla/5.0',
          'Accept': 'application/json',
          'Origin': 'https://polymarket.com',
          'Referer': 'https://polymarket.com/',
        },
        timeout: timeoutMs,
      }, res => {
        let data = '';
        res.on('data', c => data += c);
        res.on('end', () => {
          if (res.statusCode === 429 || res.statusCode >= 500) {
            if (n < retries) return setTimeout(() => attempt(n + 1), 1000 * (n + 1));
          }
          if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`));
          try { resolve(JSON.parse(data)); }
          catch(e) { reject(new Error('JSON parse: ' + data.slice(0, 100))); }
        });
      });
      req.on('error', err => {
        if (n < retries) return setTimeout(() => attempt(n + 1), 1000 * (n + 1));
        reject(err);
      });
      req.on('timeout', () => {
        req.destroy();
        if (n < retries) return setTimeout(() => attempt(n + 1), 1000 * (n + 1));
        reject(new Error('Timeout'));
      });
      req.end();
    };
    attempt(0);
  });
}

// ── CHAINLINK PRICES via Polymarket RTDS WebSocket ───────────
// Polymarket resolves crypto markets using Chainlink oracles.
// Their RTDS WebSocket provides the SAME Chainlink prices in real-time.
// No API key needed. This is the authoritative price source.
//
// CRITICAL: The "Price to Beat" (refPrice) for each window is the
// FIRST Chainlink price at the window boundary timestamp.
// We capture this automatically by tracking window starts.
const CHAINLINK_SYMBOLS = {
  BTC: 'btc/usd',
  ETH: 'eth/usd',
  SOL: 'sol/usd',
  XRP: 'xrp/usd',
};

const AVAILABLE_ASSETS = Object.keys(CHAINLINK_SYMBOLS);

// Active assets — controlled by client via WS
let activeAssets = ['BTC', 'ETH', 'SOL', 'XRP'];
let activeTimeframes = ['5m'];

const ASSET_PRICES = {};  // { BTC: { price, prev, updatedAt } }

// Track the first Chainlink price at each window boundary
// Key: slug (e.g. "btc-updown-5m-1775979000") → refPrice
const WINDOW_REF_PRICES = {};
const TF_SECS = { '5m': 300, '15m': 900, '1h': 3600 };

function captureRefPrices(asset, price) {
  // For each active timeframe, check if we need to capture a refPrice
  const nowSec = Math.floor(Date.now() / 1000);

  // CRITICAL: Round refPrice the same way Polymarket rounds "Price to Beat"
  // Each asset has different decimal precision on Polymarket:
  //   BTC → $71,127.00 (2 decimals)
  //   ETH → $2,196.29 (2 decimals)  
  //   SOL → $82.06 (2 decimals)
  //   XRP → $1.3315 (4 decimals)
  // Rule: use the raw Chainlink price WITHOUT rounding
  // The Chainlink RTDS WebSocket already provides the exact price Polymarket uses
  const roundedPrice = price; // NO rounding — use exact Chainlink price

  for (const tf of activeTimeframes) {
    const sec = TF_SECS[tf];
    if (!sec) continue;
    const windowStart = Math.floor(nowSec / sec) * sec;
    const slug = `${asset.toLowerCase()}-updown-${tf}-${windowStart}`;

    // Only capture if we haven't captured this window yet
    // and we're within the first 3 seconds of the window
    if (!WINDOW_REF_PRICES[slug] && (nowSec - windowStart) < 5) {
      WINDOW_REF_PRICES[slug] = roundedPrice;
      console.log(`[RefPrice] ✓ ${slug} → $${roundedPrice} (raw: $${price}, t+${nowSec - windowStart}s)`);

      const mkt = STATE.marketsBySlug.get(slug);
      if (mkt) {
        mkt.refPrice = roundedPrice;
        mkt.refPriceEstimated = false;
      }
    }
  }

  // Cleanup old entries (older than 30 minutes)
  for (const key of Object.keys(WINDOW_REF_PRICES)) {
    const parts = key.match(/-(\d+)$/);
    if (parts && nowSec - parseInt(parts[1]) > 1800) {
      delete WINDOW_REF_PRICES[key];
    }
  }
}

// ── Polymarket RTDS WebSocket for Chainlink prices ───────────
import WebSocket from 'ws';

let rtdsWs = null;
let rtdsActive = false;
let rtdsReconnectDelay = 1000;
let rtdsLastDataTs = 0;

function connectChainlinkStream() {
  if (rtdsWs) {
    try { rtdsWs.terminate(); } catch(e) {}
    rtdsWs = null;
  }

  console.log('[Chainlink] Conectando a Polymarket RTDS WebSocket...');

  try {
    rtdsWs = new WebSocket('wss://ws-live-data.polymarket.com');
  } catch(e) {
    console.log('[Chainlink] Error creando WebSocket:', e.message);
    rtdsReconnectDelay = Math.min(rtdsReconnectDelay * 2, 30000);
    setTimeout(connectChainlinkStream, rtdsReconnectDelay);
    return;
  }

  rtdsWs.on('open', () => {
    rtdsActive = true;
    rtdsReconnectDelay = 1000;
    console.log('[Chainlink] WebSocket RTDS conectado. Suscribiendo a precios...');

    // Subscribe to ALL chainlink crypto prices
    rtdsWs.send(JSON.stringify({
      action: 'subscribe',
      subscriptions: [{
        topic: 'crypto_prices_chainlink',
        type: '*',
        filters: '',
      }],
    }));
  });

  rtdsWs.on('message', (data) => {
    try {
      const msg = JSON.parse(data.toString());

      if (msg.topic === 'crypto_prices_chainlink' && msg.payload) {
        rtdsLastDataTs = Date.now();
        const symbol = msg.payload.symbol; // e.g. "btc/usd"
        const price = msg.payload.value;

        // Find asset by chainlink symbol
        const asset = Object.entries(CHAINLINK_SYMBOLS).find(([, s]) => s === symbol)?.[0];
        if (asset && price > 0) {
          const prev = ASSET_PRICES[asset];
          ASSET_PRICES[asset] = {
            price: price,
            prev: prev ? prev.price : null,
            updatedAt: Date.now(),
            source: 'chainlink',
          };

          // Capture refPrice at window boundaries
          captureRefPrices(asset, price);
        }
      }
    } catch(e) {}
  });

  // Send PING every 5 seconds as required by RTDS docs
  const pingInterval = setInterval(() => {
    if (rtdsWs && rtdsWs.readyState === WebSocket.OPEN) {
      try { rtdsWs.send('PING'); } catch(e) {}
    } else {
      clearInterval(pingInterval);
    }
  }, 5000);

  rtdsWs.on('close', () => {
    rtdsActive = false;
    clearInterval(pingInterval);
    console.log('[Chainlink] WebSocket cerrado — reconectando...');
    setTimeout(connectChainlinkStream, rtdsReconnectDelay);
  });

  rtdsWs.on('error', (err) => {
    rtdsActive = false;
    clearInterval(pingInterval);
    console.log('[Chainlink] Error:', err.message);
    rtdsReconnectDelay = Math.min(rtdsReconnectDelay * 2, 30000);
    setTimeout(connectChainlinkStream, rtdsReconnectDelay);
  });
}

function startChainlinkHealthCheck() {
  setInterval(() => {
    if (rtdsActive && Date.now() - rtdsLastDataTs > 15000) {
      console.log('[Chainlink] Sin datos en 15s — reconectando...');
      rtdsActive = false;
      connectChainlinkStream();
    }
  }, 5000);
}

// ── POLYMARKET ───────────────────────────────────────────────
function currentSlotTs(intervalSec) {
  return Math.floor(Math.floor(Date.now() / 1000) / intervalSec) * intervalSec;
}

const TF_SECONDS = { '5m': 300, '15m': 900, '1h': 3600 };
const STATE = {
  marketsBySlug: new Map(),
  lastPolyFetch: 0,
  openBetSlugs: new Set(),
};

function extractRefPrice(m) {
  for (const field of ['strikePrice','startPrice','initialValue','initialPrice','startValue','resolutionPrice','referencePrice','benchmarkPrice','targetPrice']) {
    const v = m[field];
    if (v !== null && v !== undefined) { const n = parseFloat(v); if (!isNaN(n) && n > 0) return { price: n, estimated: false }; }
  }
  const texts = [m.question, m.title, m.description, m.name].filter(Boolean);
  const patterns = [
    /(?:above|below|over|under|exceed|reach|hit|at)\s*\$\s*([\d,]+(?:\.\d+)?)/i,
    /\$\s*([\d,]+(?:\.\d+)?)\s*(?:or above|or below|or higher|or lower)/i,
    /price.*?\$\s*([\d,]+(?:\.\d+)?)/i,
    /\$\s*([\d,]+(?:\.\d+)?)/,
  ];
  for (const text of texts) {
    for (const re of patterns) {
      const match = text.match(re);
      if (match) { const n = parseFloat(match[1].replace(/,/g, '')); if (!isNaN(n) && n > 0.5) return { price: n, estimated: false }; }
    }
  }
  return { price: null, estimated: false };
}

async function fetchMarketBySlug(slug) {
  try {
    const data = await get(`https://gamma-api.polymarket.com/markets?slug=${slug}`, 6000, 1);
    const arr = Array.isArray(data) ? data : (data.data || []);
    const m = arr.find(x => x.slug === slug);
    if (!m) return null;

    let upTokenId = null, downTokenId = null;
    try { const tokens = typeof m.clobTokenIds === 'string' ? JSON.parse(m.clobTokenIds) : (m.clobTokenIds || []); upTokenId = tokens[0] || null; downTokenId = tokens[1] || null; } catch(e) {}

    let upOdds = 0.5, downOdds = 0.5;
    try { const prices = typeof m.outcomePrices === 'string' ? JSON.parse(m.outcomePrices) : (m.outcomePrices || []); upOdds = parseFloat(prices[0]) || 0.5; downOdds = parseFloat(prices[1]) || (1 - upOdds); } catch(e) {}

    const { price: refPrice, estimated: refPriceEstimated } = extractRefPrice(m);

    // PRIORITY: Use Chainlink-captured refPrice if available (this is the EXACT "Price to Beat")
    const chainlinkRef = WINDOW_REF_PRICES[slug];
    const finalRefPrice = chainlinkRef || refPrice || null;
    const finalRefEstimated = chainlinkRef ? false : refPriceEstimated;

    // Extract negRisk and tickSize for live trading
    let negRisk = false, tickSize = '0.01';
    try { negRisk = m.negRisk === true || m.negRisk === 'true'; } catch(e) {}
    try { if (m.tickSize) tickSize = String(m.tickSize); } catch(e) {}

    return {
      slug, marketId: m.id, conditionId: m.conditionId || null,
      question: m.question || m.title || slug,
      refPrice: finalRefPrice, refPriceEstimated: finalRefEstimated,
      upTokenId, downTokenId,
      upOdds: parseFloat(upOdds.toFixed(4)), downOdds: parseFloat(downOdds.toFixed(4)),
      endTs: m.endDate ? Math.floor(new Date(m.endDate).getTime() / 1000) : null,
      active: !m.closed && m.active !== false,
      lastUpdated: Date.now(),
      resolved: m.resolved || m.closed || false,
      resolvedOutcome: null,
      negRisk, tickSize,
    };
  } catch(e) { return null; }
}

async function fetchClobPrice(tokenId) {
  if (!tokenId) return null;
  try { const d = await get(`https://clob.polymarket.com/price?token_id=${tokenId}&side=buy`, 4000); return parseFloat(d.price); }
  catch(e) {
    try { const d = await get(`https://clob.polymarket.com/midpoint?token_id=${tokenId}`, 4000); return parseFloat(d.mid || d.midpoint || d.price); }
    catch(e2) { return null; }
  }
}

async function discoverMarkets() {
  const assetsLower = activeAssets.map(a => a.toLowerCase());

  for (const asset of assetsLower) {
    for (const [tf, sec] of Object.entries(TF_SECONDS)) {
      if (!activeTimeframes.includes(tf)) continue;
      const slotTs = currentSlotTs(sec);
      const slugsToTry = [`${asset}-updown-${tf}-${slotTs}`, `${asset}-updown-${tf}-${slotTs + sec}`];
      for (const s of slugsToTry) {
        const existing = STATE.marketsBySlug.get(s);
        if (existing && existing.active && Date.now() - existing.lastUpdated < 60000) break;

        const m = await fetchMarketBySlug(s);
        if (m && m.active) {
          m.asset = asset.toUpperCase();
          m.tf = tf;
          m.sec = sec;
          const prev = STATE.marketsBySlug.get(s);
          if (prev && !m.refPrice && prev.refPrice) { m.refPrice = prev.refPrice; m.refPriceEstimated = prev.refPriceEstimated; }
          STATE.marketsBySlug.set(s, m);
          const pRef = m.refPrice ? `$${m.refPrice}` : '?';
          console.log(`[Poly] ${s} | ref=${pRef} | UP ${(m.upOdds*100).toFixed(1)}c DOWN ${(m.downOdds*100).toFixed(1)}c`);
          break;
        }
      }
      await new Promise(r => setTimeout(r, 150));
    }
  }

  // Wide discovery fallback
  if ([...STATE.marketsBySlug.values()].filter(m => m.active).length === 0) {
    await discoverMarketsWide();
  }

  // Cleanup expired without open bets
  const nowSec = Math.floor(Date.now() / 1000);
  for (const [slug, mkt] of STATE.marketsBySlug) {
    if (mkt.endTs && nowSec > mkt.endTs + 120 && !STATE.openBetSlugs.has(slug)) {
      STATE.marketsBySlug.delete(slug);
    }
  }
  STATE.lastPolyFetch = Date.now();
}

async function discoverMarketsWide() {
  try {
    let allMarkets = [];
    for (const offset of [0, 50, 100]) {
      const d = await get(`https://gamma-api.polymarket.com/markets?active=true&closed=false&limit=50&offset=${offset}&order=endDate&ascending=true`, 10000, 1);
      const arr = Array.isArray(d) ? d : (d.data || []);
      allMarkets = allMarkets.concat(arr);
      if (!arr.length) break;
    }
    const assetsLower = activeAssets.map(a => a.toLowerCase());
    for (const m of allMarkets) {
      const slug = m.slug || '';
      const match = slug.match(/^(btc|eth|sol|xrp|bnb|doge)-updown-(5m|15m|1h)-\d+$/);
      if (!match || m.closed) continue;
      if (!assetsLower.includes(match[1])) continue;
      if (!activeTimeframes.includes(match[2])) continue;

      let upOdds = 0.5, downOdds = 0.5;
      try { const prices = typeof m.outcomePrices === 'string' ? JSON.parse(m.outcomePrices) : (m.outcomePrices || []); upOdds = parseFloat(prices[0]) || 0.5; downOdds = parseFloat(prices[1]) || (1 - upOdds); } catch(e) {}
      let upTokenId = null, downTokenId = null;
      try { const tokens = typeof m.clobTokenIds === 'string' ? JSON.parse(m.clobTokenIds) : (m.clobTokenIds || []); upTokenId = tokens[0]; downTokenId = tokens[1]; } catch(e) {}
      const { price: refPrice, estimated: refPriceEstimated } = extractRefPrice(m);
      let negRisk = false, tickSize = '0.01';
      try { negRisk = m.negRisk === true; } catch(e) {}
      try { if (m.tickSize) tickSize = String(m.tickSize); } catch(e) {}

      const mkt = {
        slug, marketId: m.id, conditionId: m.conditionId || null,
        asset: match[1].toUpperCase(), tf: match[2], sec: TF_SECONDS[match[2]],
        question: m.question || m.title || slug,
        refPrice, refPriceEstimated, upTokenId, downTokenId,
        upOdds: parseFloat(upOdds.toFixed(4)), downOdds: parseFloat(downOdds.toFixed(4)),
        endTs: m.endDate ? Math.floor(new Date(m.endDate).getTime() / 1000) : null,
        active: true, lastUpdated: Date.now(), resolved: false, resolvedOutcome: null,
        negRisk, tickSize,
      };
      const existing = STATE.marketsBySlug.get(slug);
      if (!existing || Date.now() - existing.lastUpdated > 30000) STATE.marketsBySlug.set(slug, mkt);
    }
  } catch(e) { console.log('[Poly WIDE] Error:', e.message); }
}

async function refreshClobOdds() {
  const nowSec = Math.floor(Date.now() / 1000);
  for (const [, m] of STATE.marketsBySlug) {
    if (!m.upTokenId || (m.endTs && nowSec > m.endTs + 30)) continue;
    try {
      const p = await fetchClobPrice(m.upTokenId);
      if (p !== null && !isNaN(p) && p > 0 && p < 1) { m.upOdds = parseFloat(p.toFixed(4)); m.downOdds = parseFloat((1 - p).toFixed(4)); m.lastUpdated = Date.now(); }
    } catch(e) {}
    await new Promise(r => setTimeout(r, 80));
  }
}

async function fetchResolution(slug) {
  try {
    const data = await get(`https://gamma-api.polymarket.com/markets?slug=${slug}`, 8000, 2);
    const arr = Array.isArray(data) ? data : (data.data || []);
    const m = arr.find(x => x.slug === slug);
    if (!m) return null;
    if (m.resolved || m.closed) {
      let outcome = null;
      try {
        const prices = typeof m.outcomePrices === 'string' ? JSON.parse(m.outcomePrices) : (m.outcomePrices || []);
        const upPrice = parseFloat(prices[0]) || 0;
        if (upPrice > 0.9) outcome = 'UP';
        else if (upPrice < 0.1) outcome = 'DOWN';
      } catch(e) {}
      return { resolved: true, outcome };
    }
    return { resolved: false, outcome: null };
  } catch(e) {
    // Gamma API failed (403 geoblocked?) — try CLOB price as fallback
    try {
      const mkt = STATE.marketsBySlug.get(slug);
      if (mkt && mkt.upTokenId && mkt.endTs) {
        const nowSec = Math.floor(Date.now() / 1000);
        // Only use CLOB fallback if market has expired + 30s
        if (nowSec > mkt.endTs + 30) {
          const p = await get(`https://clob.polymarket.com/price?token_id=${mkt.upTokenId}&side=buy`, 4000, 1);
          const upPrice = parseFloat(p.price);
          if (upPrice > 0.9) return { resolved: true, outcome: 'UP' };
          if (upPrice < 0.1) return { resolved: true, outcome: 'DOWN' };
          // If odds are extreme enough (>85/<15), consider it resolved
          if (upPrice > 0.85) return { resolved: true, outcome: 'UP' };
          if (upPrice < 0.15) return { resolved: true, outcome: 'DOWN' };
        }
      }
    } catch(e2) {}
    return null;
  }
}

// ── WEBSOCKET ────────────────────────────────────────────────
const wsClients = new Set();

function wsHandshake(req, socket) {
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return false; }
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  return true;
}

function wsSend(socket, msg) {
  try {
    const data = Buffer.from(typeof msg === 'string' ? msg : JSON.stringify(msg));
    const len = data.length;
    let hdr;
    if (len < 126) hdr = Buffer.from([0x81, len]);
    else if (len < 65536) { hdr = Buffer.alloc(4); hdr[0]=0x81; hdr[1]=126; hdr.writeUInt16BE(len,2); }
    else { hdr = Buffer.alloc(10); hdr[0]=0x81; hdr[1]=127; hdr.writeBigUInt64BE(BigInt(len),2); }
    socket.write(Buffer.concat([hdr, data]));
  } catch(e) {}
}

function parseWsFrame(buf) {
  if (buf.length < 2) return { frame: null, consumed: 0 };
  const opcode = buf[0] & 0x0f;
  const masked = (buf[1] & 0x80) !== 0;
  let payloadLen = buf[1] & 0x7f;
  let offset = 2;
  if (payloadLen === 126) { if (buf.length < 4) return { frame: null, consumed: 0 }; payloadLen = buf.readUInt16BE(2); offset = 4; }
  else if (payloadLen === 127) { if (buf.length < 10) return { frame: null, consumed: 0 }; payloadLen = Number(buf.readBigUInt64BE(2)); offset = 10; }
  const totalLen = offset + (masked ? 4 : 0) + payloadLen;
  if (buf.length < totalLen) return { frame: null, consumed: 0 };
  let payload;
  if (masked) { const mask = buf.slice(offset, offset + 4); offset += 4; payload = Buffer.alloc(payloadLen); for (let i = 0; i < payloadLen; i++) payload[i] = buf[offset + i] ^ mask[i % 4]; }
  else payload = buf.slice(offset, offset + payloadLen);
  return { frame: { opcode, payload }, consumed: totalLen };
}

function buildPayload() {
  const markets = [];
  for (const [, m] of STATE.marketsBySlug) {
    if (!activeAssets.includes(m.asset)) continue;
    const cl = ASSET_PRICES[m.asset] || null;
    const clStale = cl && cl.updatedAt ? (Date.now() - cl.updatedAt > 5000) : true;
    markets.push({
      slug: m.slug, asset: m.asset, tf: m.tf, sec: m.sec,
      upOdds: m.upOdds, downOdds: m.downOdds, endTs: m.endTs,
      question: m.question,
      refPrice: WINDOW_REF_PRICES[m.slug] || m.refPrice || null,
      refPriceEstimated: WINDOW_REF_PRICES[m.slug] ? false : (m.refPriceEstimated || false),
      assetPrice: cl ? cl.price : null,
      assetPriceConf: null,
      assetPricePrev: cl ? cl.prev : null,
      clLive: !!cl && !clStale, clStale,
      resolved: m.resolved || false, resolvedOutcome: m.resolvedOutcome || null,
      // Live trading data
      upTokenId: m.upTokenId || null, downTokenId: m.downTokenId || null,
      negRisk: m.negRisk || false, tickSize: m.tickSize || '0.01',
    });
  }
  const BET_SIZE = parseFloat(process.env.BET_SIZE || '5');
  const MAX_BETS = parseInt(process.env.MAX_BETS || '12');
  const DAILY_STOP = parseFloat(process.env.DAILY_STOP || '20');
  
  return {
    type: 'update', ts: Date.now(), markets,
    rtdsActive, clPricesCount: Object.keys(ASSET_PRICES).length,
    serverUptime: process.uptime(),
    memoryMB: Math.round(process.memoryUsage().heapUsed / 1024 / 1024),
    mode: MODE,
    tradingReady,
    activeAssets,
    activeTimeframes,
    availableAssets: Object.keys(CHAINLINK_SYMBOLS),
    betSize: BET_SIZE,
    maxBets: MAX_BETS,
    dailyStop: DAILY_STOP,
  };
}

function broadcast(payload) {
  const msg = JSON.stringify(payload);
  for (const c of wsClients) { if (c.alive) wsSend(c.socket, msg); }
}

// ── TICK ──────────────────────────────────────────────────────
let tickCount = 0;

async function tick() {
  tickCount++;
  if (tickCount % 3 === 0 && STATE.marketsBySlug.size > 0) {
    try { await refreshClobOdds(); } catch(e) {}
  }

  const now = Date.now();
  const nowSec = Math.floor(now / 1000);
  const needsRefresh = now - STATE.lastPolyFetch > 90000;
  const anyExpired = [...STATE.marketsBySlug.values()].some(m => m.active && m.endTs && nowSec > m.endTs + 30);

  if (needsRefresh || anyExpired || STATE.marketsBySlug.size === 0) {
    try { await discoverMarkets(); } catch(e) { console.log('[Tick] Error:', e.message); }
  }

  // Fetch resolution for expired markets with open bets
  for (const slug of STATE.openBetSlugs) {
    const mkt = STATE.marketsBySlug.get(slug);
    if (mkt && mkt.endTs && nowSec > mkt.endTs + 10 && !mkt.resolved) {
      try {
        const res = await fetchResolution(slug);
        if (res && res.resolved) { mkt.resolved = true; mkt.resolvedOutcome = res.outcome; console.log(`[Resolve] ${slug} → ${res.outcome || 'unknown'}`); }
      } catch(e) {}
    }
  }

  broadcast(buildPayload());
}

// ── HTTP SERVER ──────────────────────────────────────────────
const server = http.createServer(async (req, res) => {
  const pathname = new URL(req.url, `http://localhost:${PORT}`).pathname;
  const cors = () => { res.setHeader('Access-Control-Allow-Origin', '*'); res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS'); res.setHeader('Access-Control-Allow-Headers', 'Content-Type'); };
  if (req.method === 'OPTIONS') { cors(); res.writeHead(204); res.end(); return; }

  // API: Update trading parameters at runtime
  if (pathname === '/api/params' && req.method === 'POST') {
    cors();
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      try {
        const params = JSON.parse(body);
        if (params.betSize !== undefined) process.env.BET_SIZE = String(params.betSize);
        if (params.maxBets !== undefined) process.env.MAX_BETS = String(params.maxBets);
        if (params.dailyStop !== undefined) process.env.DAILY_STOP = String(params.dailyStop);
        console.log(`[Params] Actualizado: betSize=$${process.env.BET_SIZE} maxBets=${process.env.MAX_BETS} dailyStop=$${process.env.DAILY_STOP}`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
      } catch(err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // API: Place real order (called by client in live mode)
  if (pathname === '/api/trade' && req.method === 'POST') {
    cors();
    let body = '';
    req.on('data', c => body += c);
    req.on('end', async () => {
      try {
        const params = JSON.parse(body);
        if (MODE !== 'live' || !tradingReady) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'Not in live mode or trading not ready', mode: MODE }));
          return;
        }
        const result = await placeRealOrder(
          params.tokenId, params.price, params.size,
          params.side, params.negRisk, params.tickSize
        );
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch(err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  if (pathname === '/api/status') {
    cors(); res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, uptime: process.uptime(), markets: STATE.marketsBySlug.size, wsClients: wsClients.size, rtdsActive, mode: MODE, tradingReady, activeAssets }));
    return;
  }

  // API: Verify bet result via Polymarket API
  if (pathname === '/api/verify' && req.method === 'POST') {
    cors();
    let body = '';
    req.on('data', c => body += c);
    req.on('end', async () => {
      try {
        const { slug, dir } = JSON.parse(body);
        const result = await verifyBetResult(slug, dir);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result || { resolved: false }));
      } catch(err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  if (pathname === '/api/markets') {
    cors(); res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify([...STATE.marketsBySlug.values()]));
    return;
  }

  let fp = pathname === '/' ? '/index.html' : pathname;
  fp = path.join(__dirname, fp);
  fs.readFile(fp, (err, data) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    const mime = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css' }[path.extname(fp)] || 'text/plain';
    cors(); res.writeHead(200, { 'Content-Type': mime }); res.end(data);
  });
});

server.on('upgrade', (req, socket) => {
  if (req.url !== '/ws') { socket.destroy(); return; }
  if (!wsHandshake(req, socket)) return;
  const client = { socket, alive: true, buffer: Buffer.alloc(0) };
  wsClients.add(client);
  console.log(`[WS] +1 cliente (total: ${wsClients.size})`);
  if (STATE.marketsBySlug.size > 0) wsSend(socket, JSON.stringify(buildPayload()));

  socket.on('data', buf => {
    client.buffer = Buffer.concat([client.buffer, buf]);
    while (client.buffer.length >= 2) {
      const { frame, consumed } = parseWsFrame(client.buffer);
      if (!frame) break;
      client.buffer = client.buffer.slice(consumed);
      if (frame.opcode === 0x08) { client.alive = false; wsClients.delete(client); socket.destroy(); return; }
      if (frame.opcode === 0x09) { try { socket.write(Buffer.from([0x8A, 0x00])); } catch(e) {} continue; }
      if (frame.opcode === 0x0A) continue;
      if (frame.opcode === 0x01) {
        try {
          const msg = JSON.parse(frame.payload.toString());
          if (msg.type === 'openBets' && Array.isArray(msg.slugs)) STATE.openBetSlugs = new Set(msg.slugs);
          if (msg.type === 'setAssets' && Array.isArray(msg.assets)) {
            activeAssets = msg.assets.filter(a => CHAINLINK_SYMBOLS[a]);
            console.log(`[WS] Assets activos: ${activeAssets.join(', ')}`);
          }
          if (msg.type === 'setTimeframes' && Array.isArray(msg.timeframes)) {
            activeTimeframes = msg.timeframes.filter(tf => TF_SECONDS[tf]);
            console.log(`[WS] Timeframes activos: ${activeTimeframes.join(', ')}`);
          }
        } catch(e) {}
      }
    }
    if (client.buffer.length > 100000) client.buffer = Buffer.alloc(0);
  });
  socket.on('close', () => { client.alive = false; wsClients.delete(client); });
  socket.on('error', () => { client.alive = false; wsClients.delete(client); });
});

setInterval(() => {
  for (const c of wsClients) {
    if (!c.alive) { wsClients.delete(c); continue; }
    try { c.socket.write(Buffer.from([0x89, 0x00])); } catch(e) { c.alive = false; wsClients.delete(c); }
  }
}, 30000);

server.listen(PORT, '127.0.0.1', async () => {
  console.log('');
  console.log('╔══════════════════════════════════════════════════════════╗');
  console.log(`║  CRYPTOBOT v12 — ${MODE === 'live' ? '🔴 LIVE TRADING' : '📄 PAPER TRADING'}                     ║`);
  console.log('╠══════════════════════════════════════════════════════════╣');
  console.log(`║  HTTP  : http://localhost:${PORT}                            ║`);
  console.log(`║  WS    : ws://localhost:${PORT}/ws                           ║`);
  console.log(`║  Assets: ${activeAssets.join(', ').padEnd(45)}║`);
  console.log('╚══════════════════════════════════════════════════════════╝');

  await initTrading();

  connectChainlinkStream();
  startChainlinkHealthCheck();

  console.log('\n[Init] Buscando mercados en Polymarket...');
  await discoverMarkets();
  console.log('[Init] Listo.\n');

  setInterval(tick, 2000);

  // Auto-open browser
  const { exec } = await import('child_process');
  exec(`open http://localhost:${PORT}`);
});

process.on('SIGINT', () => { console.log('\n[Server] Bye.'); process.exit(0); });
