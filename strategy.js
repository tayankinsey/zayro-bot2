// strategy.js v4.2 — mode farm poin: masuk searah tren saat pasar flat, keluar di band simetris (untung/rugi sama)
// atau saat waktu maksimum tercapai. Poin zayro = 0.1 per $1 hasil realised, jadi keluar di band 0.25% kapan pun tetap menghasilkan poin.
// Config (opsional di config.json): farmMovePct (default 0.25), farmMaxHoldMin (default 10), farmCooldownMin (default 1)

class EmaCrossStrategy {
  constructor(config) {
    this.cfg = config || {};
    this.farmMovePct = this.cfg.farmMovePct || 0.25;
    this.farmMaxHoldMin = this.cfg.farmMaxHoldMin || 10;
    this.farmCooldownMin = this.cfg.farmCooldownMin || 1;
    this.emaFastN = 9;
    this.emaSlowN = 21;
    this.rsiN = 14;
    this.flatN = 12;      // berapa sample terakhir dipakai untuk deteksi flat
    this.flatPct = 0.15;  // range maksimum (persen) supaya dianggap flat
    this.prices = [];
    this.emaFast = null;
    this.emaSlow = null;
    this.avgGain = 0;
    this.avgLoss = 0;
    this.lastSignalAt = 0;
    this.tickMode = false;
  }

  _ema(prev, val, n) { const k = 2 / (n + 1); return prev === null ? val : val * k + prev * (1 - k); }

  update(price) {
    const p = parseFloat(price);
    if (!Number.isFinite(p)) return { signal: null, reason: 'harga tidak valid' };

    // RSI Wilder
    if (this.prices.length) {
      const ch = p - this.prices[this.prices.length - 1];
      const g = ch > 0 ? ch : 0;
      const l = ch < 0 ? -ch : 0;
      if (this.avgGain === 0 && this.avgLoss === 0 && this.prices.length === 1) { this.avgGain = g; this.avgLoss = l; }
      else { this.avgGain = (this.avgGain * (this.rsiN - 1) + g) / this.rsiN; this.avgLoss = (this.avgLoss * (this.rsiN - 1) + l) / this.rsiN; }
    }
    this.prices.push(p);
    if (this.prices.length > 200) this.prices.shift();

    this.emaFast = this._ema(this.emaFast, p, this.emaFastN);
    this.emaSlow = this._ema(this.emaSlow, p, this.emaSlowN);

    const rsi = this.avgLoss === 0 ? 100 : 100 - 100 / (1 + this.avgGain / this.avgLoss);
    const trendUp = this.emaFast > this.emaSlow;
    const trendDown = this.emaFast < this.emaSlow;

    // deteksi flat: sample terakhir bergerak dalam range sempit
    const recent = this.prices.slice(-this.flatN);
    let flat = false;
    if (recent.length >= this.flatN) {
      const lo = Math.min.apply(null, recent);
      const hi = Math.max.apply(null, recent);
      flat = ((hi - lo) / lo) * 100 <= this.flatPct;
    }
    const warmed = this.prices.length >= this.emaSlowN + 5;
    const cooled = Date.now() - this.lastSignalAt > this.farmCooldownMin * 60 * 1000;

    if (warmed && flat && cooled) {
      if (trendUp && rsi < 78) {
        this.lastSignalAt = Date.now();
        return { signal: 'long', reason: 'flat + tren naik (RSI ' + rsi.toFixed(0) + ')' };
      }
      if (trendDown && rsi > 22) {
        this.lastSignalAt = Date.now();
        return { signal: 'short', reason: 'flat + tren turun (RSI ' + rsi.toFixed(0) + ')' };
      }
    }
    return { signal: null, reason: (warmed ? (flat ? 'flat, tunggu tren' : 'tunggu flat') : 'pemanasan ' + this.prices.length + '/' + (this.emaSlowN + 5)) };
  }

  // pos: {side, entry, openedAt, ...}
  checkExit(pos, price) {
    const p = parseFloat(price);
    const entry = parseFloat(pos.entry);
    if (!Number.isFinite(p) || !Number.isFinite(entry) || entry <= 0) return null;
    const dir = pos.side === 'long' ? 1 : -1;
    const movePct = ((p - entry) / entry) * 100 * dir;
    if (Math.abs(movePct) >= this.farmMovePct) {
      return { reason: 'band ' + this.farmMovePct + '%', movePct };
    }
    const openedAt = pos.openedAt ? new Date(pos.openedAt).getTime() : 0;
    if (openedAt && Date.now() - openedAt > this.farmMaxHoldMin * 60 * 1000) {
      return { reason: 'maks ' + this.farmMaxHoldMin + ' menit', movePct };
    }
    return null;
  }
}

module.exports = { EmaCrossStrategy };
