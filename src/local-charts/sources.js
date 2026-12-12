function createTradeSources(trades, resolutions) {
  const { currentInstrumentCode, normalizeInstrumentCode, isFuturesInstrument } = resolutions;
  const { getBucket, addTick, notifyTick, hasBucket } = trades;
  const renderedRows = new WeakMap();
  let renderedTitle, titleCode;
  let indexSeedAttempts = 0;
  let lastObservedPathname = location.pathname;
  let scanTimer = null;

  function parseDisplayedNumber(text) {
    if (typeof text !== "string") return null;
    return finiteNumber(text.replace(/[^0-9.+-]/g, ""));
  }

  function parseTableTime(text) {
    const match = String(text)
      .trim()
      .match(/^([01]?\d|2[0-3]):([0-5]\d):([0-5]\d)$/);
    if (!match) return null;
    const now = new Date();
    const time = new Date(now);
    time.setHours(Number(match[1]), Number(match[2]), Number(match[3]), 0);
    if (time.getTime() > now.getTime() + 21_600_000) time.setDate(time.getDate() - 1);
    return time.getTime();
  }
  function parseIncomingTime(value) {
    if (typeof value !== "string" && typeof value !== "number") return null;
    if (typeof value === "string" && /^\d{1,2}:\d{2}:\d{2}$/.test(value.trim())) return parseTableTime(value);
    const time = new Date(value).getTime();
    return Number.isFinite(time) ? time : null;
  }
  function isRealtimeTradesTable(table) {
    let hasTradePrice = false;
    let hasTime = false;
    for (const cell of table.querySelectorAll("thead th")) {
      const text = cell.textContent?.replace(/\s+/g, " ").trim() ?? "";
      hasTradePrice ||= text.includes("체결가");
      hasTime ||= text === "시간" || text.endsWith(" 시간");
      if (hasTradePrice && hasTime) return true;
    }
    return false;
  }
  function seedIndexPrice(code) {
    const titleMatch = renderedTitle.match(/^\s*([+-]?\d[\d,]*(?:\.\d+)?)/);
    const price = titleMatch ? parseDisplayedNumber(titleMatch[1]) : null;
    if (price == null || price <= 0) return;
    addTick(code, {
      time: Date.now(),
      volume: 0,
      cumulativeVolume: null,
      priceUsd: price,
      priceKrw: price,
      source: "loaded-index-summary",
    });
  }

  function addHistoricalTicks(code, ticks) {
    let added = false;
    for (const tick of ticks) added = addTick(code, tick, false) || added;
    if (!added) return;
    const latest = getBucket(code).ticks.at(-1);
    if (latest) notifyTick(code, latest);
  }

  function scanLoadedTrades() {
    // getBars can request a synchronous scan before the scheduled scan runs.
    cancelTradesScan();
    if (lastObservedPathname !== location.pathname) {
      lastObservedPathname = location.pathname;
      indexSeedAttempts = 0;
    }
    const code = currentInstrumentCode();
    // During SPA navigation the old title and rows can outlive the URL.
    const title = document.title;
    if (title !== renderedTitle) {
      renderedTitle = title;
      titleCode = code;
    }
    if (!code) return;
    // Index pages have no executions table. Seed one bar from the price that
    // Toss already rendered, then let the existing index WebSocket update it.
    // This reads the DOM/title only and issues no request.
    if (/^\/indices\//.test(location.pathname)) {
      const bucket = getBucket(code);
      if (!bucket.ticks.length && titleCode === code) seedIndexPrice(code);
      if (!bucket.ticks.length && ++indexSeedAttempts < 20) scheduleTradesScan(250);
      return;
    }
    let table = null;
    for (const candidate of document.querySelectorAll("table"))
      if (isRealtimeTradesTable(candidate)) {
        table = candidate;
        break;
      }
    if (!table) return;
    const parsed = [];
    for (const row of table.querySelectorAll("tbody tr")) {
      const cells = row.cells;
      if (cells.length < 5) continue;
      const priceText = cells[0].textContent?.trim() ?? "";
      const volumeText = cells[1].textContent;
      const cumulativeText = cells[3].textContent;
      const timeText = cells[4].textContent;
      const previous = renderedRows.get(row);
      if (previous && previous.priceText === priceText && previous.volumeText === volumeText &&
          previous.cumulativeText === cumulativeText && previous.timeText === timeText) {
        if (previous.code === code) parsed.push(previous.tick);
        continue;
      }
      const price = parseDisplayedNumber(priceText);
      const volume = parseDisplayedNumber(volumeText);
      const cumulativeVolume = parseDisplayedNumber(cumulativeText);
      const time = parseTableTime(timeText);
      if (price == null || volume == null || time == null) continue;
      const tick = {
        time,
        volume,
        cumulativeVolume,
        priceUsd: priceText.includes("$") ? price : null,
        priceKrw: priceText.includes("$") ? null : price,
        source: "loaded-trades-table",
        isTrade: true,
      };
      renderedRows.set(row, { code, priceText, volumeText, cumulativeText, timeText, tick });
      parsed.push(tick);
    }
    // The table is newest-first. Reverse before the stable time sort so trades
    // sharing the same displayed second retain their chronological direction.
    parsed.reverse().sort((a, b) => a.time - b.time);
    addHistoricalTicks(code, parsed);
  }
  function scheduleTradesScan(delay = 30) {
    if (null == scanTimer) scanTimer = setTimeout(scanLoadedTrades, delay);
  }
  function cancelTradesScan() {
    if (scanTimer != null) clearTimeout(scanTimer);
    scanTimer = null;
  }

  function observeWorkerMessage(data) {
    if (!data || "send" !== data.scope || "messageReceived" !== data.type) return;
    const destination = String(data.data?.destination ?? data.destination ?? "").split(/[?#]/, 1)[0];
    if (destination.includes("/bidoffer/")) return;
    const parsed = parseWorkerBody(data);
    if (!parsed) return;
    const destinationCode = normalizeInstrumentCode(destination.slice(destination.lastIndexOf("/") + 1));
    const code = normalizeInstrumentCode(parsed.code ?? parsed.productCode ?? parsed.stockCode ?? destinationCode);
    const currentCode = currentInstrumentCode();
    if (!code || (code !== currentCode && !hasBucket(code))) return;
    if (destinationCode && destinationCode.toUpperCase() !== code.toUpperCase()) return;
    const indexTopic = destination.includes("/stock/index/");
    const isIndicatorUpdate = indexTopic || (code === currentCode && /^\/indices\//.test(location.pathname));
    const isTrade = destination.includes("/trade/") || (indexTopic && isFuturesInstrument(code));
    const time = parseIncomingTime(parsed.dt) ?? (isIndicatorUpdate && !isTrade ? Date.now() : null);
    const close = finiteNumber(parsed.close);
    const closeKrw = finiteNumber(parsed.closeKrw);
    const volume = finiteNumber(parsed.volume) ?? (isIndicatorUpdate || destination.includes("/quote/") ? 0 : null);
    if (!Number.isFinite(time) || volume == null || (close == null && closeKrw == null)) return;
    addTick(code, {
      time,
      // Quote and summary snapshots can repeat the last trade or session volume.
      volume: isTrade || indexTopic ? volume : 0,
      cumulativeVolume: finiteNumber(parsed.cumulativeVolume),
      priceUsd: close,
      priceKrw: closeKrw,
      session: parsed.session,
      source: "existing-websocket",
      isTrade,
    });
  }

  function ingestTickResponse(code, payload) {
    // The symbol may have been evicted while the cloned body was being read.
    if (code !== currentInstrumentCode() && !hasBucket(code)) return;
    const rows = Array.isArray(payload)
      ? payload
      : Array.isArray(payload?.data)
        ? payload.data
        : Array.isArray(payload?.body)
          ? payload.body
          : null;
    if (!rows) return;
    const ticks = rows
      .map((row) => ({
        time: parseIncomingTime(row?.dt ?? row?.time),
        volume: finiteNumber(row?.volume),
        cumulativeVolume: finiteNumber(row?.cumulativeVolume),
        priceUsd: finiteNumber(row?.close),
        priceKrw: finiteNumber(row?.closeKrw),
        session: row?.session,
        source: "existing-ticks-response",
        isTrade: true,
      }))
      .filter((tick) => null != tick.time && null != tick.volume);
    // Toss's ticks endpoint is newest-first.
    ticks.reverse().sort((a, b) => a.time - b.time);
    addHistoricalTicks(code, ticks);
  }

  function observeTickResponses() {
    if (typeof window.fetch !== "function" || window.fetch.__tossLocalSecondsTapped) return;
    const originalFetch = window.fetch;
    const tickPath = /^[^?#]*\/api\/v2\/stock-prices\/([^/?#]+)\/ticks(?:[?#]|$)/;
    function observedFetch(...args) {
      const request = originalFetch.apply(this, args);
      try {
        const input = args[0];
        const url = typeof input === "string" || input instanceof URL ? String(input) : input?.url;
        const match = url && tickPath.exec(url);
        if (url && !match) return request;
        // Attach before returning so the clone precedes the caller's body read.
        // Unrelated fetches retain their original promise and scheduling.
        request.then((response) => {
          if (response.ok === false) return;
          const code = normalizeInstrumentCode((match || tickPath.exec(response.url))?.[1]);
          if (!code || (code !== currentInstrumentCode() && !hasBucket(code))) return;
          return response.clone().json().then((payload) => ingestTickResponse(code, payload));
        }).catch(() => {});
      } catch {
        // Observing the already-issued response must never affect Toss's request.
      }
      return request;
    }
    Object.setPrototypeOf(observedFetch, originalFetch);
    Object.defineProperty(observedFetch, "__tossLocalSecondsTapped", {
      value: true,
    });
    Reflect.set(window, "fetch", observedFetch);
  }

  function start() {
    runtime.workerHub.onMessage(observeWorkerMessage);
    observeTickResponses();
    onDocumentReady(() => {
      scheduleTradesScan();
      new MutationObserver(() => {
        if (lastObservedPathname !== location.pathname) {
          lastObservedPathname = location.pathname;
          indexSeedAttempts = 0;
          cancelTradesScan();
          scheduleTradesScan(120);
          return;
        }
        if (scanTimer != null) return;
        const code = currentInstrumentCode();
        if (!code || !/^\/(?:stocks|indices)\//.test(location.pathname)) return;
        if (hasBucket(code) && getBucket(code).ticks.length) return;
        if (indexSeedAttempts >= 20 && renderedTitle === document.title) return;
        scheduleTradesScan(250);
      }).observe(document.documentElement, { childList: true, subtree: true });
    });
  }

  return { scanLoadedTrades, start };
}
