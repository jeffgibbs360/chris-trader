// Thin Alpaca client. PAPER trading only — the base URL is hard-wired to the paper API.

const TRADE = 'https://paper-api.alpaca.markets';
const DATA = 'https://data.alpaca.markets';

export function alpaca({ keyId, secret, fetchImpl = fetch }) {
  const headers = {
    'APCA-API-KEY-ID': keyId,
    'APCA-API-SECRET-KEY': secret,
    'Content-Type': 'application/json',
  };

  async function call(base, path, opts = {}) {
    const res = await fetchImpl(base + path, { ...opts, headers, signal: AbortSignal.timeout(30000) });
    const text = await res.text();
    if (!res.ok) throw new Error(`Alpaca ${opts.method || 'GET'} ${path} → ${res.status}: ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : null;
  }

  return {
    clock: () => call(TRADE, '/v2/clock'),

    async bars(symbols, startIso) {
      const out = Object.fromEntries(symbols.map((s) => [s, []]));
      let token = null;
      do {
        const q = new URLSearchParams({
          symbols: symbols.join(','), timeframe: '5Min', start: startIso,
          limit: '10000', feed: 'iex', adjustment: 'raw', sort: 'asc',
        });
        if (token) q.set('page_token', token);
        const r = await call(DATA, `/v2/stocks/bars?${q}`);
        for (const [s, list] of Object.entries(r.bars || {})) out[s].push(...list);
        token = r.next_page_token;
      } while (token);
      return out;
    },

    async optionContracts({ underlying, type, expGte, expLte, strikeGte, strikeLte }) {
      const q = new URLSearchParams({
        underlying_symbols: underlying, type, status: 'active',
        expiration_date_gte: expGte, expiration_date_lte: expLte,
        strike_price_gte: String(strikeGte), strike_price_lte: String(strikeLte), limit: '200',
      });
      const r = await call(TRADE, `/v2/options/contracts?${q}`);
      return r.option_contracts || [];
    },

    async optionSnapshots(symbols) {
      if (!symbols.length) return {};
      const q = new URLSearchParams({ symbols: symbols.join(','), feed: 'indicative' });
      const r = await call(DATA, `/v1beta1/options/snapshots?${q}`);
      return r.snapshots || {};
    },

    // Historical option bars (backtest only). Availability depends on the
    // Alpaca plan; callers must fall back to labelled estimates on error.
    async optionBars(symbols, startIso) {
      const out = Object.fromEntries(symbols.map((x) => [x, []]));
      let token = null;
      do {
        const q = new URLSearchParams({
          symbols: symbols.join(','), timeframe: '5Min', start: startIso,
          limit: '10000', sort: 'asc',
        });
        if (token) q.set('page_token', token);
        const r = await call(DATA, `/v1beta1/options/bars?${q}`);
        for (const [sym, list] of Object.entries(r.bars || {})) out[sym].push(...list);
        token = r.next_page_token;
      } while (token);
      return out;
    },

    placeOrder: (body) => call(TRADE, '/v2/orders', { method: 'POST', body: JSON.stringify(body) }),
    getOrder: (id) => call(TRADE, `/v2/orders/${id}`),
    // Returns the order, or null when the broker says it never received it.
    getOrderByClientId: async (cid) => {
      try { return await call(TRADE, `/v2/orders:by_client_order_id?client_order_id=${encodeURIComponent(cid)}`); }
      catch (e) { if (/→ 404:/.test(e.message)) return null; throw e; }
    },
    cancelOrder: (id) => call(TRADE, `/v2/orders/${id}`, { method: 'DELETE' }),
    positions: () => call(TRADE, '/v2/positions'),
  };
}
