const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const source = ['core/messages', 'core/chart-hub', 'features/bid-ask']
  .map((name) => fs.readFileSync(path.join(__dirname, '../src', name + '.js'), 'utf8')).join('\n');
const settle = () => new Promise((resolve) => setImmediate(resolve));

function harness() {
  const frames = [];
  let receive, scan, onLoad;
  const window = {};
  window.top = window.self = window;
  const document = {
    documentElement: null,
    addEventListener(event, handler, capture) { if (event === 'load' && capture) onLoad = handler; },
    querySelectorAll: () => frames,
    getElementById: (id) => frames.find((frame) => frame.id === id),
  };
  vm.runInNewContext(source + '\ninstallBidAsk({});', {
    window, document, performance, queueMicrotask, console,
    settings: { bidAsk: { maxCachedSymbols: 10 } },
    runtime: {
      workerHub: { onMessage(handler) { receive = handler; } },
      navigationWorkPaused: () => false,
    },
    setInterval(handler) { scan = handler; },
  });

  const event = { unsubscribeAll() {}, subscribe() {} };
  const property = { value: () => true };
  function makeModel() {
    return {
      hasCustomSource() { return !!this.source; },
      addCustomSource(id, create) { this.source = create(id, this); },
      mainSeries: () => ({
        symbolInfo: () => ({ name: '005930', currency_code: 'KRW' }),
        properties: () => ({ child: () => ({ child: () => property }) }),
        dataEvents: () => ({ symbolResolved: () => event, symbolError: () => event }),
      }),
      properties: () => ({ childs: () => ({ scalesProperties: { childs: () => ({ showBidAskLabels: property }) } }) }),
    };
  }
  function addFrame(id = 'tradingview_test') {
    class BidAsk {
      constructor(_id, _model, provider) { this.provider = provider; this._symbol = '005930'; }
    }
    const requireModule = () => ({ BidAsk });
    requireModule.m = { 1: () => ({ BidAsk: () => BidAsk }) };
    const chart = {
      model: makeModel(),
      _chartWidget: { model: () => ({ model: () => chart.model }) },
      applyOverrides(options) { this.overrides = options; },
    };
    const frame = {
      id, isConnected: true, chart, matches: (selector) => selector === 'iframe[id^="tradingview_"]',
      contentWindow: {
        tradingViewApi: { chartsCount: () => 1, chart: () => chart },
        webpackChunktradingview: { push(payload) { payload[2](requireModule); } },
      },
    };
    window[id] = {};
    frames.push(frame);
    return frame;
  }
  function send(topic, body, code = 'A005930') {
    receive({ data: { destination: '/stock/' + topic + '/' + code, message: { body: JSON.stringify(body) } } });
  }
  return { frames, makeModel, addFrame, scan, send, load: (target) => onLoad?.({ target }) };
}

test('only changed best prices reach the chart, including locked quotes and rate changes', async () => {
  const h = harness();
  const { chart } = h.addFrame();
  h.scan();
  await settle();
  const prices = [];
  chart.model.source.provider.subscribeRealtime('={"symbol":"KRX:005930#KRW"}', (_, q) => prices.push([q.bid, q.ask]));
  h.send('bidoffer', { currency: 'KRW', bids: [100, '1,200'], asks: [1300, { price: 1200 }] });
  await settle();
  h.send('trade', { close: 1200 });
  h.send('bidoffer', { currency: 'KRW', bids: [1200], asks: [1200, 1400] });
  h.send('bidoffer', { currency: 'USD', bids: [2], asks: [3] }, 'US123');
  chart.model.source.provider.subscribeRealtime('US123', (_, q) => prices.push([q.bid, q.ask]));
  h.send('trade', { close: 2, closeKrw: 2500 }, 'US123');
  h.send('trade', { close: 3, closeKrw: 3750 }, 'US123');
  h.send('trade', { close: 2, closeKrw: 2600 }, 'US123');
  await settle();
  assert.deepEqual(prices, [[1200, 1200], [2500, 3750], [2600, 3900]]);
});

test('a reused callback survives a delayed unsubscribe for the previous symbol', async () => {
  const h = harness();
  const { chart } = h.addFrame();
  h.scan();
  await settle();
  const { provider } = chart.model.source;
  const symbols = [];
  const callback = (symbol) => symbols.push(symbol);
  provider.subscribeRealtime('005930', callback);
  provider.subscribeRealtime('000660', callback);
  provider.unsubscribeRealtime('005930', callback);
  h.send('bidoffer', { currency: 'KRW', bidPrice: 100 }, 'A000660');
  await settle();
  provider.unsubscribeRealtime('000660', callback);
  h.send('bidoffer', { currency: 'KRW', bidPrice: 110 }, 'A000660');
  assert.deepEqual(symbols, ['000660']);
});

test('replacing a chart model or reusing a detached frame id retires the old subscriptions', async () => {
  const h = harness();
  const frame = h.addFrame();
  const updates = [];
  for (const n of [1, 2, 3]) {
    if (n === 2) frame.chart.model = h.makeModel();
    if (n === 3) {
      frame.isConnected = false;
      h.frames.pop();
      h.addFrame(frame.id);
    }
    h.scan();
    await settle();
    const { provider } = h.frames[0].chart.model.source;
    provider.subscribeRealtime('005930', (_, q) => updates.push([n, q.bid]));
    await settle();
    updates.length = 0;
    h.send('bidoffer', { currency: 'KRW', bidPrice: n });
    assert.deepEqual(updates, [[n, n]]);
  }
});

test('a model replaced during loading is skipped and a removed source can be installed again', async () => {
  const h = harness();
  const { chart } = h.addFrame();
  const original = chart.model;
  h.scan();
  chart.model = h.makeModel();
  await settle();
  assert.equal(original.source, undefined);
  h.scan();
  await settle();
  const installed = chart.model.source;
  assert.ok(installed);
  chart.model.source = null;
  h.scan();
  await settle();
  assert.ok(chart.model.source);
  assert.notEqual(chart.model.source, installed);
});

test('inaccessible frames do not block other charts and a partial internal API falls back to public overrides', async () => {
  const h = harness();
  const foreign = h.addFrame('tradingview_foreign');
  Object.defineProperty(foreign, 'contentWindow', { get() { throw Error('unavailable'); } });
  const { chart } = h.addFrame();
  chart.model.properties = () => ({});
  h.scan();
  await settle();
  assert.ok(chart.model.source);
  assert.equal(chart.overrides?.['scalesProperties.showBidAskLabels'], true);
});

test('a reloaded iframe uses its current webpack runtime and drops queued quotes from the old frame', async () => {
  const h = harness();
  const frame = h.addFrame();
  h.scan();
  await settle();
  const original = frame.chart.model.source;
  h.send('bidoffer', { currency: 'KRW', bidPrice: 101 });
  let calls = 0;
  original.provider.subscribeRealtime('005930', () => calls++);
  const next = h.addFrame('tradingview_next');
  h.frames.pop();
  Object.assign(frame.contentWindow, next.contentWindow);
  h.scan();
  await settle();
  assert.equal(calls, 0);
  assert.ok(next.chart.model.source);
  assert.notEqual(next.chart.model.source.constructor, original.constructor);
});

test('native and KRW chart caches stay separate and callbacks cannot mutate another subscriber’s quote', async () => {
  const h = harness();
  const { chart: krw } = h.addFrame();
  const { chart: usd } = h.addFrame('tradingview_other');
  const mainSeries = usd.model.mainSeries();
  usd.model.mainSeries = () => ({ ...mainSeries, symbolInfo: () => ({ name: '005930', currency_code: 'USD' }) });
  h.scan();
  await settle();
  const prices = [];
  for (const chart of [krw, krw, usd]) {
    chart.model.source.provider.subscribeRealtime('US123', (_, q) => {
      prices.push([q.bid, q.ask]);
      q.bid = -1;
    });
  }
  h.send('bidoffer', { currency: 'USD', bidPrice: 2, askPrice: 3, bidPriceKrw: 2500 }, 'US123');
  await settle();
  assert.deepEqual(prices, [[2500, 3750], [2500, 3750], [2, 3]]);
});

test('document-start catches the first iframe load without waiting for a scan', async () => {
  const h = harness();
  const frame = h.addFrame();
  h.load(frame);
  await settle();
  assert.ok(frame.chart.model.source);
});

test('a mismatched topic is ignored and an empty book lets the same best price be delivered again', async () => {
  const h = harness();
  const { chart } = h.addFrame();
  h.scan();
  await settle();
  const prices = [];
  chart.model.source.provider.subscribeRealtime('005930', (_, q) => prices.push(q.bid));
  h.send('bidoffer', { currency: 'KRW', code: 'A005930', bidPrice: 999 }, 'A000660');
  h.send('bidoffer', { currency: 'KRW', code: '005930', bidPrice: 100 });
  h.send('bidoffer', { currency: 'KRW', bids: [], asks: [] });
  h.send('bidoffer', { currency: 'KRW', bidPrice: 100 });
  await settle();
  assert.deepEqual(prices, [100, 100]);
});
