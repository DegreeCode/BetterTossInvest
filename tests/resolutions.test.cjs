const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const source = ['core/runtime', 'core/chart-hub', 'local-charts/resolutions',
  'local-charts/resolution-controls', 'local-charts/legacy-ticks']
  .map(file => readFileSync(join(__dirname, '../src', file + '.js'), 'utf8')).join('\n');

function boot(pathname = '/stocks/A005930/order') {
  const location = { pathname };
  const context = vm.createContext({
    location, window: {}, console, VERSION: 'test', SETTINGS_KEY: 'test', navigationWorkPaused() {},
    settings: { modules: { enableSec: true, enableTick: true },
      enableSec: { presets: [5, 10], maxTicksPerSymbol: 1000 }, enableTick: { presets: [10] } },
  });
  const { resolutions, state } = vm.runInContext(`(() => { "use strict"; ${source}
    const resolutions = createLocalResolutions(), state = runtime.localCharts = {};
    installLocalResolutionControls(state, resolutions);
    installLegacyTickCompatibility(state, resolutions);
    return { resolutions, state };
  })()`, context);
  function transform(factory) {
    const payload = [[1], { ui: factory }];
    context.window.webpackChunk_N_E.push(payload);
    return payload[1].ui;
  }
  return { location, context, state, resolutions, transform };
}

test('domestic chart aliases resolve to the trade code without merging other exchanges or unrelated numbers', () => {
  const { location, resolutions: { normalizeInstrumentCode, symbolCode } } = boot();
  for (const value of ['A005930', 'a005930', '005930', 'KRX:005930', 'KRX:A005930#KRW', 'NXT%3A005930',
    '={"currency-id":"KRW","symbol":"KRX:005930"}'])
    assert.equal(normalizeInstrumentCode(value), 'A005930', value);
  assert.equal(normalizeInstrumentCode('HKEX:005930'), 'HKEX:005930');
  assert.equal(normalizeInstrumentCode('000660'), '000660');
  assert.equal(symbolCode({ ticker: ' ', name: 'KRX:000660' }), 'A000660');
  location.pathname = '/stocks/A000660/order';
  assert.equal(normalizeInstrumentCode('000660'), 'A000660');
  assert.equal(normalizeInstrumentCode('005930'), '005930');
  assert.equal(symbolCode({ ticker: '', name: '' }), 'A000660');
});

test('explicit index symbols without a lowercase type only offer ticks for supported futures', () => {
  const { resolutions: { supportsTickBars } } = boot();
  assert.equal(supportsTickBars({ name: 'INDEX:KOSPI' }), false);
  assert.equal(supportsTickBars({ ticker: 'KOSPI', name: 'INDEX:KOSPI' }), false);
  assert.equal(supportsTickBars({ ticker: 'KOSPI', type: 'INDEX' }), false);
  assert.equal(supportsTickBars({ name: 'INDEX:RFU.NQC1' }), true);
});

test('native resolution validation follows SPA navigation and leaves other merged lists intact', () => {
  const { location, transform } = boot();
  const factory = transform((m,t,r)=>{
    r.d(t,{bB:()=>short,aK:()=>all,Lq:()=>labels,other:()=>other});
    let short=['1'],days=['1D'],other=[...days,...short],all=[...short,...days],labels={};
  });
  const exports = {};
  factory({}, exports, { d(target, defs) {
    for (const [key, get] of Object.entries(defs)) Object.defineProperty(target, key, { get });
  } });
  assert.deepEqual([...exports.other], ['1D', '1']);
  assert.deepEqual([...exports.aK], ['10T', '5S', '10S', '1', '1D']);
  assert.equal(exports.aK, exports.aK);
  location.pathname = '/indices/KOSPI';
  assert.deepEqual([...exports.aK], ['5S', '10S', '1', '1D']);
  location.pathname = '/indices/RFU.NQc1';
  assert.ok(exports.aK.includes('10T'));
  assert.deepEqual([...exports.bB], ['1']);
});

test('separate controls reload remembered selections when a mounted chart changes route', () => {
  const { location, state, context } = boot();
  context.localStorage = { getItem: key => key.includes('A005930') ? '5S' : '10S' };
  const hooks = new Map(), selected = [];
  let key, index;
  const React = {
    createElement(type, props, ...children) { return { type, props, children }; },
    useState(init) {
      const slot = key + ':' + index++;
      if (!hooks.has(slot)) hooks.set(slot, typeof init === 'function' ? init() : init);
      return [hooks.get(slot), next => hooks.set(slot, next)];
    },
    useEffect(callback) { callback(); },
    useRef(current) { return { current }; },
  };
  const Button = {}, Dropdown = {};
  function render() {
    const group = state.resolutionUi.render(React, Button, Dropdown, () => {},
      { resolution: '1', onSelect: value => selected.push(value) }).children[1];
    key = group.props.key;
    index = 0;
    return group.type(group.props).children[0].props.children;
  }
  render().props.onClick();
  location.pathname = '/stocks/A000660/order';
  render().props.onClick();
  assert.deepEqual(selected, ['5S', '10S']);
});

test('v32 arrow components receive the same local controls as function declarations', () => {
  const { state, transform } = boot();
  state.resolutionUi.render = (_react, _button, _dropdown, _outside, props) => props;
  const factory = transform(module=>{
    const React={useState(){}},out={j(){}},ui={FD(){}},drop={},button={};
    module.exports=({selectedResolution:r,onSelectResolution:s})=>{
      (0,React.useState)();(0,out.j)();
      return {"data-chart-v2-resolution-controls":true,children:[(0,ui.FD)(drop.t,{open:false,
        children:(0,ui.FD)(button.t,{"data-tossinvest-log":"Button"})})]};
    };
  });
  const result = {};
  factory(result);
  const onSelect = () => {};
  const { children } = result.exports({ selectedResolution: '1', onSelectResolution: onSelect });
  assert.equal(children.length, 2);
  assert.equal(children[0].resolution, '1');
  assert.equal(children[0].onSelect, onSelect);
});

test('v27 rehooks a new iframe document behind the same WindowProxy and tolerates a pinned chunk list', () => {
  const { state } = boot();
  const frame = { document: {} };
  state.patchTickRuntime(frame);
  frame.document = {};
  delete frame.webpackChunktradingview;
  state.patchTickRuntime(frame);
  const legacy = (m,e,r)=>r.d(e,{findSuitableResolutionToBuildFrom:()=>i=>i.multiplier()>1});
  const payload = [[1], { legacy }];
  frame.webpackChunktradingview.push(payload);
  assert.notEqual(payload[1].legacy, legacy);
  const pinned = Object.defineProperty({}, 'webpackChunktradingview', { value: Object.freeze([]) });
  assert.doesNotThrow(() => state.patchTickRuntime(pinned));
});

test('a read-only v27 factory leaves mutable exports in the same chunk eligible for patching', () => {
  const { state } = boot();
  const frame = {};
  state.patchTickRuntime(frame);
  const legacy = (m,e,r)=>r.d(e,{findSuitableResolutionToBuildFrom:()=>i=>i.multiplier()>1});
  const other = (m,e,r)=>r.d(e,{findSuitableResolutionToBuildFrom:()=>i=>i.multiplier()>10});
  const modules = { pinned: legacy, mutable: legacy, other };
  Object.defineProperty(modules, 'pinned', { writable: false });
  frame.webpackChunktradingview.push([[1], modules]);
  assert.equal(modules.pinned, legacy);
  assert.notEqual(modules.mutable, legacy);
  assert.equal(modules.other, other);
  assert.deepEqual([...state.legacyTickCompatibility.resolutionModules], ['mutable']);
});
