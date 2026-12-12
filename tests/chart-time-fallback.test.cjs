const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../src/local-charts/chart-time.js'), 'utf8');
const unavailable = () => { throw Error('detached chart'); };

function fixture(globals = {}) {
  const create = vm.runInNewContext(`"use strict";\n${source}\ncreateTickChartTimeCompatibility`, globals);
  const state = {};
  const patch = create({ ticksEnabled: true, isTickResolution: value => value === '10T' ? 10 : null }, state);
  const scale = {
    indexToTimePoint: index => index / 1000,
    indexToUserTime(index, extra) { return [this, index, extra]; },
  };
  const converter = {
    convertTimePointIndexToInternalTime: index => index / 1000,
    convertTimePointIndexToPublicTime(index, extra) { return [this, index, extra]; },
  };
  const chart = {
    resolution: () => '10T',
    getTimeScale: () => ({ _timeScale: scale }),
    getTimezoneApi: () => ({ getTimezone: () => 'Asia/Seoul' }),
    _getTimeConverter: () => converter,
  };
  const widget = { chart: () => chart, activeChart: () => chart };
  return { patch, widget, chart, converter, scale, state };
}

test('immutable widget, chart, converter and scale leave the site callable in strict mode', () => {
  for (const layer of ['widget', 'chart', 'converter', 'scale']) {
    const f = fixture();
    Object.freeze(f[layer]);
    f.patch(f.widget);
    assert.equal(f.widget.chart(), f.chart);
    assert.equal(f.widget.activeChart()._getTimeConverter(), f.converter);
    const publicTime = f.converter.convertTimePointIndexToPublicTime(16, true);
    const localTime = f.scale.indexToUserTime(16, true);
    if (layer === 'scale') assert.equal(publicTime, 0.016);
    else assert.deepEqual(publicTime, [f.converter, 16, true]);
    if (layer === 'converter') assert.equal(localTime.getTime(), 32400016);
    else assert.deepEqual(localTime, [f.scale, 16, true]);
    assert.equal(f.state.tickTimeConvertersPatched, Number(layer === 'scale'));
    assert.equal(f.state.tickTimeScalesPatched, Number(layer === 'converter'));
  }
});

test('inaccessible iframe or scale does not block UTC conversion, and a recovered scale can reconnect', () => {
  for (const probe of ['frame', 'scale']) {
    const f = fixture();
    const getTimeScale = f.chart.getTimeScale;
    if (probe === 'frame') f.widget._iFrame = { get contentWindow() { return unavailable(); } };
    else f.chart.getTimeScale = unavailable;
    f.patch(f.widget);
    assert.equal(f.widget.chart()._getTimeConverter().convertTimePointIndexToPublicTime(15), 0.015);
    f.widget._iFrame = null;
    f.chart.getTimeScale = getTimeScale;
    f.widget.chart()._getTimeConverter();
    assert.equal(f.scale.indexToUserTime(15).getTime(), 32400015);
  }
});

test('a stale tick probe falls back with the original receiver and arguments', () => {
  const f = fixture();
  f.patch(f.widget);
  f.widget.chart()._getTimeConverter();
  const checkScale = () => assert.deepEqual(f.scale.indexToUserTime(15, true), [f.scale, 15, true]);
  const checkConverter = () => assert.deepEqual(
    f.converter.convertTimePointIndexToPublicTime(16, false), [f.converter, 16, false]);
  f.chart.getTimezoneApi = unavailable;
  checkScale();
  f.chart.getTimezoneApi = () => ({ getTimezone: () => 'UTC' });
  f.scale.indexToTimePoint = unavailable;
  f.converter.convertTimePointIndexToInternalTime = unavailable;
  checkScale();
  checkConverter();
  f.chart.resolution = unavailable;
  checkScale();
  checkConverter();
});

test('original method errors still propagate exactly once', () => {
  const f = fixture();
  let calls = 0;
  f.chart._getTimeConverter = () => { calls++; throw Error('native failure'); };
  f.patch(f.widget);
  assert.throws(() => f.widget.chart()._getTimeConverter(), /native failure/);
  assert.equal(calls, 1);
});

test('tick bursts share timezone work within each second and retain distinct milliseconds', () => {
  let formats = 0;
  class Formatter extends Intl.DateTimeFormat {
    formatToParts(time) { formats++; return super.formatToParts(time); }
  }
  const f = fixture({ Intl: { DateTimeFormat: Formatter } });
  f.patch(f.widget);
  f.widget.chart()._getTimeConverter();
  for (let i = -10; i < 1000; i++) assert.equal(f.scale.indexToUserTime(i).getTime(), 32400000 + i);
  assert.equal(formats, 2);
  f.chart.getTimezoneApi = () => ({ getTimezone: () => 'America/New_York' });
  assert.equal(f.scale.indexToUserTime(999).getTime(), -18000000 + 999);
});
