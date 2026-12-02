// scripts/add-key.js — tambah akun dari private key ke config.json. File config.json TIDAK pernah di-commit ke git.
const fs = require('fs');
const path = require('path');
const readline = require('readline');

(async () => {
  const cfgPath = path.join(__dirname, '..', 'config.json');
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch (e) {}
  if (!Array.isArray(cfg.accounts)) cfg.accounts = [];
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = (q) => new Promise((r) => rl.question(q, r));
  const name = (await ask('Nama akun (mis. wun): ')).trim().replace(/[^a-zA-Z0-9_-]/g, '');
  const pk = (await ask('Private key (0x...): ')).trim();
  if (!name || pk.length < 32) { console.log('Nama atau private key tidak valid. Batal.'); rl.close(); process.exit(1); }
  cfg.accounts = cfg.accounts.filter((a) => a && a.name !== name);
  cfg.accounts.push({ name: name, privateKey: pk.startsWith('0x') ? pk : '0x' + pk });
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
  console.log('config.json disimpan (akun ' + name + ' dari private key).');
  rl.close();
})();
