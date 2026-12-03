// bot.js v3.18 — v3.17 + verifikasi klaim misi via API (kalau zayro tidak mencatat klaim, bot bilang jelas + screenshot bukti) + konfirmasi modal klaim + log tombol kartu misi. Update = git pull manual.
// Akun diatur di config.json lewat: npm run seed  dan  npm run add-key
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const { EmaCrossStrategy } = require('./strategy');
const VERSION = 'v3.18';

const config = require('./config.json');
const MARKET_COIN = { 'BTC-PERP': 'BTC', 'ETH-PERP': 'ETH', 'SOL-PERP': 'SOL', 'XRP-PERP': 'XRP' };
const COIN = MARKET_COIN[config.market] || 'BTC';
// Mode 'points' (default): farm poin dari hasil realised, rugi harian tidak menghentikan akun.
// Set "mode": "pnl" di config.json untuk perilaku lama (stop di maxDailyLossUsd).
const FARM = config.mode !== 'pnl';
// lightMode (default ON): parkir halaman di about:blank saat tidak ada posisi — chart live zayro makan CPU besar.
// Set "lightMode": false di config.json untuk perilaku lama (selalu di halaman trade).
const LIGHT = config.lightMode !== false;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
fs.mkdirSync(path.join(__dirname, 'errors'), { recursive: true });

const C = { g: '\x1b[32m', r: '\x1b[31m', y: '\x1b[33m', b: '\x1b[36m', dim: '\x1b[2m', x: '\x1b[0m', bold: '\x1b[1m' };
const fmt$ = (v) => '$' + Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const stripAnsi = (s) => String(s).replace(/\x1b\[[0-9;]*m/g, '');

let ethersLib = null;
try { ethersLib = require('ethers'); } catch (e) {}

// ---------- event & log file ----------
const events = [];
function pushEvent(text) {
  const t = new Date().toLocaleTimeString();
  events.unshift({ t, text });
  if (events.length > 14) events.pop();
  try { fs.appendFileSync(path.join(__dirname, 'bot-run.log'), '[' + t + '] ' + stripAnsi(text) + '\n'); } catch (e) {}
}

// ---------- akun ----------
function loadAccounts() {
  const list = [];
  if (Array.isArray(config.accounts)) {
    config.accounts.forEach((a, i) => {
      list.push({
        name: String(a.name || 'akun' + (i + 1)).replace(/[^a-zA-Z0-9_-]/g, ''),
        seedPhrase: (a.seedPhrase || '').trim() || null,
        privateKey: (a.privateKey || '').trim() || null,
      });
    });
  } else if (typeof config.seedPhrase === 'string' && config.seedPhrase.trim().split(/\s+/).length >= 12) {
    list.push({ name: 'akun1', seedPhrase: config.seedPhrase.trim(), privateKey: null });
  }
  return list.filter((a) => a.seedPhrase || a.privateKey);
}

function deriveWallet(a) {
  if (a.seedPhrase) {
    const mn = ethersLib.Mnemonic.fromPhrase(a.seedPhrase);
    return ethersLib.HDNodeWallet.fromMnemonic(mn, "m/44'/60'/0'/0/0");
  }
  let pk = a.privateKey;
  if (!pk.startsWith('0x')) pk = '0x' + pk;
  return new ethersLib.Wallet(pk);
}

// ---------- pembersih disk ----------
// Chromium menumpuk cache tanpa batas di folder profil; screenshot error & log juga menumpuk.
// deep=true dipanggil saat startup (browser belum jalan), deep=false tiap 6 jam saat bot jalan.
function diskCleanup(deep) {
  try {
    const subs = deep
      ? ['Default/Cache', 'Default/Code Cache', 'Default/GPUCache', 'Default/Service Worker/CacheStorage', 'Cache', 'Code Cache', 'GPUCache', 'ShaderCache', 'GrShaderCache', 'GraphiteDawnCache', 'Crashpad']
      : ['ShaderCache', 'GrShaderCache', 'GPUCache'];
    for (const f of fs.readdirSync(__dirname)) {
      if (!f.startsWith('zayro-profile-')) continue;
      for (const s of subs) { try { fs.rmSync(path.join(__dirname, f, s), { recursive: true, force: true }); } catch (e) {} }
    }
    // screenshot error: simpan 15 terbaru saja
    const errDir = path.join(__dirname, 'errors');
    if (fs.existsSync(errDir)) {
      const pngs = fs.readdirSync(errDir).filter((x) => x.endsWith('.png'))
        .map((x) => ({ x, t: fs.statSync(path.join(errDir, x)).mtimeMs }))
        .sort((a, b) => b.t - a.t);
      for (const p of pngs.slice(15)) { try { fs.unlinkSync(path.join(errDir, p.x)); } catch (e) {} }
    }
    // log: kalau lebih dari 10MB, simpan 1MB terakhir
    const log = path.join(__dirname, 'bot-run.log');
    if (fs.existsSync(log) && fs.statSync(log).size > 10 * 1024 * 1024) {
      const tail = fs.readFileSync(log, 'utf8').slice(-1024 * 1024);
      fs.writeFileSync(log, tail);
    }
  } catch (e) {}
}

// ---------- pasar & UI zayro ----------
async function getMidPrice(coin) {
  const res = await fetch('https://api.hyperliquid.xyz/info', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'l2Book', coin }),
  });
  if (!res.ok) throw new Error('Hyperliquid API error ' + res.status);
  const book = await res.json();
  const bestBid = parseFloat(book.levels[0][0].px);
  const bestAsk = parseFloat(book.levels[1][0].px);
  return (bestBid + bestAsk) / 2;
}

async function saveDebug(page, tag) {
  try {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    await page.screenshot({ path: path.join(__dirname, 'errors', tag + '-' + stamp + '.png'), fullPage: true });
    pushEvent(C.y + 'Tangkapan layar tersimpan di errors/ (' + tag + ')' + C.x);
  } catch (e) {}
}

async function clickButton(page, candidates, { scope = page, timeout = 4000 } = {}) {
  for (const name of candidates) {
    const btn = scope.getByRole('button', { name: new RegExp(name, 'i') }).first();
    try {
      await btn.waitFor({ state: 'visible', timeout });
      await btn.click({ timeout });
      return name;
    } catch (e) {}
  }
  throw new Error('Tombol tidak ditemukan: ' + candidates.join(' / '));
}

async function checkWalletConnected(page) {
  const connectBtn = page.getByRole('button', { name: /connect\s*wallet/i });
  return (await connectBtn.count()) === 0;
}

async function countOpenPositions(page) {
  const txt = await page.locator('body').innerText({ timeout: 10000 });
  const m = txt.match(/Positions\s*·\s*(\d+)/);
  return m ? parseInt(m[1], 10) : null;
}

// baca saldo akun dari header zayro (class "acct-bal", teks "12.34 USDC")
async function getBalance(page) {
  try {
    const txt = await page.locator('.acct-bal').first().innerText({ timeout: 4000 });
    const m = txt.match(/([0-9][0-9.,]*)/);
    if (!m) return null;
    const v = parseFloat(m[1].replace(/,/g, ''));
    return Number.isFinite(v) ? v : null;
  } catch (e) { return null; }
}

async function openPosition(page, side, accName) {
  await clickButton(page, [side === 'long' ? /^long$/i : /^short$/i]);
  const marginInput = page.locator('#margin');
  await marginInput.waitFor({ state: 'visible', timeout: 6000 });
  // margin otomatis: 90% saldo akun, tidak perlu edit config.json (matikan dengan "autoMargin": false)
  let margin = config.marginUsd;
  if (FARM && config.autoMargin !== false) {
    const bal = await getBalance(page);
    if (bal !== null && bal >= 1) {
      const MIN_MARGIN = 10; // zayro: tombol mati "Minimum margin is $10"
      margin = Math.floor(Math.max(bal * 0.9, Math.min(bal, MIN_MARGIN)) * 100) / 100;
      pushEvent(C.b + '[' + (accName || 'akun') + '] Margin otomatis ' + fmt$(margin) + ' dari saldo ' + fmt$(bal) + C.x);
    }
  }
  // isi margin via React native setter supaya state form pasti ter-update, lalu verifikasi
  await page.evaluate((v) => {
    const el = document.querySelector('#margin');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(el, String(v));
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }, margin);
  await sleep(500);
  const marginVal = await marginInput.inputValue().catch(() => '?');

  // BACA KONDISI FORM YANG SEBENARNYA — tidak ada nebak-nebak lagi
  const goBtns = page.locator('button.go');
  let cnt = await goBtns.count();
  const readButtons = async () => {
    const out = [];
    for (let i = 0; i < cnt && i < 8; i++) {
      try {
        const disabled = await goBtns.nth(i).isDisabled();
        const txt = (await goBtns.nth(i).innerText()).trim().replace(/\s+/g, ' ');
        out.push((disabled ? '[mati] ' : '') + txt);
      } catch (e) {}
    }
    return out;
  };
  let texts = await readButtons();
  pushEvent(C.b + 'Form: margin=' + marginVal + ' · tombol: [' + texts.join(' | ').slice(0, 150) + ']' + C.x);

  // WALLET LEPAS: form menampilkan "Connect wallet" -> reconnect dulu, lalu baca ulang
  if (texts.some((x) => /connect/i.test(x))) {
    pushEvent(C.y + '[' + (accName || 'akun') + '] Wallet lepas saat order — reconnect otomatis' + C.x);
    await ensureConnected(page, accName);
    await sleep(3000);
    cnt = await goBtns.count();
    texts = await readButtons();
    pushEvent(C.b + 'Form ulang: tombol: [' + texts.join(' | ').slice(0, 150) + ']' + C.x);
  }

  // SALDO KURANG: tombol mati "Minimum margin is $10" -> jangan spam retry, kasih tahu jelas
  const minBlock = texts.find((x) => /minimum margin/i.test(x));
  if (minBlock) throw new Error('SALDO KURANG: ' + minBlock.replace('[mati] ', '').trim());

  // pilih tombol utama: prioritas Buy/Sell (submit), lalu one-click, connect, funds
  let target = null;
  for (let i = 0; i < cnt; i++) {
    const b = goBtns.nth(i);
    try {
      if (await b.isDisabled()) continue;
      const txt = (await b.innerText()).toLowerCase();
      if (txt.includes('buy') || txt.includes('sell') || txt.includes('long') || txt.includes('short')) { target = b; break; }
    } catch (e) {}
  }
  if (!target) {
    for (let i = 0; i < cnt; i++) {
      const b = goBtns.nth(i);
      try {
        if (await b.isDisabled()) continue;
        const txt = (await b.innerText()).toLowerCase();
        if (txt.includes('one-click') || txt.includes('enable')) { target = b; break; }
      } catch (e) {}
    }
  }
  if (target) { await target.click({ timeout: 6000 }); return margin; }
  throw new Error('Tombol submit tidak ada/semua mati. Form: margin=' + marginVal + ' tombol=[' + texts.join(' | ').slice(0, 120) + ']');
}

async function closePosition(page) {
  await clickButton(page, [/^close$/i, /close position/i]);
}

// ---------- provider wallet (tanpa ekstensi) ----------
function providerJs(address) {
  return [
    "(() => {",
    "  const CHAIN = '0x' + (91342).toString(16);",
    "  const listeners = {};",
    "  let acc = null;",
    "  const P = {",
    "    isMetaMask: true,",
    "    request: async (args) => {",
    "      const m = args.method;",
    "      if (m === 'eth_requestAccounts') { acc = [window.__zkAddress]; try { P.emit('accountsChanged', acc); } catch (e) {} return acc; }",
    "      if (m === 'eth_accounts') return acc || [];",
    "      if (m === 'eth_chainId') return CHAIN;",
    "      if (m === 'net_version') return '91342';",
    "      if (m === 'wallet_addEthereumChain' || m === 'wallet_switchEthereumChain') { P.emit('chainChanged', CHAIN); return null; }",
    "      if (m === 'personal_sign') return window.__zkSign('personal', JSON.stringify(args.params));",
    "      if (m === 'eth_signTypedData_v4' || m === 'eth_signTypedData') return window.__zkSign('typed', JSON.stringify(args.params));",
    "      if (m === 'eth_sendTransaction') return window.__zkSign('send', JSON.stringify(args.params));",
    "      return window.__zkRpc(m, JSON.stringify(args.params || []));",
    "    },",
    "    on: (ev, cb) => { (listeners[ev] = listeners[ev] || []).push(cb); },",
    "    removeListener: (ev, cb) => { listeners[ev] = (listeners[ev] || []).filter((f) => f !== cb); },",
    "    emit: (ev, ...a) => { (listeners[ev] || []).forEach((cb) => { try { cb(...a); } catch (e) {} }); },",
    "  };",
    "  window.__zkAddress = '" + address + "';",
    "  window.ethereum = P;",
    "  window.dispatchEvent(new CustomEvent('ethereum#initialized', { detail: P }));",
    "  window.addEventListener('eip6963:requestProvider', () => {",
    "    window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: { info: { uuid: '11b8d3f2-1f4e-4d6a-9c2f-0a1b2c3d4e5f', name: 'MetaMask', rdns: 'io.metamask', icon: 'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg/%22/%3E' }, provider: P } }));",
    "  });",
    "})();",
  ].join('\n');
}

async function setupProvider(context, wallet, accName) {
  const RPC = new ethersLib.JsonRpcProvider('https://sepolia-rpc.giwa.io/');
  const zkSend = wallet.connect(RPC);
  await context.exposeBinding('__zkSign', async (source, kind, payloadJson) => {
    try {
      const params = JSON.parse(payloadJson || '[]');
      if (kind === 'personal') {
        let data = params[0];
        if (typeof data === 'string' && /^0x[a-fA-F0-9]{40}$/.test(data) && params[1]) data = params[1];
        const msg = typeof data === 'string' && data.startsWith('0x') ? ethersLib.getBytes(data) : String(data);
        return await wallet.signMessage(msg);
      }
      if (kind === 'typed') {
        let td = params[1];
        if (typeof td === 'string') td = JSON.parse(td);
        const types = JSON.parse(JSON.stringify(td.types || {}));
        delete types.EIP712Domain;
        return await wallet.signTypedData(td.domain || {}, types, td.message || td.value || {});
      }
      if (kind === 'send') {
        const tx = params[0] || {};
        const sent = await zkSend.sendTransaction({ to: tx.to, data: tx.data || '0x', value: tx.value || 0 });
        return sent.hash;
      }
      throw new Error('kind tak dikenal: ' + kind);
    } catch (e) {
      pushEvent(C.r + '[' + accName + '] Tanda tangan gagal: ' + String(e.message).slice(0, 100) + C.x);
      return null;
    }
  });
  await context.exposeBinding('__zkRpc', async (source, method, paramsJson) => {
    try { return await RPC.send(method, JSON.parse(paramsJson || '[]')); } catch (e) { return null; }
  });
  await context.addInitScript(providerJs(wallet.address));
}

async function ensureConnected(page, accName) {
  if (await checkWalletConnected(page)) return true;
  for (let i = 0; i < 10; i++) {
    try {
      const btn = page.locator('button:has-text("Connect")').first();
      if (await btn.isVisible({ timeout: 1500 })) { await btn.click(); }
    } catch (e) {}
    try {
      const mm = page.locator('text=MetaMask').first();
      if (await mm.isVisible({ timeout: 1200 })) { await mm.click(); }
    } catch (e) {}
    await sleep(2500);
    if (await checkWalletConnected(page)) return true;
  }
  await saveDebug(page, 'connect-gagal-' + accName);
  return false;
}

// ---------- riwayat trade ringkas per akun ----------
function lastTrades(tradesFile, n) {
  try {
    const lines = fs.readFileSync(tradesFile, 'utf8').trim().split('\n').filter(Boolean);
    return lines.slice(-n).map((l) => {
      const p = l.split(',');
      if (p.length < 8) return null;
      const pnl = parseFloat(p[7]);
      return '   ' + C.dim + p[0].slice(11, 19) + C.x + ' ' + (p[2] === 'long' ? C.g + 'LONG' : C.r + 'SHORT') + C.x +
        ' ' + fmt$(p[3]) + ' → ' + fmt$(p[4]) + ' ' + (pnl >= 0 ? C.g + '+$' + pnl.toFixed(2) : C.r + '-$' + Math.abs(pnl).toFixed(2)) + C.x + ' ' + C.dim + p[6] + C.x;
    }).filter(Boolean);
  } catch (e) { return []; }
}

// ---------- dashboard ----------
function render(price, runners, signalInfo) {
  const W = [];
  const bar = '═'.repeat(56);
  W.push('\x1b[2J\x1b[H');
  W.push(C.b + bar + C.x);
  W.push(C.bold + ' ZAYRO BOT' + C.x + '  ·  ' + (config.dryRun ? C.y + 'DRY RUN' + C.x : C.g + C.bold + 'LIVE (testnet)' + C.x) +
    '  ·  ' + C.dim + new Date().toLocaleTimeString() + C.x);
  W.push(' ' + COIN + ' ' + C.bold + fmt$(price) + C.x + '  ·  ' + signalInfo);
  W.push(C.b + bar + C.x);
  for (const r of runners) {
    const st = r.state;
    const pos = st.position;
    let posTxt;
    if (pos) {
      const movePct = ((price - pos.entry) / pos.entry) * 100 * (pos.side === 'long' ? 1 : -1) * config.leverage;
      posTxt = (pos.side === 'long' ? C.g + 'LONG' : C.r + 'SHORT') + C.x + ' @ ' + fmt$(pos.entry) +
        '  (' + (movePct >= 0 ? C.g : C.r) + (movePct >= 0 ? '+' : '') + movePct.toFixed(2) + '% modal' + C.x + ')';
    } else {
      posTxt = C.dim + '— tidak ada' + C.x;
    }
    const pnl = st.pnlToday || 0;
    W.push(' ' + C.bold + (r.acc.name + '').padEnd(10) + C.x + (r.connected ? C.g + 'AKTIF' + C.x : C.r + 'MATI ' + C.x) + (r.parked ? C.dim + ' [parkir]' + C.x : '') +
      ' · ' + posTxt + ' · hari ini: ' + (pnl >= 0 ? C.g : C.r) + fmt$(pnl) + C.x + C.dim + ' dari ' + (st.tradesToday || 0) + ' trade' + C.x +
      ' · poin: ' + C.bold + (st.points ?? '—') + C.x + (r.tradingPaused ? C.r + ' [poin trading DIJEDA zayro]' + C.x : '') + (st.stakedZayro ? C.dim + ' · stake ' + st.stakedZayro + ' ZAYRO' + C.x : ''));
    W.push(...lastTrades(r.tradesFile, 2));
  }
  W.push(C.b + bar + C.x);
  W.push(C.bold + ' EVENT TERAKHIR' + C.x + C.dim + '  (riwayat lengkap: bot-run.log, trades: trades-*.csv)' + C.x);
  if (!events.length) W.push(C.dim + ' (belum ada)' + C.x);
  for (const e of events) W.push(C.dim + ' ' + e.t + C.x + ' ' + e.text);
  W.push(C.dim + ' ─ berhenti: Ctrl+C · mode: ' + (FARM ? C.y + 'FARM POIN (untung/rugi diabaikan)' + C.x : 'pnl (rugi maks ' + fmt$(config.maxDailyLossUsd) + '/akun)') + C.x);
  console.log(W.join('\n'));
}

// ---------- poin, misi & staking ----------
async function fetchPoints(address) {
  try {
    const res = await fetch('https://zayro.trade/api-giwa/missions/' + address);
    if (!res.ok) return null;
    const j = await res.json();
    const ms = j.missions || [];
    const stt = (id) => (ms.find((x) => x.id === id) || {});
    return {
      points: j.points || 0,
      claimable: ms.filter((x) => !x.done && x.ready).map((x) => x.id),
      checkinDone: !!stt('checkin').done,
      stakedDone: !!stt('staked').done,
      firstTradeDone: !!stt('first-trade').done,
    };
  } catch (e) { return null; }
}

// status poin trading dari API resmi zayro (/api-giwa/points/<addr>):
// rules.tradingPaused=true berarti zayro menahan poin trading (0 poin walau volume jutaan dolar).
// docs zayro: 0.1 poin per $1 hasil realised tiap trade tutup (untung/rugi sama), cap 5000 poin/hari UTC.
async function fetchTradingStatus(address) {
  try {
    const res = await fetch('https://zayro.trade/api-giwa/points/' + address);
    if (!res.ok) return null;
    const j = await res.json();
    return {
      tradingPoints: j.tradingPoints || 0,
      earnedToday: j.earnedToday || 0,
      paused: !!(j.rules && j.rules.tradingPaused),
      dailyCap: (j.rules && j.rules.dailyCap) || 5000,
    };
  } catch (e) { return null; }
}

const SAFE_CLAIM_TITLES = [/check[\s-]?in/i, /keep zayro staked/i, /first trade/i];

// teks tombol misi yang aman diklik (dari kode PointsPage zayro):
// check-in = "Check in" (bukan "Claim"!), staked/session/first-trade = "Claim", one-click = "Turn on",
// notify = "Open X" lalu muncul "Claim". Misi X (post/quote/reply) pakai tombol lain, tidak tersentuh.
const CLAIM_BUTTON_TXT = /^(check in|claim|turn on)$/i;
const BUG_NOTE = 'Bug: the trade terminal silently goes stale when the tab stays open for many hours - it shows old prices and orders fail without a clear error until the page is reloaded. Repro: keep the trade tab open overnight, then try to place an order in the morning.';

async function clickClaimsInCard(card) {
  const clicked = [];
  for (let round = 0; round < 2; round++) {
    try {
      const btn = card.locator('button:not([disabled])').filter({ hasText: CLAIM_BUTTON_TXT }).first();
      if (await btn.count()) {
        const label = (await btn.innerText()).trim();
        await btn.click({ timeout: 3000 });
        clicked.push(label);
        await sleep(4000);
        // beberapa klaim membuka modal konfirmasi — coba tekan tombolnya
        try {
          const pg = card.page();
          const conf = pg.getByRole('button', { name: /^(confirm|submit|yes|ok|got it|continue|lanjut)$/i }).first();
          if (await conf.count()) { await conf.click({ timeout: 2500 }); await sleep(2500); }
        } catch (e) {}
        continue;
      }
      const link = card.locator('a').filter({ hasText: /^open x$/i }).first();
      if (await link.count()) {
        await link.click({ timeout: 3000 });
        clicked.push('Open X');
        await sleep(2500);
        continue;
      }
      break;
    } catch (e) { break; }
  }
  return clicked;
}

// matikan animasi/CSS transition halaman supaya render CPU turun (chart tetap jalan, tapi UI jadi ringan)
async function tamePage(page) {
  try { await page.emulateMedia({ reducedMotion: 'reduce' }); } catch (e) {}
  try {
    await page.addStyleTag({ content: '*,*::before,*::after{animation:none!important;transition:none!important}' });
  } catch (e) {}
}

// parkir halaman: about:blank = nyaris 0% CPU, dipakai saat tidak ada posisi
async function parkPage(r) {
  if (r.parked) return;
  try { await r.page.goto('about:blank'); } catch (e) {}
  r.parked = true;
}

// balik ke halaman trade (dipanggil saat butuh buka/tutup posisi)
async function goTrade(r) {
  try {
    await r.page.goto('https://zayro.trade/trade', { waitUntil: 'domcontentloaded' });
    await sleep(4000);
    await ensureConnected(r.page, r.acc.name);
    try { await clickButton(r.page, [config.market]); } catch (e) {}
    await tamePage(r.page);
  } catch (e) {}
  r.parked = false;
  r.lastReload = Date.now();
  r.lastSync = 0;
  r.lastConnCheck = 0;
}

async function backToTrade(r) {
  if (LIGHT && !r.state.position) { await parkPage(r); return; }
  try {
    await r.page.goto('https://zayro.trade/trade', { waitUntil: 'domcontentloaded' });
    await sleep(4000);
    await ensureConnected(r.page, r.acc.name);
    try { await clickButton(r.page, [config.market]); } catch (e) {}
    await tamePage(r.page);
  } catch (e) {}
  r.parked = false;
}

async function pointsPass(r) {
  try {
    await r.page.goto('https://zayro.trade/points', { waitUntil: 'domcontentloaded' });
    await sleep(5000);
    await ensureConnected(r.page, r.acc.name);
    await sleep(2000);
    const cards = r.page.locator('ul.ms-list > li');
    const n = await cards.count();
    let clicked = 0;
    for (let i = 0; i < n; i++) {
      const card = cards.nth(i);
      let title = '';
      try { title = await card.locator('.ms-title b').innerText({ timeout: 2000 }); } catch (e) {}
      const got = await clickClaimsInCard(card);
      for (const label of got) {
        clicked++;
        pushEvent(C.g + '[' + r.acc.name + '] Misi diklaim (' + (title || '?') + '): ' + label + C.x);
      }
      if (!got.length) {
        try {
          const btns = card.locator('button');
          const m = Math.min(await btns.count(), 4);
          const texts = [];
          for (let k = 0; k < m; k++) { try { texts.push((await btns.nth(k).innerText()).trim().replace(/\s+/g, ' ').slice(0, 30)); } catch (e) {} }
          if (texts.length) pushEvent(C.dim + '[' + r.acc.name + '] Kartu "' + (title || '?') + '" tanpa tombol klaim — tombol: ' + texts.join(' | ') + C.x);
        } catch (e) {}
      }
    }
    // verifikasi via API: kalau misi harian masih belum tercatat setelah klik, ulangi sekali lalu laporkan jelas
    const info0 = await fetchPoints(r.wallet.address);
    if (info0 && (!info0.checkinDone || !info0.stakedDone)) {
      pushEvent(C.y + '[' + r.acc.name + '] Check-in/staked belum tercatat di zayro — coba klik ulang' + C.x);
      for (let i = 0; i < n; i++) {
        try {
          const got2 = await clickClaimsInCard(cards.nth(i));
          for (const label of got2) pushEvent(C.g + '[' + r.acc.name + '] Misi diklaim (ulang): ' + label + C.x);
        } catch (e) {}
      }
      await sleep(3000);
      const info1 = await fetchPoints(r.wallet.address);
      if (info1 && (!info1.checkinDone || !info1.stakedDone)) {
        pushEvent(C.r + '[' + r.acc.name + '] KLAIM TIDAK TERCATAT di zayro (check-in: ' + (info1.checkinDone ? 'sudah' : 'belum') + ', staked: ' + (info1.stakedDone ? 'sudah' : 'belum') + ') — kemungkinan gangguan di sisi zayro, bukan bot. Bukti: errors/' + C.x);
        await saveDebug(r.page, 'claim-gagal-' + r.acc.name);
      }
    }
    // laporan bug otomatis, sekali per akun (misi "Report a bug", 5000 poin saat dikonfirmasi tim)
    if (!r.state.bugReported) {
      try {
        let bugCard = null;
        for (let i = 0; i < n; i++) {
          const card = cards.nth(i);
          let title = '';
          try { title = await card.locator('.ms-title b').innerText({ timeout: 1500 }); } catch (e) {}
          if (/report a bug/i.test(title || '')) { bugCard = card; break; }
        }
        if (bugCard) {
          const reportBtn = bugCard.locator('button', { hasText: /^report$/i }).first();
          if (await reportBtn.count()) {
            await reportBtn.click({ timeout: 3000 });
            await sleep(1500);
            const ta = bugCard.locator('textarea');
            if (await ta.count()) {
              await ta.fill(BUG_NOTE.slice(0, 500));
              await sleep(600);
              const submit = bugCard.locator('button.ms-go:not([disabled])', { hasText: /^submit$/i }).first();
              if (await submit.count()) {
                await submit.click({ timeout: 4000 });
                r.state.bugReported = true;
                pushEvent(C.g + '[' + r.acc.name + '] Laporan bug dikirim (misi 5000 poin, menunggu konfirmasi tim)' + C.x);
                await sleep(5000);
              }
            }
          }
        }
      } catch (e) {
        pushEvent(C.y + '[' + r.acc.name + '] Laporan bug gagal: ' + e.message.slice(0, 80) + C.x);
      }
    }
    const info = await fetchPoints(r.wallet.address);
    if (info) {
      r.state.points = info.points;
      pushEvent('[' + r.acc.name + '] Poin: ' + C.bold + info.points + C.x +
        ' · check-in: ' + (info.checkinDone ? C.g + 'sudah' + C.x : C.r + 'BELUM' + C.x) +
        ' · staked: ' + (info.stakedDone ? C.g + 'sudah' + C.x : C.y + 'belum' + C.x) +
        ' · first-trade: ' + (info.firstTradeDone ? C.g + 'sudah' + C.x : C.y + 'belum' + C.x));
      if (clicked === 0) {
        pushEvent(C.dim + '[' + r.acc.name + '] Pass Points: ' + n + ' misi terlihat, tidak ada yang perlu diklaim sekarang' +
          (n === 0 ? ' — daftar misi tidak ketemu (belum load?)' : '') + C.x);
      }
    }
  } catch (e) {
    pushEvent(C.y + '[' + r.acc.name + '] Pass Points gagal: ' + e.message.slice(0, 80) + C.x);
  }
  await backToTrade(r);
}

async function stakingPass(r) {
  try {
    await r.page.goto('https://zayro.trade/staking', { waitUntil: 'domcontentloaded' });
    await sleep(5000);
    await ensureConnected(r.page, r.acc.name);
    await sleep(2000);
    const body = await r.page.locator('body').innerText({ timeout: 10000 });
    const m = body.match(/In your wallet: ([0-9][0-9.,]*) ZAYRO/i);
    const walletZayro = m ? parseFloat(m[1].replace(/,/g, '')) : 0;
    const claimBtn = r.page.locator('button:not([disabled])', { hasText: /to your exchange balance/i }).first();
    if (await claimBtn.count()) {
      try {
        await claimBtn.click({ timeout: 3000 });
        pushEvent(C.g + '[' + r.acc.name + '] Hadiah USDC staking diklaim ke saldo' + C.x);
        await sleep(8000);
      } catch (e) {}
    }
    if (walletZayro > 0) {
      const maxBtn = r.page.locator('button', { hasText: /^max$/i }).first();
      try { await maxBtn.click({ timeout: 3000 }); } catch (e) {}
      const stakeBtn = r.page.locator('button.go:not([disabled])', { hasText: /stake zayro/i }).first();
      if (await stakeBtn.count()) {
        await stakeBtn.click({ timeout: 5000 });
        pushEvent(C.g + '[' + r.acc.name + '] Stake ' + walletZayro + ' ZAYRO dijalankan' + C.x);
        await sleep(12000);
      }
    } else {
      pushEvent(C.dim + '[' + r.acc.name + '] Tidak ada ZAYRO di wallet untuk di-stake' + C.x);
    }
    const body2 = await r.page.locator('body').innerText({ timeout: 10000 }).catch(() => '');
    const s2 = body2.match(/Your stake\s*\n?\s*([0-9][0-9.,]*)/i);
    if (s2) r.state.stakedZayro = parseFloat(s2[1].replace(/,/g, ''));
    if (r.state.stakedZayro) pushEvent('[' + r.acc.name + '] ZAYRO ter-stake: ' + r.state.stakedZayro + C.x);
  } catch (e) {
    pushEvent(C.y + '[' + r.acc.name + '] Pass Staking gagal: ' + e.message.slice(0, 80) + C.x);
  }
  await backToTrade(r);
}

async function pointsAndStakingPass(r) {
  await pointsPass(r);
  await stakingPass(r);
  r.lastPointsPass = Date.now();
}

// ---------- update versi (MANUAL) ----------
async function checkUpdate() {
  for (const url of ['https://raw.githubusercontent.com/tayankinsey/zayro-bot2/main/bot.js', 'https://cdn.jsdelivr.net/gh/tayankinsey/zayro-bot2@main/bot.js']) {
    try {
      const res = await fetch(url, { cache: 'no-store' });
      if (!res.ok) continue;
      const txt = await res.text();
      const m = txt.match(/const VERSION = '([^']+)'/);
      if (m) return m[1];
    } catch (e) {}
  }
  return null;
}

// update MANUAL sesuai permintaan pemilik: bot TIDAK git pull sendiri, hanya memberi tahu versi baru
function selfUpdateNotice(remote) {
  pushEvent(C.y + 'Versi baru ' + remote + ' ada di repo — git pull manual kapan saja (config.json tidak ikut tertimpa, aman)' + C.x);
}

// ---------- program utama ----------
(async () => {
  const accounts = loadAccounts();
  if (!accounts.length) { console.log('Tidak ada akun. Jalankan: npm run seed  atau  npm run add-key'); process.exit(1); }
  if (!ethersLib) { console.log('Butuh ethers: npm install ethers'); process.exit(1); }

  diskCleanup(true); // bersihkan cache profil browser lama SEBELUM browser dibuka

  // cek versi SEBELUM browser dibuka: kalau ada versi baru, hanya memberi tahu (git pull manual)
  {
    const remote0 = await checkUpdate();
    if (remote0 && remote0 !== VERSION) selfUpdateNotice(remote0);
  }

  const today = new Date().toISOString().slice(0, 10);
  const runners = [];
  for (const acc of accounts) {
    let wallet = null;
    try { wallet = deriveWallet(acc); } catch (e) { pushEvent(C.r + '[' + acc.name + '] Seed/kunci tidak valid: ' + e.message + C.x); continue; }
    try {
      const profileDir = path.join(__dirname, 'zayro-profile-' + acc.name);
      const context = await chromium.launchPersistentContext(profileDir, {
        headless: config.headless,
        viewport: { width: 1280, height: 900 },
        args: ['--disable-blink-features=AutomationControlled', '--disable-dev-shm-usage', '--disable-gpu', '--disable-software-rasterizer', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--mute-audio', '--force-prefers-reduced-motion'],
      });
      const page = context.pages()[0] || (await context.newPage());
      try {
        await context.route('**/*', (route) => {
          const t = route.request().resourceType();
          if (t === 'image' || t === 'font' || t === 'media') return route.abort();
          route.continue();
        });
      } catch (e) {}
      await setupProvider(context, wallet, acc.name);
      await page.goto('https://zayro.trade/trade', { waitUntil: 'domcontentloaded' });
      await sleep(4000);
      const connected = await ensureConnected(page, acc.name);
      if (connected) { try { await clickButton(page, [config.market]); } catch (e) {} }
      await tamePage(page);
      pushEvent('[' + acc.name + '] ' + (connected ? C.g + 'wallet terhubung ' + wallet.address : C.r + 'wallet GAGAL terhubung') + C.x);
      let st = null;
      try { st = JSON.parse(fs.readFileSync(path.join(__dirname, 'state-' + acc.name + '.json'), 'utf8')); } catch (e) {}
      const state = st || { position: null, dayLoss: 0, pnlToday: 0, tradesToday: 0, day: '' };
      if (state.day !== today) { state.day = today; state.dayLoss = 0; state.pnlToday = 0; state.tradesToday = 0; }
      runners.push({
        acc, wallet, context, page, connected, state, parked: false,
        strategy: new EmaCrossStrategy(config),
        stateFile: path.join(__dirname, 'state-' + acc.name + '.json'),
        tradesFile: path.join(__dirname, 'trades-' + acc.name + '.csv'),
      });
    } catch (e) {
      pushEvent(C.r + '[' + acc.name + '] Gagal menyiapkan browser: ' + e.message + C.x);
    }
  }
  if (!runners.length) { console.log('Tidak ada akun yang siap.'); process.exit(1); }

  const RELOAD_EVERY_MS = 2 * 60 * 60 * 1000; // halaman zayro di-reload tiap 2 jam supaya tidak basi
  const SYNC_EVERY_MS = 60 * 1000; // sinkron posisi dengan UI tiap 60 detik
  const POINTS_EVERY_MS = 6 * 60 * 60 * 1000; // klaim misi + stake ZAYRO tiap 6 jam
  const UPDATE_EVERY_MS = 60 * 60 * 1000; // cek versi baru di repo tiap 1 jam (hanya memberi tahu, git pull manual)
  const TRADING_STATUS_MS = 30 * 60 * 1000; // cek status poin trading zayro (dijeda/nyala) tiap 30 menit
  const DISK_EVERY_MS = 6 * 60 * 60 * 1000; // bersihkan cache browser tiap 6 jam
  let lastUpdateCheck = 0;
  let lastDiskCheck = 0;

  while (true) {
    try {
      if (fs.existsSync(path.join(__dirname, 'STOP'))) { console.log('File STOP ditemukan — bot berhenti.'); break; }
      // pembersih disk berkala
      if (!lastDiskCheck || Date.now() - lastDiskCheck > DISK_EVERY_MS) {
        lastDiskCheck = Date.now();
        diskCleanup(false);
      }
      // cek versi baru: hanya memberi tahu, TIDAK git pull sendiri
      if (Date.now() - lastUpdateCheck > UPDATE_EVERY_MS) {
        lastUpdateCheck = Date.now();
        const remote = await checkUpdate();
        if (remote && remote !== VERSION) selfUpdateNotice(remote);
      }
      const price = await getMidPrice(COIN);
      let signalInfo = '';
      for (const r of runners) {
        const saveS = () => fs.writeFileSync(r.stateFile, JSON.stringify(r.state, null, 2));
        if (!r.connected) continue;
        try {
          // reload berkala supaya halaman tidak basi (maintenance/stuck) — skip saat parkir
          if (!r.parked) {
            if (!r.lastReload) r.lastReload = Date.now();
            if (Date.now() - r.lastReload > RELOAD_EVERY_MS) {
              r.lastReload = Date.now();
              pushEvent(C.y + '[' + r.acc.name + '] Reload halaman berkala' + C.x);
              try {
                await r.page.reload({ waitUntil: 'domcontentloaded' });
                await sleep(4000);
                await ensureConnected(r.page, r.acc.name);
                try { await clickButton(r.page, [config.market]); } catch (e) {}
                await tamePage(r.page);
              } catch (e) { pushEvent(C.r + '[' + r.acc.name + '] Reload gagal: ' + e.message.slice(0, 80) + C.x); }
            }
          }
          // sinkron posisi dengan UI (auto-recovery) — hanya saat di halaman trade
          if (!r.parked) {
            if (!r.lastSync) r.lastSync = 0;
            if (Date.now() - r.lastSync > SYNC_EVERY_MS) {
            r.lastSync = Date.now();
            const uiCount = await countOpenPositions(r.page);
            if (uiCount === 0 && r.state.position) {
              pushEvent(C.y + '[' + r.acc.name + '] Posisi tidak ada di terminal — reset state' + C.x);
              r.state.position = null; saveS();
            } else if (uiCount > 0 && !r.state.position) {
              r.adoptSeen = (r.adoptSeen || 0) + 1;
              if (r.adoptSeen >= 2) {
                pushEvent(C.y + '[' + r.acc.name + '] Posisi terdeteksi di UI, state kosong — diadopsi (entry = harga sekarang)' + C.x);
                r.state.position = { side: 'long', entry: price, marginUsd: config.marginUsd, leverage: config.leverage, openedAt: new Date().toISOString(), adopted: true };
                r.adoptSeen = 0;
                saveS();
              }
            } else {
              r.adoptSeen = 0;
            }
          }
          }
          // cek wallet nyambung tiap menit; kalau lepas (form "Connect wallet") reconnect otomatis — skip saat parkir
          if (!r.parked && (!r.lastConnCheck || Date.now() - r.lastConnCheck > SYNC_EVERY_MS)) {
            r.lastConnCheck = Date.now();
            if (!(await checkWalletConnected(r.page))) {
              pushEvent(C.y + '[' + r.acc.name + '] Wallet lepas — reconnect otomatis' + C.x);
              await ensureConnected(r.page, r.acc.name);
            }
          }
          // pass Points (check-in) + Staking (stake ZAYRO, klaim USDC) tiap 6 jam
          if (!r.lastPointsPass || Date.now() - r.lastPointsPass > POINTS_EVERY_MS) {
            await pointsAndStakingPass(r);
            continue;
          }
          // status poin trading zayro: kalau protokol menjeda poin trading, jangan buang tenaga buka posisi
          if (!r.lastTradingCheck || Date.now() - r.lastTradingCheck > TRADING_STATUS_MS) {
            r.lastTradingCheck = Date.now();
            const ts = await fetchTradingStatus(r.wallet.address);
            if (ts) {
              if (ts.paused && r.tradingPaused !== true) pushEvent(C.y + '[' + r.acc.name + '] Poin trading DIJEDA oleh zayro — trading ditahan (misi & stake tetap jalan). Poin trading: ' + ts.tradingPoints + C.x);
              if (!ts.paused && r.tradingPaused === true) pushEvent(C.g + '[' + r.acc.name + '] Poin trading DINYALAKAN lagi — farming lanjut otomatis' + C.x);
              r.tradingPaused = ts.paused;
              r.state.tradingPoints = ts.tradingPoints;
              r.state.earnedToday = ts.earnedToday;
            }
          }
          if (r.tradingPaused && !r.state.position) {
            signalInfo = 'poin trading dijeda zayro';
            if (LIGHT && !r.parked) { await parkPage(r); pushEvent(C.dim + '[' + r.acc.name + '] Tidak ada posisi + poin dijeda — halaman diparkir (hemat CPU)' + C.x); }
            continue;
          }
          const signal = r.strategy.update(price);
          signalInfo = (signal.reason || signal.signal) + (r.strategy.tickMode ? ' [mode tick]' : '');
          if (r.state.position) {
            if (r.parked) await goTrade(r);
            const exit = r.strategy.checkExit(r.state.position, price);
            let uiCount = null;
            try { uiCount = await countOpenPositions(r.page); } catch (e) {}
            if (uiCount === 0) {
              pushEvent(C.y + '[' + r.acc.name + '] Posisi tidak ada lagi di terminal — reset' + C.x);
              r.state.position = null; saveS();
            } else if (exit) {
              const pnlPct = exit.movePct * config.leverage;
              pushEvent(C.b + '[' + r.acc.name + '] KELUAR: ' + exit.reason + C.x + ' · ' + (pnlPct >= 0 ? C.g : C.r) + pnlPct.toFixed(2) + '% modal' + C.x);
              if (config.dryRun) { r.state.position = null; saveS(); if (LIGHT) await parkPage(r); }
              else {
                await closePosition(r.page);
                await sleep(6000);
                const exitPrice = await getMidPrice(COIN);
                const pnlUsd = r.state.position.marginUsd * (exit.movePct * config.leverage / 100);
                if (pnlUsd < 0) r.state.dayLoss += -pnlUsd;
                r.state.pnlToday = (r.state.pnlToday || 0) + pnlUsd;
                r.state.tradesToday = (r.state.tradesToday || 0) + 1;
                fs.appendFileSync(r.tradesFile, [new Date().toISOString(), config.market, r.state.position.side, r.state.position.entry.toFixed(2), exitPrice.toFixed(2), exit.movePct.toFixed(3) + '%', exit.reason, pnlUsd.toFixed(2)].join(',') + '\n');
                pushEvent((pnlUsd >= 0 ? C.g : C.r) + '[' + r.acc.name + '] POSISI DITUTUP · ' + (pnlUsd >= 0 ? '+' : '') + '$' + pnlUsd.toFixed(2) + ' · total hari ini: ' + fmt$(r.state.pnlToday) + C.x);
                r.state.position = null; saveS();
                if (LIGHT) await parkPage(r);
                if (!FARM && r.state.dayLoss >= config.maxDailyLossUsd) {
                  pushEvent(C.r + '[' + r.acc.name + '] BATAS RUGI HARIAN TERCAPAI — akun berhenti hari ini' + C.x);
                  r.connected = false;
                } else if (FARM && r.state.dayLoss >= config.maxDailyLossUsd) {
                  pushEvent(C.y + '[' + r.acc.name + '] Rugi hari ' + fmt$(r.state.dayLoss) + ' — mode farm poin: lanjut trading' + C.x);
                  r.state.dayLoss = 0;
                }
              }
            }
          } else if ((signal.signal === 'long' || signal.signal === 'short') && !(r.state.skipSignalUntil && Date.now() < r.state.skipSignalUntil)) {
            const lng = signal.signal === 'long';
            pushEvent((lng ? C.g : C.r) + '[' + r.acc.name + '] ' + (lng ? '^ SINYAL LONG' : 'v SINYAL SHORT') + ' @ ' + fmt$(price) + ' · ' + signal.reason + C.x);
            if (config.dryRun) { pushEvent(C.dim + '[DRY RUN] tidak membuka posisi' + C.x); }
            else {
              if (r.parked) await goTrade(r);
              const usedMargin = await openPosition(r.page, signal.signal, r.acc.name);
              await sleep(6000);
              const uiCount = await countOpenPositions(r.page);
              if (uiCount && uiCount > 0) {
                r.state.position = { side: signal.signal, entry: price, marginUsd: usedMargin || config.marginUsd, leverage: config.leverage, openedAt: new Date().toISOString() };
                saveS();
                pushEvent(C.g + '[' + r.acc.name + '] POSISI TERBUKA ' + signal.signal.toUpperCase() + ' @ ' + fmt$(price) + C.x);
              } else {
                pushEvent(C.r + '[' + r.acc.name + '] Order tidak terisi (margin kosong? lihat errors/)' + C.x);
                if (LIGHT) await parkPage(r);
              }
            }
          }
        } catch (e) {
          if (/SALDO KURANG/.test(e.message)) {
            r.state.skipSignalUntil = Date.now() + 30 * 60 * 1000;
            pushEvent(C.y + '[' + r.acc.name + '] Saldo di bawah margin minimum $10 — trading ditunda 30 menit' + C.x);
          } else {
            pushEvent(C.r + '[' + r.acc.name + '] Error: ' + e.message.slice(0, 100) + C.x);
            await saveDebug(r.page, 'error-' + r.acc.name);
          }
        }
      }
      render(price, runners, signalInfo);
    } catch (e) {
      console.log('Error siklus utama:', e.message);
    }
    await sleep(config.pollSeconds * 1000);
  }
  for (const r of runners) { try { await r.context.close(); } catch (e) {} }
})().catch((e) => { console.error('Bot gagal:', e); process.exit(1); });
