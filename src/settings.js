const SETTINGS_KEY = "better-toss-invest-settings-v1-release";
if (window.__TOSS_INTEGRATED__) {
  console.warn("[Toss Integrated] 다른 통합판이 이미 실행 중이라 현재 스크립트를 중단합니다.");
  return;
}
const DEFAULTS = {
  modules: {
    bidAsk: true,
    midQuote: true,
    hollowCandles: true,
    indexChartUnlock: true,
    enableSec: false,
    enableTick: false,
    noWait: true,
  },
  bidAsk: {
    maxCachedSymbols: 1_000,
  },
  midQuote: {
    insertIntoOrderBook: false,
    alwaysShow: false,
    compactRows: false,
    showVolume: true,
    hideSideInfo: false,
  },
  enableSec: {
    presets: [1, 3, 5, 10, 15, 30, 60],
    maxTicksPerSymbol: 50_000,
    maxSymbolBuckets: 6,
  },
  enableTick: {
    presets: [10, 30, 100, 300, 1_000],
  },
  noWait: {
    intervalMs: 16,
  },
};
const isPlainObject = (value) => value && typeof value === "object" && !Array.isArray(value);
function settingNumber(value) {
  if (typeof value === "number") return value;
  return typeof value === "string" && value.trim() ? Number(value) : NaN;
}
function clampNumber(value, fallback, min, max) {
  const number = settingNumber(value);
  return Number.isFinite(number) ? Math.min(max, Math.max(min, Math.round(number))) : fallback;
}
function normalizePresets(value, fallback, max) {
  const presets = new Set();
  if (Array.isArray(value)) {
    for (const item of value) {
      const count = settingNumber(item);
      if (Number.isInteger(count) && count >= 1 && count <= max) presets.add(count);
    }
  }
  return presets.size ? [...presets].sort((a, b) => a - b) : [...fallback];
}
function mergeKnownSettings(target, source) {
  if (!isPlainObject(source)) return;
  for (const [key, value] of Object.entries(source)) {
    if (!Object.hasOwn(target, key)) continue;
    if (isPlainObject(target[key])) {
      mergeKnownSettings(target[key], value);
    } else if (typeof target[key] !== "boolean" || typeof value === "boolean") {
      target[key] = value;
    }
  }
}

function normalizeSettings(value) {
  const settings = structuredClone(DEFAULTS);
  mergeKnownSettings(settings, value);
  settings.bidAsk.maxCachedSymbols = clampNumber(settings.bidAsk.maxCachedSymbols, 1_000, 10, 10_000);
  settings.enableSec.maxTicksPerSymbol = clampNumber(settings.enableSec.maxTicksPerSymbol, 50_000, 1_000, 200_000);
  settings.enableSec.maxSymbolBuckets = clampNumber(settings.enableSec.maxSymbolBuckets, 6, 1, 30);
  settings.enableSec.presets = normalizePresets(settings.enableSec.presets, DEFAULTS.enableSec.presets, 60);
  settings.enableTick.presets = normalizePresets(
    settings.enableTick.presets, DEFAULTS.enableTick.presets, Math.min(10_000, settings.enableSec.maxTicksPerSymbol),
  );
  settings.noWait.intervalMs = clampNumber(settings.noWait.intervalMs, 16, 8, 1_000);
  return settings;
}
function loadSettings() {
  try {
    return normalizeSettings(JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "null"));
  } catch {
    return normalizeSettings(null);
  }
}
const settings = loadSettings();
