// Black-Scholes option pricing for backtest ESTIMATES and contract choice.
// Used only when real historical option prices are unavailable; every result
// built on these numbers is labelled ESTIMATE.

const normCdf = (x) => 0.5 * (1 + erf(x / Math.SQRT2));
function erf(x) {
  const s = x < 0 ? -1 : 1; x = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * x);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return s * y;
}
const normPdf = (x) => Math.exp(-x * x / 2) / Math.sqrt(2 * Math.PI);

// S spot, K strike, T years to expiry, iv implied vol, r risk-free rate.
export function bsPrice({ S, K, T, iv, r = 0.04, type }) {
  T = Math.max(T, 1 / (365 * 24));
  iv = Math.max(iv, 0.01);
  const d1 = (Math.log(S / K) + (r + iv * iv / 2) * T) / (iv * Math.sqrt(T));
  const d2 = d1 - iv * Math.sqrt(T);
  const disc = Math.exp(-r * T);
  const price = type === 'call'
    ? S * normCdf(d1) - K * disc * normCdf(d2)
    : K * disc * normCdf(-d2) - S * normCdf(-d1);
  const delta = type === 'call' ? normCdf(d1) : normCdf(d1) - 1;
  return { price: Math.max(price, 0.01), delta, gamma: normPdf(d1) / (S * iv * Math.sqrt(T)) };
}

// Trailing realized volatility from daily closes strictly before `date`
// (no future data). Falls back to 18% with too little history.
export function trailingVol(dailyCloses, lookback = 20) {
  const closes = dailyCloses.slice(-(lookback + 1));
  if (closes.length < 6) return 0.18;
  const rets = [];
  for (let i = 1; i < closes.length; i++) rets.push(Math.log(closes[i] / closes[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const sd = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length);
  return Math.min(0.6, Math.max(0.1, sd * Math.sqrt(252)));
}

// Estimated bid/ask around a model mid: spread is a cost, never free.
export function estimatedQuote(mid, halfPct = 0.04) {
  const half = Math.max(0.01, mid * halfPct);
  return { bid: Math.max(0.01, mid - half), ask: mid + half, mid };
}
