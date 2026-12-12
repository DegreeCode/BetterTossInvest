function createLocalResolutions() {
  const secondsEnabled = settings.modules.enableSec;
  const ticksEnabled = settings.modules.enableTick;
  const SECOND_PRESETS = settings.enableSec.presets;
  const MAX_TICKS_PER_SYMBOL = settings.enableSec.maxTicksPerSymbol;
  const TICK_RESOLUTIONS = settings.enableTick.presets.map((count) => `${count}T`);
  const SECOND_MULTIPLIERS = Array.from({ length: 60 }, (_, index) => String(index + 1));
  const SECOND_RESOLUTIONS = SECOND_MULTIPLIERS.map((value) => `${value}S`);
  const FUTURE = /^(?:INDEX:)?RFU\.(NQ|ES|RTY)C1$/i;

  let cachedInstrumentPathname = null;
  let cachedInstrumentCode = null;
  function unpackSymbol(value) {
    if (value == null) return "";
    let code = String(value).trim();
    if (code.includes("%")) {
      try { code = decodeURIComponent(code); } catch {}
    }
    if (code.startsWith("={")) {
      try {
        const extended = JSON.parse(code.slice(1));
        const symbol = extended.symbol ?? extended.ticker ?? extended.proName;
        if (typeof symbol === "string") code = symbol;
      } catch {}
    }
    return code.replace(/[?#].*$/, "").trim();
  }
  function normalizeInstrumentCode(value) {
    // Common stock codes arrive on every worker message, already canonical.
    if (typeof value === "string" && /^[A-Z]+\d+$/.test(value)) return value;
    let code = unpackSymbol(value);
    // TradingView can omit the domestic A prefix. Only infer it for a bare
    // number if the active stock route confirms the exact same code.
    const domestic = code.match(/^(?:(?:KRX|NXT):A?|A)(\d{6})$/i);
    if (domestic) return `A${domestic[1]}`;
    if (/^\d{6}$/.test(code) && location.pathname.match(/^\/stocks\/A(\d{6})(?:\/|$)/i)?.[1] === code)
      return `A${code}`;
    // TradingView uppercases chart.symbol(), including the futures c1 suffix.
    const future = code.match(FUTURE);
    if (future) return `RFU.${future[1].toUpperCase()}c1`;
    code = code.replace(/^INDEX:/i, "");
    return /^exchange-rate$/i.test(code) ? "EXCHANGE_RATE" : code;
  }
  function currentInstrumentCode() {
    if (cachedInstrumentPathname === location.pathname) return cachedInstrumentCode;
    cachedInstrumentPathname = location.pathname;
    const stockMatch = location.pathname.match(/\/stocks\/([^/]+)/);
    const indexMatch = location.pathname.match(/\/indices\/([^/?#]+)/);
    const match = stockMatch ?? indexMatch;
    cachedInstrumentCode = match ? normalizeInstrumentCode(match[1]) : null;
    return cachedInstrumentCode;
  }

  function isSecondsResolution(resolution) {
    const match = String(resolution).match(/^(\d+)S$/);
    if (!match) return null;
    const seconds = Number(match[1]);
    return Number.isInteger(seconds) && seconds >= 1 && seconds <= 60 ? seconds : null;
  }
  function isTickResolution(resolution) {
    const match = String(resolution).match(/^(\d+)T$/);
    const count = match ? Number(match[1]) : NaN;
    return Number.isInteger(count) && count >= 1 && count <= Math.min(10_000, MAX_TICKS_PER_SYMBOL) ? count : null;
  }

  function isFuturesInstrument(code) {
    // Toss exposes these futures through /indices and resolves their type as
    // "index", but their socket messages carry volume and cumulativeVolume.
    return FUTURE.test(unpackSymbol(code));
  }
  function supportsTickBars(symbolInfo) {
    if (!ticksEnabled) return false;
    const ticker = unpackSymbol(symbolInfo?.ticker);
    const name = unpackSymbol(symbolInfo?.name);
    if (FUTURE.test(ticker || name || currentInstrumentCode())) return true;
    return !/^\/indices\//.test(location.pathname) && !/^index$/i.test(symbolInfo?.type) &&
      !/^INDEX:/i.test(ticker) && !/^INDEX:/i.test(name);
  }
  function symbolCode(symbolInfo) {
    return normalizeInstrumentCode(symbolInfo?.ticker) || normalizeInstrumentCode(symbolInfo?.name) || currentInstrumentCode() || "";
  }

  function patchResolutionList(list, symbolInfo) {
    return Array.from(new Set([
      ...(Array.isArray(list) ? list.map(String) : []),
      ...(secondsEnabled ? SECOND_RESOLUTIONS : []),
      ...(supportsTickBars(symbolInfo) ? TICK_RESOLUTIONS : []),
    ]));
  }

  return {
    secondsEnabled, ticksEnabled, SECOND_PRESETS, SECOND_RESOLUTIONS, SECOND_MULTIPLIERS,
    TICK_RESOLUTIONS, MAX_TICKS_PER_SYMBOL,
    normalizeInstrumentCode, currentInstrumentCode, symbolCode, isFuturesInstrument,
    isSecondsResolution, isTickResolution, supportsTickBars, patchResolutionList,
  };
}
