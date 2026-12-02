// scripts/seed.js — simpan seed phrase ke config.json (akun1). File config.json TIDAK pernah di-commit ke git.
const fs = require('fs');
const path = require('path');
const readline = require('readline');

(async () => {
  const cfgPath = path.join(__dirname, '..', 'config.json');
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch (e) {}
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = (q) => new Promise((r) => rl.question(q, r));
  const seed = (await ask('Seed phrase: ')).trim();
  if (seed.split(/\s+/).length < 12) { console.log('Itu bukan seed phrase (kurang dari 12 kata). Batal.'); rl.close(); process.exit(1); }
  if (!Array.isArray(cfg.accounts)) cfg.accounts = [];
  cfg.accounts = cfg.accounts.filter((a) => a && a.name !== 'akun1');
  cfg.accounts.push({ name: 'akun1', seedPhrase: seed });
  if (!cfg.market) cfg.market = 'BTC-PERP';
  if (!cfg.mode) cfg.mode = 'points';
  if (cfg.headless === undefined) cfg.headless = true;
  if (cfg.dryRun === undefined) cfg.dryRun = false;
  if (!cfg.marginUsd) cfg.marginUsd = 10;
  if (!cfg.leverage) cfg.leverage = 10;
  if (!cfg.pollSeconds) cfg.pollSeconds = 30;
  if (!cfg.maxDailyLossUsd) cfg.maxDailyLossUsd = 25;
  if (cfg.autoMargin === undefined) cfg.autoMargin = true;
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
  console.log('config.json disimpan (akun1 dari seed phrase). config.json di-gitignore, tidak akan masuk git.');
  rl.close();
})();
