const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../dist/BetterTossInvest.user.js'), 'utf8');

function start(modules = {}, globals = {}) {
  const timers = [], warnings = [];
  class SharedWorker {
    constructor() {
      this.port = { addEventListener(_event, handler) { this.receive = handler; } };
    }
  }
  const context = vm.createContext({
    SharedWorker, URL, structuredClone,
    location: { pathname: '/stocks/A005930/order', href: 'https://www.tossinvest.com/stocks/A005930/order' },
    localStorage: { getItem: () => JSON.stringify({ modules: {
      bidAsk: false, midQuote: false, enableSec: false, enableTick: false,
      indexChartUnlock: false, noWait: false, hollowCandles: false, ...modules,
    } }) },
    document: { addEventListener() {}, querySelectorAll() { return []; } },
    console: { warn(...args) { warnings.push(args); }, error(...args) { warnings.push(args); } },
    performance: { now: () => 0 },
    setInterval() {},
    setTimeout(callback, delay) { return timers.push({ callback, delay }); },
    ...globals,
  });
  context.window = context;
  context.top = context.self = context;
  vm.runInContext(source, context);
  return {
    context, runtime: context.__TOSS_INTEGRATED__, warnings, SharedWorker,
    flush() {
      for (const { callback, delay } of timers.splice(0)) if (!delay) callback();
    },
  };
}

test('disabled features leave site constructors and chunk queues alone', () => {
  const { context, SharedWorker } = start();
  assert.equal(context.SharedWorker, SharedWorker);
  assert.equal(context.webpackChunk_N_E, undefined);
  assert.equal(context.TradingView, undefined);
});

test('pinned globals and queues do not abort independent features or change site-owned APIs', () => {
  const chunks = Object.freeze([]);
  const { context, runtime } = start({ hollowCandles: true, bidAsk: true }, { webpackChunk_N_E: chunks });
  assert.equal(context.webpackChunk_N_E, chunks);
  assert.equal(runtime.modules.bidAsk.initialized, true);
  assert.equal(runtime.modules.hollowCandles.initialized, true);

  const pinned = {};
  const worker = class {};
  Object.defineProperty(pinned, 'SharedWorker', { value: worker, writable: false });
  const code = fs.readFileSync(path.join(__dirname, '../src/core/runtime.js'), 'utf8');
  const hub = vm.runInNewContext('"use strict";\n' + code + '\nruntime.workerHub', {
    window: pinned, VERSION: 'test', settings: {}, navigationWorkPaused() {}, console: { warn() {} },
  });
  hub.onMessage(() => {});
  assert.equal(pinned.SharedWorker, worker);
});

test('worker observation cannot break the native constructor or dispatch after unsubscribe', () => {
  class Worker {
    constructor(port) { this.port = port; }
  }
  const { runtime, context } = start({ enableSec: true }, { SharedWorker: Worker });
  assert.ok(new context.SharedWorker({ addEventListener() { throw Error('removed port'); } }) instanceof Worker);
  const port = { addEventListener(_event, cb) { this.receive = cb; } };
  new context.SharedWorker(port);
  const received = [];
  runtime.workerHub.onMessage(() => { throw Error('isolated'); });
  const stop = runtime.workerHub.onMessage((data) => received.push(data));
  port.receive({ data: 1 });
  stop();
  port.receive({ data: 2 });
  assert.deepEqual(received, [1]);
});

test('nested webpack push preserves installed runtimes and transforms each factory once', () => {
  const { context, runtime } = start();
  const calls = [], transformed = [];
  runtime.webpackHub.transformFactories((factory, id) => {
    transformed.push(id);
    return () => factory() + 1;
  });
  const chunks = context.webpackChunk_N_E;
  const original = chunks.push;
  chunks.push = function (payload) {
    calls.push('first-' + payload[0]);
    return original(payload);
  };
  const first = chunks.push;
  chunks.push = function (payload) {
    calls.push('second-' + payload[0]);
    if (payload[0] === 1) chunks.push([2, { inner: () => 3 }]);
    return first(payload);
  };
  const payload = [1, { outer: () => 1 }];
  assert.equal(chunks.push(payload), 2);
  assert.deepEqual(calls, ['second-1', 'second-2', 'first-2', 'first-1']);
  assert.equal(chunks[0][1].inner(), 4);
  assert.equal(payload[1].outer(), 2);
  context.webpackChunk_N_E = [payload];
  assert.deepEqual(transformed, ['outer', 'inner']);
  assert.equal(payload[1].outer(), 2);
  runtime.webpackHub.transformFactories((factory) => () => factory() * 5);
  assert.equal(payload[1].outer(), 10);
});

test('only constructors with their own chart options are transformed, including nested v32 spreads', () => {
  const { context, runtime } = start({ enableSec: true });
  context.Captured = class {
    constructor(options) { this.options = options; }
    onChartReady() {}
  };
  const factory = vm.runInContext(`module => {
    const tv = { widget: Captured, HL: Captured };
    module.exports = [
      new tv.widget({foo:1}),
      new tv.HL({nested:{datafeed:true},library_path:"/",disabled_features:[]}),
      new tv.HL({text:"datafeed:1, library_path:2",disabled_features:[]}),
      new tv.HL({time_scale:{custom:{nested:{spacing:1}}},datafeed:{},library_path:"/",disabled_features:[]}),
    ];
  }`, context);
  const modules = { factory };
  context.webpackChunk_N_E.push([[1], modules]);
  const output = {};
  modules.factory(output);
  assert.equal(output.exports[0].options.enabled_features, undefined);
  assert.equal(output.exports[1].options.enabled_features, undefined);
  assert.equal(output.exports[2].options.enabled_features, undefined);
  assert.ok(output.exports[3].options.enabled_features.includes('seconds_resolution'));
  assert.equal(runtime.localCharts.widgetsCaptured, 1);
});

test('late seconds update resets only matching charts even if an earlier chart is being removed', () => {
  const { context, flush } = start({ enableSec: true });
  const calls = [];
  const charts = [
    null,
    { symbol: () => 'KRX:005930', resolution: () => '1S', resetData: () => calls.push('matched') },
    { symbol: () => 'A005930', resolution: () => '3S', resetData: () => calls.push('wrong resolution') },
    { symbol: () => 'A000660', resolution: () => '1S', resetData: () => calls.push('wrong symbol') },
  ];
  context.TradingView = { widget: class {
    constructor(options) { this.feed = options.datafeed; }
    chartsCount() { return charts.length; }
    chart(index) {
      if (!charts[index]) throw Error('chart removed');
      return charts[index];
    }
    onChartReady() {}
  } };
  const widget = new context.TradingView.widget({ datafeed: { subscribeBars() { assert.fail('unexpected native subscription'); } } });
  const worker = new context.SharedWorker('worker');
  function send(second) {
    const body = { code: 'A005930', dt: new Date(1700000000000 + second * 1000).toISOString(), volume: 1, close: second };
    worker.port.receive({ data: { scope: 'send', type: 'messageReceived', data: {
      destination: '/topic/stock/trade/A005930', message: { body: JSON.stringify(body) },
    } } });
  }
  send(1);
  send(4);
  widget.feed.subscribeBars({ ticker: 'A005930' }, '1S', () => {}, 'main', () => {});
  send(3);
  send(2);
  flush();
  assert.deepEqual(calls, ['matched']);
});

test('malformed numeric and message inputs are rejected and shared bodies are parsed once', () => {
  const code = ['numbers', 'messages'].map(file =>
    fs.readFileSync(path.join(__dirname, '../src/core', file + '.js'), 'utf8')).join('\n');
  let calls = 0;
  const { finiteNumber, parseWorkerBody } = vm.runInNewContext(code + '\n({finiteNumber, parseWorkerBody})', {
    JSON: { parse(value) { calls++; return JSON.parse(value); } },
  });
  for (const bad of [false, true, [], [5], {}, ' ', NaN, null, Infinity]) assert.equal(finiteNumber(bad), null);
  assert.equal(finiteNumber('0'), 0);
  for (const bad of ['null', 'true', '[]', '1', '"a"', []]) assert.equal(parseWorkerBody({ message: { body: bad } }), null);
  const message = { body: '{"price":10}' };
  const before = calls;
  assert.deepEqual(parseWorkerBody({ message }), { price: 10 });
  assert.deepEqual(parseWorkerBody({ data: { message } }), { price: 10 });
  assert.equal(calls, before + 1);
  message.body = '{"price":20}';
  assert.equal(parseWorkerBody({ message }).price, 20);
});

test('a listener resubscribing during a worker callback starts again at the next message', () => {
  const { context, runtime } = start();
  const seen = [];
  const subscribe = () => runtime.workerHub.onMessage(receive);
  function receive(data) {
    seen.push(data);
    if (seen.length < 4) {
      stop();
      stop = subscribe();
    }
  }
  let stop = subscribe();
  const port = new context.SharedWorker('worker').port;
  port.receive({ data: 1 });
  port.receive({ data: 2 });
  assert.deepEqual(seen, [1, 2]);
});

test('a pinned fetch method leaves worker and chart hooks operational', () => {
  const pinned = {};
  const fetch = () => assert.fail('no fetch required');
  Object.defineProperty(pinned, 'fetch', { value: fetch });
  const code = fs.readFileSync(path.join(__dirname, '../src/local-charts/sources.js'), 'utf8');
  let observe, ready;
  const start = vm.runInNewContext('"use strict";\n' + code + '\ncreateTradeSources({}, {}).start', {
    window: pinned, location: { pathname: '/' }, runtime: { workerHub: { onMessage: fn => observe = fn } },
    onDocumentReady: fn => ready = fn,
  });
  start();
  assert.equal(pinned.fetch, fetch);
  assert.equal(typeof observe, 'function');
  assert.equal(typeof ready, 'function');
});

test('v27 widget options may get the datafeed from a spread', () => {
  const { context } = start({ enableTick: true });
  const factory = vm.runInContext(`module => {
    const shared = {datafeed:{}};
    const tv = { widget: class { constructor(options) { this.options = options; } } };
    module.exports = new tv.widget({...shared, library_path:'/', disabled_features:[]});
  }`, context);
  const modules = { factory };
  context.webpackChunk_N_E.push([[1], modules]);
  const output = {};
  modules.factory(output);
  assert.ok(output.exports.options.enabled_features.includes('tick_resolution'));
});

test('numeric webpack methods keep unrelated strings intact while wrapping chart instances', () => {
  const { context, runtime } = start({ enableSec: true });
  const modules = vm.runInContext(`({
    42(module) {
      const tv = { widget: class { constructor(options) { this.options = options; } } };
      module.exports = new tv.widget({datafeed:{}, disabled_features:[]});
    },
    text: (module) => { module.exports = 'new tv.widget({datafeed:{}, disabled_features:[]})'; },
  })`, context);
  const text = modules.text;
  context.webpackChunk_N_E.push([[1], modules]);
  const output = {};
  modules[42](output);
  assert.ok(output.exports.options.enabled_features?.includes('seconds_resolution'));
  assert.equal(modules.text, text);
  assert.equal(runtime.localCharts.widgetsCaptured, 1);
});

test('a frozen module table does not report a successful patch', () => {
  const { context, runtime } = start({ enableSec: true });
  const modules = Object.freeze({ chart: (module) => {
    module.exports = new tv.widget({ datafeed: {}, disabled_features: [] });
  } });
  context.webpackChunk_N_E.push([[1], modules]);
  assert.deepEqual(Array.from(runtime.chartHub.state.patchedModules), []);
});
