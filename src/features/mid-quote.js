function installMidQuote() {
  const BOOK_LIST_PAIRS = [
    ["SellOrderBookKrComp", "BuyOrderBookKrComp"],
    ["SellOrderBookNarrowKr", "BuyOrderBookNarrowKr"],
  ];
  const VOLUME_ATTRIBUTE = "data-bti-mid-volume";
  const ORDER_ROW_ATTRIBUTE = "data-bti-mid-order-row";
  const STYLE_ID = "better-toss-mid-quote-style";
  const ALL_ENHANCEMENT_SELECTOR = `[${VOLUME_ATTRIBUTE}], [data-bti-mid-info-hidden], [data-bti-mid-order-host], [data-bti-mid-order-center], [data-bti-mid-order-grid]`;
  const OWN_CONTAINER_SELECTOR = `[${VOLUME_ATTRIBUTE}], [data-bti-mid-order-host]`;
  const INSERT_INTO_ORDER_BOOK = settings.midQuote.insertIntoOrderBook;
  const ALWAYS_SHOW = settings.midQuote.alwaysShow;
  const HIDE_SIDE_INFO = settings.midQuote.hideSideInfo;
  const SHOW_VOLUME = settings.midQuote.showVolume && !HIDE_SIDE_INFO;
  const UPDATE_INFO = SHOW_VOLUME || HIDE_SIDE_INFO;
  if (!INSERT_INTO_ORDER_BOOK && !UPDATE_INFO) return;
  const INFO_SELECTOR = 'ul[data-list-name="QuotesInfoKr"]';
  const WATCHED_LISTS = INSERT_INTO_ORDER_BOOK
    ? [INFO_SELECTOR, 'ul[data-list-name="TradingStrengthKr"]', ...BOOK_LIST_PAIRS.flat().map((name) => `ul[data-list-name="${name}"]`)].join(", ")
    : INFO_SELECTOR;
  const ROW_HEIGHT = settings.midQuote.compactRows ? 32 : 40;
  const numberFormat = new Intl.NumberFormat("ko-KR", {
    maximumFractionDigits: 4,
  });
  const bookByCode = new Map();
  const tradeByCode = new Map();
  const observedInfoLists = new WeakSet();
  let renderFrame = 0;
  let resumeTimer = 0;
  let observer = null;
  let cachedDomesticPathname = null;
  let cachedDomesticCode = "";
  let renderedCode = "";
  function normalizeCode(value) {
    const code = String(value ?? "")
      .trim()
      .toUpperCase();
    return /^A[0-9A-Z]{6}$/.test(code) ? code.slice(1) : code;
  }
  function currentDomesticCode() {
    if (cachedDomesticPathname === location.pathname) return cachedDomesticCode;
    cachedDomesticPathname = location.pathname;
    const match = location.pathname.match(/^\/stocks\/([^/?#]+)\/order(?:\/|$)/i);
    cachedDomesticCode = "";
    if (match) {
      try {
        const routeCode = decodeURIComponent(match[1]).toUpperCase();
        if (/^A[0-9A-Z]{6}$/.test(routeCode)) cachedDomesticCode = normalizeCode(routeCode);
      } catch {
        // 잘못 인코딩된 경로에서는 직전 종목의 호가를 지운다.
      }
    }
    return cachedDomesticCode;
  }
  function quoteNumber(value) {
    return finiteNumber(typeof value === "string" ? value.replaceAll(",", "") : value);
  }
  function nonNegativeInteger(value) {
    const number = quoteNumber(value);
    return null === number ? 0 : Math.max(0, Math.round(number));
  }
  function dominantVolume(row) {
    return "bid" === row.side ? row.bidVolume : "offer" === row.side ? row.offerVolume : Math.max(row.bidVolume, row.offerVolume);
  }
  function volumeLabel(row, accessible = false) {
    const volume = numberFormat.format(dominantVolume(row));
    return accessible ? `${"bid" === row.side ? "매수" : "offer" === row.side ? "매도" : "중립"} ${volume}주` : volume;
  }
  function changeLabel(price, basePrice) {
    if (null === basePrice || basePrice <= 0) return "";
    const percent = ((price - basePrice) / basePrice) * 100;
    return `${percent > 0 ? "+" : ""}${percent.toFixed(2)}%`;
  }
  function touchLimitedMap(map, key, value) {
    map.delete(key);
    map.set(key, value);
    if (map.size > 30) map.delete(map.keys().next().value);
  }
  function clearGridLayout(element) {
    element.removeAttribute("data-bti-mid-order-grid");
    element.style.removeProperty("--bti-mid-order-height");
  }
  function removeEnhancements() {
    for (const element of document.querySelectorAll(ALL_ENHANCEMENT_SELECTOR))
      if (element.hasAttribute(VOLUME_ATTRIBUTE) || element.hasAttribute("data-bti-mid-order-host")) element.remove();
      else {
        element.removeAttribute("data-bti-mid-info-hidden");
        element.removeAttribute("data-bti-mid-order-center");
        if (element.hasAttribute("data-bti-mid-order-grid")) clearGridLayout(element);
      }
  }
  function labelElement(row) {
    for (const element of row.querySelectorAll("*"))
      if (0 === element.children.length && "중간호가" === element.textContent.trim()) return element;
    return null;
  }
  function nativePriceText(root, label) {
    let text = "";
    for (const node of root.childNodes) {
      if (node === label || node.hasAttribute?.(VOLUME_ATTRIBUTE)) continue;
      if (node instanceof Element) text += nativePriceText(node, label);
      else if (node.nodeType === 3) text += node.textContent;
    }
    return text;
  }
  function updateNativeInfo(rows) {
    const active = new Set();
    for (const list of document.querySelectorAll(INFO_SELECTOR)) {
      // React가 가격 텍스트만 바꾸는 경우를 위해 기준정보 목록에만 문자 변경을 감시한다.
      if (!observedInfoLists.has(list)) {
        observer.observe(list, { characterData: true, subtree: true });
        observedInfoLists.add(list);
      }
      const available = new Set(rows);
      for (const row of list.children) {
        if (!HIDE_SIDE_INFO && !available.size) break;
        if (!(row instanceof HTMLElement)) continue;
        const label = labelElement(row);
        if (!label) continue;
        if (HIDE_SIDE_INFO) {
          active.add(row);
          const separator = row.previousElementSibling;
          if (separator?.matches("hr")) active.add(separator);
          continue;
        }

        let valueRoot = row;
        for (const child of row.children)
          if (!child.contains(label) && !child.hasAttribute(VOLUME_ATTRIBUTE)) valueRoot = child;
        const text = nativePriceText(valueRoot, label).trim().replace(/^₩/, "").replace(/원$/, "");
        const nativePrice = quoteNumber(text);
        const style = valueRoot.getAttribute("style") ?? "";
        const hint = style.includes("blue") ? "offer" : style.includes("red") ? "bid" : null;
        // 한 시장의 수량이 없거나 화면이 늦게 갱신될 때 다른 가격에 수량을 붙이지 않는다.
        let data;
        for (const candidate of available) {
          if (candidate.price !== nativePrice) continue;
          data ??= candidate;
          if (candidate.side === hint) {
            data = candidate;
            break;
          }
        }
        if (!data) continue;
        available.delete(data);
        let volume = valueRoot.querySelector(`:scope > [${VOLUME_ATTRIBUTE}]`);
        if (!volume) {
          volume = document.createElement("span");
          volume.setAttribute(VOLUME_ATTRIBUTE, "");
          valueRoot.appendChild(volume);
        }
        const compactLabel = volumeLabel(data);
        const fullLabel = volumeLabel(data, true);
        if (volume.textContent !== compactLabel) volume.textContent = compactLabel;
        if (volume.title !== fullLabel) volume.title = fullLabel;
        if (volume.getAttribute("aria-label") !== fullLabel) volume.setAttribute("aria-label", fullLabel);
        active.add(volume);
      }
    }
    if (HIDE_SIDE_INFO) {
      for (const element of active)
        if (!element.hasAttribute("data-bti-mid-info-hidden")) element.setAttribute("data-bti-mid-info-hidden", "");
      for (const element of document.querySelectorAll("[data-bti-mid-info-hidden]"))
        if (!active.has(element)) element.removeAttribute("data-bti-mid-info-hidden");
    } else {
      for (const element of document.querySelectorAll(`[${VOLUME_ATTRIBUTE}]`))
        if (!active.has(element)) element.remove();
    }
  }
  function createVolumeCell() {
    const cell = document.createElement("span");
    const bar = document.createElement("div");
    bar.setAttribute("data-bti-mid-volume-bar", "");
    bar.appendChild(document.createElement("span"));
    cell.appendChild(bar);
    return cell;
  }
  function createPriceCell() {
    const cell = document.createElement("div");
    cell.setAttribute("data-bti-mid-price", "");
    const line = document.createElement("div");
    line.setAttribute("data-bti-mid-price-line", "");
    const market = document.createElement("span");
    market.setAttribute("data-bti-mid-market", "");
    line.append(market, document.createElement("b"));
    cell.append(line, document.createElement("small"));
    return cell;
  }
  function cleanupOrderBook(activeHosts, activeCenters, activeGrids) {
    for (const element of document.querySelectorAll(
      "[data-bti-mid-order-host], [data-bti-mid-order-center], [data-bti-mid-order-grid]",
    ))
      if (element.hasAttribute("data-bti-mid-order-host")) {
        if (!activeHosts?.has(element)) element.remove();
      } else {
        if (element.hasAttribute("data-bti-mid-order-center") && !activeCenters?.has(element))
          element.removeAttribute("data-bti-mid-order-center");
        if (element.hasAttribute("data-bti-mid-order-grid") && !activeGrids?.has(element)) clearGridLayout(element);
      }
  }
  function ensureMidQuoteStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = `\n          [data-bti-mid-info-hidden] {\n            display: none !important;\n          }\n          [${VOLUME_ATTRIBUTE}] {\n            display: inline-block;\n            max-width: min(24vw, 86px);\n            margin-inline-start: 6px;\n            overflow: hidden;\n            color: currentColor;\n            font-size: 11px;\n            font-variant-numeric: tabular-nums;\n            line-height: 1.2;\n            text-overflow: ellipsis;\n            vertical-align: baseline;\n            white-space: nowrap;\n          }\n          [data-bti-mid-order-host] {\n            position: relative;\n            z-index: 1;\n            display: grid;\n            width: 100%;\n            min-width: 0;\n          }\n          [data-bti-mid-order-center] {\n            flex: 0 0 auto !important;\n            height: auto !important;\n            margin-block: 0 !important;\n            background: none !important;\n          }\n          [data-bti-mid-order-grid] {\n            grid-template-rows: minmax(0, 1fr) var(--bti-mid-order-height, auto) minmax(0, 1fr) !important;\n          }\n          [${ORDER_ROW_ATTRIBUTE}] {\n            box-sizing: border-box;\n            display: grid !important;\n            grid-template-columns: minmax(0, 1fr) minmax(104px, 1.2fr) minmax(0, 1fr);\n            width: 100%;\n            min-width: 0;\n            min-height: ${ROW_HEIGHT}px;\n            align-items: center;\n            padding: 0;\n            border-block: 1px solid rgba(128, 128, 128, .14);\n            background: rgba(128, 128, 128, .07);\n            font-variant-numeric: tabular-nums;\n          }\n          [${ORDER_ROW_ATTRIBUTE}][data-side="offer"] {\n            color: var(--wts-adaptive-blue600, #3182f6);\n          }\n          [${ORDER_ROW_ATTRIBUTE}][data-side="bid"] {\n            color: var(--wts-adaptive-red600, #f04452);\n          }\n          [${ORDER_ROW_ATTRIBUTE}][data-side="neutral"] {\n            color: var(--wts-adaptive-grey700, #4e5968);\n          }\n          [${ORDER_ROW_ATTRIBUTE}] > span {\n            position: relative;\n            display: flex;\n            height: 100%;\n            align-items: center;\n            overflow: visible;\n          }\n          [data-bti-mid-price] {\n            box-sizing: border-box;\n            width: fit-content;\n            max-width: 100%;\n            min-width: min(100%, 100px);\n            overflow: hidden;\n            align-self: stretch;\n            justify-self: center;\n            display: flex;\n            position: relative;\n            flex-direction: column;\n            align-items: center;\n            justify-content: center;\n            padding-inline: 5px;\n            text-overflow: ellipsis;\n            white-space: nowrap;\n          }\n          [${ORDER_ROW_ATTRIBUTE}] > span:first-child {\n            justify-content: flex-end;\n          }\n          [${ORDER_ROW_ATTRIBUTE}] > span:last-child {\n            justify-content: flex-start;\n          }\n          [${ORDER_ROW_ATTRIBUTE}][data-current="true"] > [data-bti-mid-price]::before {\n            content: "";\n            position: absolute;\n            inset: 0;\n            border-radius: 8px;\n            box-shadow: inset 0 0 0 1px var(--wts-adaptive-grey700, #4e5968);\n          }\n          [data-bti-mid-price-line] {\n            display: flex;\n            max-width: 100%;\n            min-width: 0;\n            align-items: center;\n            justify-content: center;\n            gap: 3px;\n          }\n          [data-bti-mid-price-line] > b {\n            min-width: 0;\n            overflow: hidden;\n            font-size: 14px;\n            font-weight: 600;\n            line-height: 1.25;\n            text-overflow: ellipsis;\n          }\n          [data-bti-mid-price] > small {\n            margin-top: -2px;\n            font-size: 11px;\n            font-weight: 500;\n            line-height: 1.25;\n          }\n          [data-bti-mid-market] {\n            position: static;\n            flex: 0 0 auto;\n            padding: 1px 2px;\n            border-radius: 3px;\n            background: var(--wts-adaptive-grey100, #f2f4f6);\n            color: var(--wts-adaptive-grey600, #6b7684);\n            font-size: 8px;\n            font-weight: 600;\n            line-height: 1.2;\n          }\n          [data-bti-mid-volume-bar] {\n            position: relative;\n            height: 24px;\n            min-width: 0;\n          }\n          [data-bti-mid-volume-bar][data-side="offer"] {\n            border-radius: 6px 0 0 6px;\n            background: var(--wts-adaptive-blue50, #e8f3ff);\n          }\n          [data-bti-mid-volume-bar][data-side="bid"] {\n            border-radius: 0 6px 6px 0;\n            background: var(--wts-adaptive-red50, #ffeeee);\n          }\n          [data-bti-mid-volume-bar] > span {\n            position: absolute;\n            top: 3px;\n            font-size: 12px;\n            font-weight: 400;\n            white-space: nowrap;\n          }\n          [data-bti-mid-volume-bar][data-side="offer"] > span {\n            right: 6px;\n          }\n          [data-bti-mid-volume-bar][data-side="bid"] > span {\n            left: 6px;\n          }\n        `;
    (document.head || document.documentElement).appendChild(style);
  }

  function buildMidQuoteRows(book) {
    const prices = Array.isArray(book?.midPrices) ? book.midPrices : [];
    const bidVolumes = Array.isArray(book?.midBidVolumes) ? book.midBidVolumes : [];
    const offerVolumes = Array.isArray(book?.midOfferVolumes) ? book.midOfferVolumes : [];
    const rows = [];
    for (let index = 0; index < Math.min(2, prices.length); index += 1) {
      const price = quoteNumber(prices[index]);
      const bidVolume = nonNegativeInteger(bidVolumes[index]);
      const offerVolume = nonNegativeInteger(offerVolumes[index]);
      if (!(null === price || price <= 0 || (!ALWAYS_SHOW && bidVolume === offerVolume)))
        rows.push({
          price,
          bidVolume,
          offerVolume,
          market: 0 === index ? "KRX" : "NXT",
          side: bidVolume === offerVolume ? "neutral" : bidVolume > offerVolume ? "bid" : "offer",
        });
    }
    if (!INSERT_INTO_ORDER_BOOK || !rows.length) return rows;
    let maxVolume = 1;
    for (const values of [book?.bidVolumes, book?.offerVolumes])
      if (Array.isArray(values)) for (const value of values) maxVolume = Math.max(maxVolume, nonNegativeInteger(value));
    for (const row of rows) maxVolume = Math.max(maxVolume, dominantVolume(row));
    return rows.map((row) => ({
      ...row,
      volumePercent: Math.min(100, (dominantVolume(row) / maxVolume) * 100),
    }));
  }

  function renderMidQuoteRows(rows, currentPrice, basePrice) {
    const active = new Set();
    const activeCenters = new Set();
    const activeGrids = new Set();
    if (0 === rows.length) {
      cleanupOrderBook();
      return;
    }
    const middleHeight = rows.length * ROW_HEIGHT + "px";
    for (const [sellName, buyName] of BOOK_LIST_PAIRS)
      for (const sellList of document.querySelectorAll(`ul[data-list-name="${sellName}"]`)) {
        const center = sellList.nextElementSibling;
        const buyList = center?.nextElementSibling;
        if (!center || !buyList?.matches(`ul[data-list-name="${buyName}"]`)) continue;
        if (!center.hasAttribute("data-bti-mid-order-center")) center.setAttribute("data-bti-mid-order-center", "");
        activeCenters.add(center);
        const orderGrid = center.parentElement;
        const layoutRoot = orderGrid?.parentElement;
        const sideGrid =
          layoutRoot &&
          [...layoutRoot.children].find(
            (candidate) =>
              candidate !== orderGrid &&
              candidate instanceof HTMLElement &&
              (candidate.querySelector(INFO_SELECTOR) ||
                candidate.querySelector('ul[data-list-name="TradingStrengthKr"]')),
          );
        for (const grid of [orderGrid, sideGrid])
          if (grid) {
            if (!grid.hasAttribute("data-bti-mid-order-grid")) grid.setAttribute("data-bti-mid-order-grid", "");
            if (grid.style.getPropertyValue("--bti-mid-order-height") !== middleHeight)
              grid.style.setProperty("--bti-mid-order-height", middleHeight);
            activeGrids.add(grid);
          }
        let host = center.querySelector(":scope > [data-bti-mid-order-host]");
        if (!host) {
          host = document.createElement("div");
          host.setAttribute("data-bti-mid-order-host", "");
          center.appendChild(host);
        }
        const existingRows = [...host.querySelectorAll(`:scope > [${ORDER_ROW_ATTRIBUTE}]`)];
        rows.forEach((data, index) => {
          let row = existingRows[index];
          if (!row) {
            row = document.createElement("div");
            row.setAttribute(ORDER_ROW_ATTRIBUTE, "");
            row.append(createVolumeCell(), createPriceCell(), createVolumeCell());
            host.appendChild(row);
          }
          if (
            !(
              3 === row.children.length &&
              row.firstElementChild?.querySelector("[data-bti-mid-volume-bar]") &&
              row.children[1]?.matches("[data-bti-mid-price]") &&
              row.children[1]?.querySelector(":scope > [data-bti-mid-price-line]")
            )
          )
            row.replaceChildren(createVolumeCell(), createPriceCell(), createVolumeCell());
          if (row.dataset.side !== data.side) row.dataset.side = data.side;
          const isCurrent = String(null !== currentPrice && data.price === currentPrice);
          if (row.dataset.current !== isCurrent) row.dataset.current = isCurrent;
          const percentText = changeLabel(data.price, basePrice);
          const title = `${data.market} 중간호가 ${numberFormat.format(data.price)}원${percentText ? ` · ${percentText}` : ""} · ${volumeLabel(data, true)}`;
          if (row.title !== title) row.title = title;
          const [leftVolume, priceCell, rightVolume] = row.children;
          const leftBar = leftVolume.firstElementChild;
          const rightBar = rightVolume.firstElementChild;
          const market = priceCell.querySelector("[data-bti-mid-market]");
          const price = priceCell.querySelector("b");
          const change = priceCell.querySelector("small");
          const priceText = numberFormat.format(data.price);
          const volumeText = volumeLabel(data);
          if (market.textContent !== data.market) market.textContent = data.market;
          if (price.textContent !== priceText) price.textContent = priceText;
          if (change.textContent !== percentText) change.textContent = percentText;
          for (const [bar, side] of [
            [leftBar, "offer"],
            [rightBar, "bid"],
          ]) {
            const visible = data.side === side;
            if (bar.hidden !== !visible) bar.hidden = !visible;
            if (!visible) continue;
            if (bar.dataset.side !== side) bar.dataset.side = side;
            const width = `${data.volumePercent}%`;
            if (bar.style.width !== width) bar.style.width = width;
            if (bar.firstElementChild.textContent !== volumeText) bar.firstElementChild.textContent = volumeText;
          }
        });
        existingRows.slice(rows.length).forEach((row) => row.remove());
        active.add(host);
      }
    cleanupOrderBook(active, activeCenters, activeGrids);
  }

  function render() {
    renderFrame = 0;
    const routeCode = currentDomesticCode();
    if (!routeCode) {
      if (renderedCode) removeEnhancements();
      renderedCode = "";
      return;
    }
    renderedCode = routeCode;
    ensureMidQuoteStyles();
    const currentBook = bookByCode.get(routeCode);
    const rows = currentBook ? buildMidQuoteRows(currentBook) : [];
    if (UPDATE_INFO) updateNativeInfo(rows);
    if (!INSERT_INTO_ORDER_BOOK) return;
    const trade = tradeByCode.get(routeCode);
    renderMidQuoteRows(
      rows,
      trade?.currentPrice ?? quoteNumber(currentBook?.currentPrice ?? currentBook?.close),
      trade?.basePrice ?? quoteNumber(currentBook?.basePrice ?? currentBook?.base),
    );
  }
  function scheduleRender() {
    if (!observer || renderFrame || resumeTimer) return;
    if (!runtime.navigationWorkPaused()) {
      renderFrame = requestAnimationFrame(render);
      return;
    }
    resumeTimer = window.setTimeout(() => {
      resumeTimer = 0;
      scheduleRender();
    }, 300);
  }
  function handlePageMutations(mutations) {
    if (renderFrame || resumeTimer) return;
    const code = currentDomesticCode();
    if (code !== renderedCode) return scheduleRender();
    if (!code) return;
    for (const mutation of mutations) {
      const target = mutation.target instanceof Element ? mutation.target : mutation.target.parentElement;
      if (!target || target.closest(OWN_CONTAINER_SELECTOR)) continue;
      const { addedNodes, removedNodes } = mutation;
      if (!removedNodes.length && addedNodes.length === 1 && addedNodes[0].matches?.(OWN_CONTAINER_SELECTOR)) continue;
      if (UPDATE_INFO && target.closest(INFO_SELECTOR)) return scheduleRender();
      if (mutation.type === "characterData") continue;
      if (INSERT_INTO_ORDER_BOOK && (target.hasAttribute("data-bti-mid-order-grid") ||
          target.hasAttribute("data-bti-mid-order-center") || mutation.previousSibling?.matches?.(WATCHED_LISTS) ||
          mutation.nextSibling?.matches?.(WATCHED_LISTS))) return scheduleRender();
      for (const nodes of [addedNodes, removedNodes])
        for (const node of nodes)
          if (node instanceof Element && (node.matches(WATCHED_LISTS) || node.querySelector(WATCHED_LISTS)))
            return scheduleRender();
    }
  }
  function observePage() {
    if (document.documentElement && !observer) {
      observer = new MutationObserver(handlePageMutations);
      observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
      });
      window.addEventListener?.("popstate", scheduleRender);
      scheduleRender();
    }
  }
  if (SHOW_VOLUME || INSERT_INTO_ORDER_BOOK) {
    runtime.workerHub.onMessage(function (messageData) {
      const destination = String(messageData?.data?.destination ?? messageData?.destination ?? "");
      const bookMatch = destination.match(/\/bidoffer\/([^?/#]+)/i);
      const match = bookMatch ?? (INSERT_INTO_ORDER_BOOK && destination.match(/\/trade\/([^?/#]+)/i));
      if (!match) return;
      const code = normalizeCode(match[1]);
      if (!/^[0-9A-Z]{6}$/.test(code)) return;
      const body = parseWorkerBody(messageData);
      if (!body || (body.code != null && normalizeCode(body.code) !== code)) return;
      if (bookMatch) touchLimitedMap(bookByCode, code, body);
      else {
        const currentPrice = quoteNumber(body.closeKrw ?? body.close ?? body.currentPrice ?? body.price);
        if (null === currentPrice) return;
        const previous = tradeByCode.get(code);
        const basePrice =
          quoteNumber(body.baseKrw ?? body.base ?? body.basePrice ?? body.previousClose ?? body.prevClose) ??
          previous?.basePrice ??
          null;
        touchLimitedMap(tradeByCode, code, { currentPrice, basePrice });
      }
      if (code === currentDomesticCode()) scheduleRender();
    });
  }
  onDocumentReady(observePage);
}
