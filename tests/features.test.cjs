const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

function setup() {
  const location = { pathname: '/stocks/A005930/order' };
  const frames = [], timers = [];
  const context = vm.createContext({
    VERSION: 'test', location, window: {}, navigationWorkPaused: () => false,
    structuredClone, localStorage: { getItem: () => '{"noWait":{"intervalMs":32}}' },
    document: { addEventListener() {}, querySelectorAll: () => frames },
    setInterval: (callback) => timers.push(callback),
  });
  const source = ['settings', 'core/runtime', 'core/chart-hub', 'features/fast-realtime',
    'features/hollow-candles', 'features/index-chart-unlock']
    .map((file) => fs.readFileSync(path.join(__dirname, '../src', file + '.js'), 'utf8')).join('\n');
  vm.runInContext(`(() => {
    ${source}
    runtime.chartHub = createChartHub();
    installFastRealtime(runtime.modules.noWait = {});
    installHollowCandles(runtime.modules.hollowCandles = {});
    installIndexChartUnlock(runtime.modules.indexChartUnlock = {});
  })()`, context);
  return {
    runtime: context.window.__TOSS_INTEGRATED__, frames, location, document: context.document,
    scan: () => timers.forEach((timer) => timer()),
    transform(factory) {
      const modules = { fixture: factory };
      context.window.webpackChunk_N_E.push([[1], modules]);
      return modules.fixture;
    },
  };
}

test('realtime patches only the exact subscribe property and default intervals', () => {
  const { transform } = setup();
  const factory = transform((m,e,r)=>{
    r.d(e,{A:()=>client});
    const client={globalTimer:true,lastMessage:null,getIsConnected:()=>true,
      $subscribe:(a,b,c)=>{return c},
      subscribe:(a,b,c)=>{
        const {throttleInterval=200,backgroundSubscribed}=c??{};
        return {throttleInterval,backgroundSubscribed};
      }};
  });
  const exports = {};
  factory(null, exports, { d(target, getters) { Object.defineProperty(target, 'A', { get: getters.A }); } });
  const options = Object.freeze({ backgroundSubscribed: true });
  assert.equal(exports.A.subscribe('quote', null, options).throttleInterval, 32);
  assert.equal(exports.A.subscribe('quote', null, options).backgroundSubscribed, true);
  assert.equal(exports.A.$subscribe('other', null, options), options);
  for (const throttleInterval of [0, null, 75]) {
    assert.equal(exports.A.subscribe('quote', null, { throttleInterval }).throttleInterval, throttleInterval);
  }
});

test('realtime recognizes spaced factories with a default options object', () => {
  const { transform } = setup();
  const factory = transform((module, exports, require) => {
    require.d(exports, { A: () => client });
    const client = {
      globalTimer: true, lastMessage: null, getIsConnected: () => true,
      subscribe: (destination, callback, options = {}) => {
        const { throttleInterval = 200, backgroundSubscribed } = options;
        return { throttleInterval, backgroundSubscribed };
      },
    };
    module.exports = client;
  });
  const module = {};
  factory(module, {}, { d() {} });
  assert.equal(module.exports.subscribe('quote', null).throttleInterval, 32);
});

test('hollow candle restoration respects quoted properties and leaves unrelated styles intact', () => {
  const { transform } = setup();
  const factory = transform(() => {
    const Style = { HollowCandle: 9, Candle: 1 };
    return {
      "hollowCandleStyle": { "drawBody": false, upColor: 'red' },
      $hollowCandleStyle: { drawBody: false },
      map: [[Style.HollowCandle, { drawBody: !1, $drawBody: false }], [Style.Candle, { drawBody: !1 }]],
      labels: { [Style.HollowCandle]: '투명캔들' },
      menu: [{ "value": "hollowCandles", "label": "투명 캔들" }, { $value: 'hollowCandles', label: '투명 캔들' }],
    };
  });
  const result = factory();
  assert.equal(result.hollowCandleStyle.drawBody, true);
  assert.equal(result.hollowCandleStyle.upColor, 'red');
  assert.equal(result.$hollowCandleStyle.drawBody, false);
  assert.equal(result.map[0][1].drawBody, true);
  assert.equal(result.map[0][1].$drawBody, false);
  assert.equal(result.map[1][1].drawBody, false);
  assert.equal(result.labels[9], '할로우 캔들');
  assert.equal(result.menu[0].label, '할로우 캔들');
  assert.equal(result.menu[1].label, '투명 캔들');
});

test('a blocked frame and a pending chart do not prevent restoring other visible charts once', () => {
  const { frames, document, scan, runtime } = setup();
  const style = { drawBody: false, upColor: 'red' };
  const series = {
    chartStyleProperties(id) { return id === 9 ? style : null; },
    setChartStyleProperties(id, changes) { if (id === 9) Object.assign(style, changes); },
  };
  frames.push({ get contentWindow() { throw Error('blocked'); } }, { contentWindow: { tradingViewApi: {
    chartsCount: () => 2,
    chart(index) {
      if (index === 0) throw Error('loading');
      return { getSeries: () => series };
    },
  } } });
  document.hidden = true;
  scan();
  assert.equal(style.drawBody, false);
  document.hidden = false;
  scan();
  scan();
  assert.deepEqual(style, { drawBody: true, upColor: 'red' });
  assert.equal(runtime.modules.hollowCandles.restoredCharts, 1);
});

test('index controls follow SPA navigation without mutating the site options', () => {
  const { runtime, location } = setup();
  const Widget = runtime.chartHub.wrapWidget(class {
    constructor(options) { this.options = options; }
  });
  const site = { enabled_features: ['header_symbol_search'], disabled_features: ['chart_zoom'] };
  assert.equal(new Widget(site).options, site);
  location.pathname = '/indices/KOSPI';
  const index = new Widget(site).options;
  assert.ok(index.enabled_features.includes('chart_zoom'));
  assert.ok(!index.disabled_features.includes('chart_zoom'));
  assert.ok(!index.enabled_features.includes('header_symbol_search'));
  assert.deepEqual(site, { enabled_features: ['header_symbol_search'], disabled_features: ['chart_zoom'] });
  location.pathname = '/stocks/A005930/order';
  assert.equal(new Widget(site).options, site);
  assert.equal(runtime.modules.indexChartUnlock.widgetOptionsPatched, 1);
});
