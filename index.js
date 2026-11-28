Aşağıdaki kod, **STUPIDBANDS** eklenmiş `index.js` dosyasının tamamı. [GitHub’daki `index.js` editöründe](https://github.com/earthtravelers/versesales/edit/main/index.js) mevcut içeriğin tamamını seç, bu kodu yapıştır ve **Commit changes…** ile kaydet. Sözdizimi kontrolü geçti. Railway’e henüz dağıtılmadı.

```js
// STUPIDS (Verse) sales notification bot
// Watches the collection contracts on Ethereum and sends an email with the price for every sale:
//  - secondary sales of every collection,
//  - for collections with primary: true, also the first sale (the NFT being minted).
// Transfers without a payment (an owner moving an NFT to another wallet) are not sales and are not reported.
// Auction BIDS are not on Ethereum (Verse keeps them in its own system), so they cannot be reported.

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { ethers } = require('ethers');
const nodemailer = require('nodemailer');

// ---------- Settings ----------
// Collections to watch. The first one keeps the old single-collection settings (CONTRACT, COLLECTION_NAME,
// SALES_URL) so existing Railway variables still work.
const COLLECTIONS = [
  {
    contract: process.env.CONTRACT || '0x00c2d197bc6a99c916b0b6bc405c23186ede7f1b',
    name: process.env.COLLECTION_NAME || 'STUPIDS',
    url: process.env.SALES_URL || 'https://verse.works/series/stupids-by-demon-ego/activity',
    primary: false, // sold out: only secondary sales
  },
  {
    contract: process.env.REDUX_CONTRACT || '0x96ba5309724a41F2570f1174DBa8B5f7d070b2E4',
    name: process.env.REDUX_NAME || 'STUPIDS Redux',
    url: process.env.REDUX_SALES_URL || 'https://verse.works/series/stupids-redux-by-demon-ego',
    primary: true,  // sold by auction on Verse: the mint to the winner is reported too
  },
  {
    contract: '0x5e17930a9ccbcf73aa4d8def5fb5cb60c5660611',
    name: 'STUPIDBANDS',
    url: 'https://verse.works/series/stupidbands-by-demon-ego',
    primary: true,
    fixedPrice: true,
  },
].map((c) => ({ ...c, contract: c.contract.toLowerCase() }));
const byContract = new Map(COLLECTIONS.map((c) => [c.contract, c]));
const COLLECTION_NAME = COLLECTIONS[0].name;
const RPC_URL = process.env.RPC_URL || 'https://ethereum-rpc.publicnode.com';
const POLL_MS = Number(process.env.POLL_SECONDS || 60) * 1000;
const CONFIRMATIONS = 2;          // skip blocks that may still be reorganized
const MAX_RANGE = 2000;           // max block range per RPC getLogs call
const STATE_FILE = process.env.STATE_FILE || path.join(__dirname, 'state.json');
const ROYALTY_PCT = Number(process.env.ROYALTY_PCT || 10);            // your share of secondary sales

const MAIL_TO = process.env.MAIL_TO;
const RESEND_API_KEY = process.env.RESEND_API_KEY;
// Resend: without a verified domain it can only send to the address you signed up with.
const MAIL_FROM = process.env.MAIL_FROM || `${process.env.COLLECTION_NAME || 'STUPIDS'} Bot <onboarding@resend.dev>`;
const GMAIL_USER = process.env.GMAIL_USER;
const GMAIL_APP_PASSWORD = process.env.GMAIL_APP_PASSWORD;

if (!MAIL_TO || (!RESEND_API_KEY && !(GMAIL_USER && GMAIL_APP_PASSWORD))) {
  console.error('Missing settings: MAIL_TO and RESEND_API_KEY are required (or GMAIL_USER + GMAIL_APP_PASSWORD for Gmail).');
  process.exit(1);
}

const ZERO = '0x0000000000000000000000000000000000000000';

// ---------- Ethereum ----------
const provider = new ethers.JsonRpcProvider(RPC_URL, 1, { staticNetwork: true });
const iface = new ethers.Interface([
  'event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)',
]);
const TRANSFER_TOPIC = iface.getEvent('Transfer').topicHash;

// ---------- Email ----------
// Railway blocks SMTP outside the Pro plan, so the default is Resend (HTTPS API).
// Without RESEND_API_KEY, Gmail SMTP is used (e.g. when running on your own computer).
const gmail = RESEND_API_KEY ? null : nodemailer.createTransport({
  service: 'gmail',
  auth: { user: GMAIL_USER, pass: GMAIL_APP_PASSWORD },
  connectionTimeout: 20000,
});

async function deliver({ subject, text, html }) {
  if (RESEND_API_KEY) {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: MAIL_FROM, to: [MAIL_TO], subject, text, html }),
    });
    if (!res.ok) throw new Error(`Resend error ${res.status}: ${await res.text()}`);
    return;
  }
  await gmail.sendMail({ from: `"${COLLECTION_NAME} Bot" <${GMAIL_USER}>`, to: MAIL_TO, subject, text, html });
}

// ---------- State (remembers where it left off) ----------
function loadState() {
  let s;
  try {
    s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    s = { lastBlock: null, sent: [] };
  }
  return s;
}
function saveState() {
  state.sent = state.sent.slice(-1000);
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}
const state = loadState();

// ---------- Helpers ----------
const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const lc = (a) => (a || '').toLowerCase();
const WETH = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
const addrLink = (a) => `https://etherscan.io/address/${a}`;

const erc20 = new ethers.Interface([
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
]);
const tokenInfo = new Map([[WETH, { symbol: 'WETH', decimals: 18 }]]);
async function tokenMeta(addr) {
  if (!tokenInfo.has(addr)) {
    const c = new ethers.Contract(addr, erc20, provider);
    const [symbol, decimals] = await Promise.all([c.symbol().catch(() => '?'), c.decimals().catch(() => 18)]);
    tokenInfo.set(addr, { symbol, decimals: Number(decimals) });
  }
  return tokenInfo.get(addr);
}

const fmt = (wei, decimals) => {
  const s = ethers.formatUnits(wei, decimals);
  return s.includes('.') ? s.replace(/\.?0+$/, '') : s;
};

// The sale price is read from the transaction itself:
//  - Payer: whoever sent the transaction; if the seller sent it (accepting an offer), the buyer.
//  - ETH: the transaction value when the payer sent it. WETH etc.: token transfers out of the payer.
//  - Several NFTs in one transaction (sweep): the total is divided by the number of NFTs.
// No payment and the seller sent the transaction: not a sale but a wallet transfer -> null.
// A mint (seller = 0x0) is the first sale; without an on-chain payment it was paid on Verse.
async function salePrice(log, seller, buyer) {
  const contract = lc(log.address);
  const mint = lc(seller) === ZERO;
  const [tx, receipt] = await Promise.all([
    provider.getTransaction(log.transactionHash),
    provider.getTransactionReceipt(log.transactionHash),
  ]);
  const sender = lc(tx.from);
  const payer = sender === lc(seller) ? lc(buyer) : sender;

  const totals = new Map(); // 'ETH' | token address -> amount paid (bigint)
  if (sender === payer && tx.value > 0n) totals.set('ETH', tx.value);
  let items = 0;
  for (const l of receipt.logs) {
    if (l.topics[0] !== TRANSFER_TOPIC) continue;
    if (lc(l.address) === contract) {
      // count the NFTs of the same kind (mints or transfers) moved in this transaction
      if (l.topics.length === 4 && (lc(ethers.dataSlice(l.topics[1], 12)) === ZERO) === mint) items++;
      continue;
    }
    if (l.topics.length !== 3) continue; // ERC20: from/to indexed, amount in data
    if (lc(ethers.dataSlice(l.topics[1], 12)) !== payer) continue;
    const token = lc(l.address);
    totals.set(token, (totals.get(token) || 0n) + BigInt(l.data));
  }

  if (!totals.size) {
    if (mint) return { text: 'not on-chain (paid on Verse)', unknown: true, ethWei: 0n, others: {} };
    if (sender === lc(seller)) return null; // the owner moved the NFT to another wallet
    return { text: 'unknown (paid off-chain)', unknown: true, ethWei: 0n, others: {} };
  }
  items = Math.max(items, 1);
  const parts = [];
  let ethWei = 0n;
  const others = {};
  for (const [token, total] of totals) {
    const each = total / BigInt(items);
    if (token === 'ETH' || token === WETH) {
      ethWei += each;
      parts.push(`${fmt(each, 18)} ${token === 'ETH' ? 'ETH' : 'WETH'}`);
    } else {
      const t = await tokenMeta(token);
      parts.push(`${fmt(each, t.decimals)} ${t.symbol}`);
      others[t.symbol] = Number(ethers.formatUnits(each, t.decimals));
    }
  }
  return { text: parts.join(' + ') + (items > 1 ? ` (avg. of ${items} items bought together)` : ''), ethWei, others };
}

// ---------- USD ----------
// ETH/USD from the Chainlink price feed on Ethereum (same RPC, no API key). Cached 5 minutes.
const ETH_USD_FEED = '0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419';
const feed = new ethers.Contract(ETH_USD_FEED, [
  'function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)',
], provider);
let ethUsdCache = { at: 0, price: null };
async function ethUsd() {
  if (Date.now() - ethUsdCache.at < 5 * 60 * 1000) return ethUsdCache.price;
  try {
    const r = await feed.latestRoundData();
    ethUsdCache = { at: Date.now(), price: Number(r[1]) / 1e8 };
  } catch (err) {
    console.error('ETH/USD price unavailable:', err.message);
    ethUsdCache = { at: Date.now() - 4 * 60 * 1000, price: null }; // retry in a minute
  }
  return ethUsdCache.price;
}

const ethNum = (wei) => Number(ethers.formatEther(wei));
const fmtEth = (x) => `${x.toLocaleString('en-US', { maximumFractionDigits: 6 })} ETH`;
const fmtUsd = (x) => `$${x.toLocaleString('en-US', { minimumFractionDigits: x < 100 ? 2 : 0, maximumFractionDigits: x < 100 ? 2 : 0 })}`;
// "0.0013 ETH (≈ $3.50)", plus other tokens if the sale was paid in them
function amountLine(eth, others, usdPrice) {
  let s = fmtEth(eth) + (usdPrice ? ` (≈ ${fmtUsd(eth * usdPrice)})` : '');
  for (const [sym, x] of Object.entries(others)) s += ` + ${x.toLocaleString('en-US', { maximumFractionDigits: 2 })} ${sym}`;
  return s;
}

function scale(others, k) {
  return Object.fromEntries(Object.entries(others).map(([sym, x]) => [sym, x * k]));
}

// ---------- Notification ----------
async function sendSale(e) {
  // No NFT name: the on-chain token ID does not match the number in the NFT's name on Verse
  const c = e.collection;
  const link = c.url;
  const primary = !!e.primary;
  const usd = await ethUsd();
  const eth = ethNum(e.ethWei || 0n);
  const share = ROYALTY_PCT / 100;
  const priceLine = e.price + (usd && eth ? ` (≈ ${fmtUsd(eth * usd)})` : '');
  // Your share of THIS sale only (no running totals)
  const shareLine = e.unknown ? 'unknown (paid off-chain)' : amountLine(eth * share, scale(e.others || {}, share), usd);
  const subject = `${e.test ? '[TEST] ' : ''}${c.name} Collection Piece Sold ` +
    (primary && !c.fixedPrice
      ? (e.unknown ? 'at Auction' : `at Auction For ${e.price}`)
      : `For ${e.price}`);
  let kind = 'Sold on secondary';
  if (primary) {
    kind = c.fixedPrice ? 'Sold at fixed price (first sale)' : 'Sold at auction (first sale)';
  }
  const row = (label, value) =>
    `<tr><td style="color:#666;padding:4px 16px 4px 0;white-space:nowrap">${label}</td><td style="padding:4px 0">${value}</td></tr>`;
  const html = `
    <div style="font-family:Arial,sans-serif;max-width:520px">
      <h2 style="margin:0">${c.name}</h2>
      <div style="color:#666;margin:2px 0 14px">${kind}</div>
      ${e.test ? '<div style="color:#b45309;margin:0 0 14px">Test email: example price and addresses, not a real sale.</div>' : ''}
      <table style="font-size:14px;border-collapse:collapse">
        ${row('Sale Price:', `<b>${priceLine}</b>`)}
        ${row('Buyer:', `<a href="${addrLink(e.to)}" style="font-family:monospace">${short(e.to)}</a>`)}
        ${primary ? '' : row('Seller:', `<a href="${addrLink(e.from)}" style="font-family:monospace">${short(e.from)}</a>`)}
        ${row('Link:', `<a href="${link}">${link}</a>`)}
        ${primary ? '' : `<tr><td colspan="2" style="padding:8px 0 0"></td></tr>
        ${row(`Your ${ROYALTY_PCT}% share:`, `<b>${shareLine}</b>`)}`}
      </table>
    </div>`;
  const text = [
    c.name,
    kind,
    ...(e.test ? ['Test email: example price and addresses, not a real sale.'] : []),
    '',
    `Sale Price: ${priceLine}`,
    `Buyer: ${short(e.to)}`,
    ...(primary ? [] : [`Seller: ${short(e.from)}`]),
    `Link: ${link}`,
    ...(primary ? [] : ['', `Your ${ROYALTY_PCT}% share: ${shareLine}`]),
  ].join('\n');
  await deliver({ subject, text, html });
  console.log(`Email sent: ${subject}`);
}

// ---------- Watch loop ----------
async function poll() {
  const latest = await provider.getBlockNumber();
  const safe = latest - CONFIRMATIONS;

  if (state.lastBlock === null) {
    state.lastBlock = Number(process.env.START_BLOCK || safe);
    saveState();
    console.log(`Watching from block ${state.lastBlock}.`);
    return;
  }

  let from = state.lastBlock + 1;
  while (from <= safe) {
    const to = Math.min(from + MAX_RANGE - 1, safe);
    const logs = await provider.getLogs({ address: COLLECTIONS.map((c) => c.contract), topics: [TRANSFER_TOPIC], fromBlock: from, toBlock: to });

    for (const log of logs) {
      const key = `${log.transactionHash}:${log.index}`;
      if (state.sent.includes(key)) continue;
      const parsed = iface.parseLog(log);
      const collection = byContract.get(lc(log.address));
      if (!parsed || !collection) continue;
      const mint = lc(parsed.args.from) === ZERO;
      if (mint && !collection.primary) continue; // sold-out collection: secondary sales only
      const price = await salePrice(log, parsed.args.from, parsed.args.to);
      if (price) {
        // a failed email throws, so the block is retried; emails already sent are not repeated
        await sendSale({ collection, primary: mint, from: parsed.args.from, to: parsed.args.to, price: price.text,
                         ethWei: price.ethWei, others: price.others, unknown: price.unknown });
      } else {
        console.log(`Not a sale (wallet transfer), skipped: #${parsed.args.tokenId} ${log.transactionHash}`);
      }
      state.sent.push(key);
      saveState();
    }
    state.lastBlock = to;
    saveState();
    from = to + 1;
  }
}

async function main() {
  for (const c of COLLECTIONS) {
    console.log(`Watching ${c.name} (${c.contract})${c.fixedPrice ? ' — fixed-price first sales + secondary' : c.primary ? ' — auction sales + secondary' : ' — secondary sales'}`);
  }
  console.log(`Checking every ${POLL_MS / 1000} s.`);

  console.log(`Email via ${RESEND_API_KEY ? 'Resend' : 'Gmail SMTP'} → ${MAIL_TO}`);

  if ((process.env.TEST_MAIL || '').trim().toLowerCase() === 'true') {
    // Sample emails in the real format (example price and addresses): a secondary sale of the first
    // collection and a first sale of each collection with primary enabled
    try {
      const sample = { test: true, from: '0x1111111111111111111111111111111111111111',
                       to: '0x2222222222222222222222222222222222222222', price: '0.05 ETH', ethWei: ethers.parseEther('0.05') };
      await sendSale({ ...sample, collection: COLLECTIONS[0] });
      for (const c of COLLECTIONS.filter((x) => x.primary)) await sendSale({ ...sample, collection: c, primary: true, from: ZERO });
      console.log('Test emails sent.');
    } catch (err) {
      console.error('Test email failed:', err.message);
    }
  }

  for (;;) {
    try {
      await poll();
    } catch (err) {
      console.error('Error (will retry next round):', err.message);
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

if (require.main === module) main();

module.exports = { salePrice, sendSale, poll, _provider: provider, _state: state };
```
