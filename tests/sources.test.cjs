const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const source = ['core/numbers', 'core/messages', 'local-charts/resolutions', 'local-charts/trade-store', 'local-charts/sources']
  .map(name => readFileSync(join(__dirname, '..', 'src', name + '.js'), 'utf8')).join('\n');

function fixture(pathname = '/stocks/A005930/order') {
  let receive, mutate, nativeRequest;
  const timers = new Map();
  const location = { pathname };
  class LocalDate extends Date {
    constructor(...args) { super(...(args.length ? args : [2026, 9, 27, 12])); }
  }
  const rows = [];
  const table = {
    querySelectorAll: selector => selector === 'thead th' ? [{ textContent: '체결가' }, { textContent: '시간' }] : rows,
  };
  const document = { title: '', querySelectorAll: selector => selector === 'table' ? [table] : [] };
  const response = {
    clones: 0,
    clone() {
      this.clones++;
      return { json: async () => this.payload };
    },
  };
  const window = { fetch: () => (nativeRequest = Promise.resolve(response)) };
  const { store, scan } = vm.runInNewContext(`
    ${source}
    const resolutions = createLocalResolutions();
    const trades = createTradeStore({ ...settings.enableSec,
      currentInstrumentCode: resolutions.currentInstrumentCode, onError: fail });
    const sources = createTradeSources(trades, resolutions);
    sources.start();
    ({ store: trades, scan: sources.scanLoadedTrades });`, {
    settings: {
      modules: { enableSec: true, enableTick: true }, enableTick: { presets: [10] },
      enableSec: { presets: [1], maxTicksPerSymbol: 1000, maxSymbolBuckets: 2 },
    },
    window, document, location, URL, Date: LocalDate, fail: assert.fail,
    runtime: { workerHub: { onMessage(fn) { receive = fn; } } },
    onDocumentReady: fn => fn(),
    MutationObserver: class { constructor(fn) { mutate = fn; } observe() {} },
    setTimeout(fn, delay) { const id = Symbol(); timers.set(id, { fn, delay }); return id; },
    clearTimeout: id => timers.delete(id),
  });
  function send(destination, body) {
    receive({ scope: 'send', type: 'messageReceived', data: { destination, message: { body } } });
  }
  return { store, scan, mutate, rows, send, window, response, location, timers, document, nativeRequest: () => nativeRequest };
}

function row(price, volume, cumulative, time) {
  const cells = [price, volume, '', cumulative, time].map(textContent => ({ textContent }));
  return { cells };
}

test('table rows reject placeholders and invalid times without deduplicating blank cumulative volumes as zero', () => {
  const h = fixture();
  h.rows.push(
    row('1,003원', '1', '', '25:03:07'),
    row('1,002원', '1', '', '09:00:01'),
    row('1,001원', '2', '–', '09:00:00'),
    row('–', '1', '32', '08:59:59'),
    row('1,000원', ' ', '31', '08:59:58'),
  );
  h.scan();
  const ticks = h.store.getBucket('A005930').ticks;
  assert.deepEqual(Array.from(ticks, t => [t.priceKrw, t.volume, t.cumulativeVolume]), [[1001, 2, null], [1002, 1, null]]);
});

test('a route change does not assign unchanged rows to the next symbol, including when React reuses rows', () => {
  const h = fixture();
  h.rows.push(row('$12.50', '1', '5', '09:00:00'));
  h.scan();
  h.location.pathname = '/stocks/A000660/order';
  h.mutate();
  h.scan();
  assert.equal(h.store.getBucket('A000660').ticks.length, 0);
  h.rows[0].cells[0].textContent = '$25.50';
  h.scan();
  assert.deepEqual(Array.from(h.store.getBucket('A000660').ticks, tick => tick.priceUsd), [25.5]);
});

test('index title only seeds empty history and never transfers a stale title to the next index', () => {
  const h = fixture('/indices/KOSPI');
  h.document.title = '2,500.25 KOSPI';
  h.scan();
  h.document.title = '2,501.25 KOSPI';
  h.scan();
  assert.deepEqual(Array.from(h.store.getBucket('KOSPI').ticks, t => t.priceUsd), [2500.25]);
  h.location.pathname = '/indices/KOSDAQ';
  h.mutate();
  h.scan();
  assert.equal(h.store.getBucket('KOSDAQ').ticks.length, 0);
  h.document.title = '900 KOSDAQ';
  h.scan();
  assert.equal(h.store.getBucket('KOSDAQ').ticks[0].priceUsd, 900);
});

test('history scans coalesce with a pending timer and reseed an evicted index at an unchanged price', () => {
  const h = fixture('/indices/KOSPI');
  h.scan();
  h.scan();
  assert.equal(h.timers.size, 1);
  h.document.title = '2,500 KOSPI';
  h.scan();
  assert.equal(h.timers.size, 0);
  h.location.pathname = '/stocks/A005930/order';
  h.store.getBucket('A005930');
  h.store.getBucket('A000660');
  assert.equal(h.store.hasBucket('KOSPI'), false);
  h.location.pathname = '/indices/KOSPI';
  h.scan();
  assert.equal(h.store.getBucket('KOSPI').ticks.length, 1);
});

test('worker accepts object bodies and isolates cached stocks from the current index time fallback', () => {
  const h = fixture('/indices/KOSPI');
  const ticks = h.store.getBucket('A005930').ticks;
  const trade = { closeKrw: 50, dt: '2026-10-27T01:00:00Z', volume: 2, code: 'A005930' };
  h.send('/topic/stock/trade/A005930', trade);
  h.send('/topic/stock/trade/A000660', { ...trade, closeKrw: 51 });
  h.send('/topic/stock/trade/A005930', JSON.stringify({ ...trade, closeKrw: 52, dt: null }));
  h.send('/topic/stock/quote/A005930', JSON.stringify({ ...trade, dt: '2026-10-27T01:00:01Z', closeKrw: 53 }));
  assert.deepEqual(Array.from(ticks, t => [t.priceKrw, t.volume, t.isTrade]), [[50, 2, true], [53, 0, false]]);
});

test('worker retains case-insensitive topic matches and ignores order books carrying close and volume', () => {
  const h = fixture();
  const trade = { closeKrw: 50, dt: '2026-10-27T01:00:00Z', volume: 2, code: 'A005930' };
  h.send('/topic/stock/trade/a005930', JSON.stringify(trade));
  h.send('/topic/stock/bidoffer/A005930', JSON.stringify({ ...trade, closeKrw: 60 }));
  assert.deepEqual(Array.from(h.store.getBucket('A005930').ticks, t => t.priceKrw), [50]);
});

test('a snapshot carrying aggregate volume cannot inflate the traded volume of a second bar', () => {
  const h = fixture();
  h.send('/topic/stock/trade/A005930', { closeKrw: 50, dt: 1000, volume: 5 });
  h.send('/topic/stock/summary/A005930', { closeKrw: 51, dt: 1200, volume: 5000000 });
  const ticks = h.store.getBucket('A005930').ticks;
  assert.equal(ticks.reduce((sum, tick) => sum + tick.volume, 0), 5);
});

test('fetch observes normalized tick paths before resolveSymbol without cloning unrelated or failed responses', async () => {
  const h = fixture('/indices/RFU.NQc1');
  h.response.payload = { data: [{ dt: '2026-10-27T01:00:00Z', close: 20, volume: 1 }] };
  const path = '/api/v2/stock-prices/INDEX%3ARFU.NQC1/ticks';
  assert.equal(await h.window.fetch(path), h.response);
  await h.window.fetch('/api/v2/stock-prices/A000660/ticks');
  await h.window.fetch('/other?redirect=' + path);
  h.response.ok = false;
  await h.window.fetch(path);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.response.clones, 1);
  assert.equal(h.store.getBucket('RFU.NQc1').ticks[0].priceUsd, 20);
  assert.equal(h.store.hasBucket('A000660'), false);
});

test('delayed response parsing cannot resurrect an untracked symbol or evict active history', async () => {
  const h = fixture();
  let finish;
  h.response.payload = new Promise(resolve => { finish = resolve; });
  await h.window.fetch('/api/v2/stock-prices/A005930/ticks');
  h.location.pathname = '/stocks/A000660/order';
  h.store.getBucket('A000660');
  h.store.getBucket('A100000');
  finish([{ dt: '2026-10-27T01:00:00Z', close: 20, volume: 1 }]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.response.clones, 1);
  assert.equal(h.store.hasBucket('A005930'), false);
  assert.equal(h.store.hasBucket('A100000'), true);
});

test('a second chart can register after a ticks request starts and before its response arrives', async () => {
  const h = fixture();
  h.response.payload = [{ dt: '2026-10-27T01:00:00Z', close: 20, volume: 1 }];
  const request = h.window.fetch(new URL('https://example.test/api/v2/stock-prices/A000660/ticks?count=1'));
  const second = h.store.getBucket('A000660');
  await request;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(second.ticks[0].priceUsd, 20);
  assert.equal(h.store.hasBucket('A005930'), false);
});

test('the fetch observer returns the original promise and a clone failure does not affect its caller', async () => {
  const h = fixture();
  const unrelated = h.window.fetch('/other');
  assert.equal(unrelated, h.nativeRequest());
  let attempted = false;
  h.response.clone = () => { attempted = true; throw Error('body unavailable'); };
  const observed = h.window.fetch('/api/v2/stock-prices/A005930/ticks');
  assert.equal(observed, h.nativeRequest());
  assert.equal(await observed, h.response);
  assert.equal(attempted, true);
});
