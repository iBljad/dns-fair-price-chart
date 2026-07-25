/**
 * DNS: честный график цены
 *
 * Штатный график истории цены на dns-shop.ru строится от нуля, поэтому колебания
 * в 10-20% выглядят почти прямой линией. Расширение находит блок «История цены»,
 * достаёт исходный ряд и рисует свой график с осью Y от минимума до максимума.
 *
 * Скрипт работает в MAIN world: это нужно, чтобы перехватывать fetch/XHR сайта
 * и читать состояние Vue-компонентов — из isolated world и то и другое недоступно.
 */
(() => {
  'use strict';

  const TAG = '[dns-fair-chart]';
  const DEBUG = (() => {
    try { return localStorage.getItem('dnsFairChartDebug') === '1'; } catch (e) { return false; }
  })();
  const log = (...a) => DEBUG && console.log(TAG, ...a);
  const warn = (...a) => DEBUG && console.warn(TAG, ...a);

  /** Доля диапазона цен, добавляемая сверху и снизу, чтобы линия не липла к краям. */
  const PADDING_RATIO = 0.08;
  const MARK = 'dnsFairChart';
  const dash = (s) => s.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
  const OWN_SELECTOR = `[data-${dash(MARK)}]`;
  const isOwn = (el) => !!(el && el.closest && el.closest(OWN_SELECTOR));

  /** Отладка из консоли: __dnsFairChart.rerender() / .series / .captured */
  const api = window.__dnsFairChart = { series: null };

  // ──────────────────────────────────────────────────────────────────────────
  // 1. Перехват сети: копим всё, что похоже на ряд «дата → цена»
  // ──────────────────────────────────────────────────────────────────────────

  /** @type {Array<{points: Array<{t: *, p: number}>, source: string}>} */
  const capturedSeries = [];

  const isPlausiblePrice = (n) => typeof n === 'number' && isFinite(n) && n >= 10 && n <= 1e9;

  const PRICE_KEY = /^(price|cost|value|amount|min_?price|max_?price|current_?price|цена)$/i;
  const DATE_KEY = /^(date|day|time|ts|timestamp|period|dt|дата)$/i;

  function pickByKey(obj, re, predicate) {
    for (const k of Object.keys(obj)) {
      if (re.test(k) && predicate(obj[k])) return obj[k];
    }
    return undefined;
  }

  /** Пытается интерпретировать массив как ряд истории цены. Возвращает точки или null. */
  function asSeries(arr) {
    if (!Array.isArray(arr) || arr.length < 3 || arr.length > 5000) return null;
    const points = [];
    for (const item of arr) {
      let p, t;
      if (Array.isArray(item) && item.length >= 2) {
        // формат [дата, цена] или [цена, дата]
        if (isPlausiblePrice(item[1])) { p = item[1]; t = item[0]; }
        else if (isPlausiblePrice(item[0])) { p = item[0]; t = item[1]; }
      } else if (item && typeof item === 'object') {
        p = pickByKey(item, PRICE_KEY, isPlausiblePrice);
        if (p === undefined) {
          // цена может прийти строкой «86226» или «86 226.00»
          const raw = pickByKey(item, PRICE_KEY, (v) => typeof v === 'string' && /^[\d\s., ]+$/.test(v));
          if (raw !== undefined) p = parseRuNumber(raw);
        }
        t = pickByKey(item, DATE_KEY, (v) => v != null && v !== '');
      } else if (isPlausiblePrice(item)) {
        p = item;
        t = null;
      }
      if (!isPlausiblePrice(p)) return null;
      points.push({ t: t ?? null, p });
    }
    // ряд из одинаковых значений не несёт информации, но и не мешает — пропускаем
    return points;
  }

  /** Рекурсивно обходит JSON в поисках ряда цен. */
  function scanForSeries(node, source, depth = 0, out = []) {
    if (depth > 8 || node == null) return out;
    if (Array.isArray(node)) {
      const s = asSeries(node);
      if (s) out.push({ points: s, source });
      for (const v of node.slice(0, 200)) scanForSeries(v, source, depth + 1, out);
      return out;
    }
    if (typeof node === 'object') {
      for (const k of Object.keys(node)) scanForSeries(node[k], source, depth + 1, out);
    }
    return out;
  }

  function harvest(text, source) {
    if (!text || text.length > 4e6) return;
    let parsed = null;
    try { parsed = JSON.parse(text); } catch (e) { /* не JSON — ищем вкрапления ниже */ }
    if (parsed) {
      const found = scanForSeries(parsed, source);
      if (found.length) {
        capturedSeries.push(...found);
        log('перехвачен ряд из сети', source, found.map((f) => f.points.length));
        scheduleRender();
      }
      return;
    }
    // HTML-ответ: вытаскиваем JSON-массивы объектов с полем price
    const re = /\[(?:[^[\]]|\[[^[\]]*\])*?"[a-z_]*price[a-z_]*"\s*:(?:[^[\]]|\[[^[\]]*\])*?\]/gi;
    const chunks = text.match(re) || [];
    for (const chunk of chunks.slice(0, 20)) {
      try {
        const s = asSeries(JSON.parse(chunk));
        if (s) {
          capturedSeries.push({ points: s, source: source + ' (inline)' });
          log('перехвачен ряд из HTML', source, s.length);
          scheduleRender();
        }
      } catch (e) { /* мусорный кусок — игнорируем */ }
    }
  }

  const INTERESTING_URL = /price|history|chart|graph|product|ajax-state/i;

  function patchNetwork() {
    const origFetch = window.fetch;
    if (typeof origFetch === 'function') {
      window.fetch = function (...args) {
        const promise = origFetch.apply(this, args);
        try {
          const url = String((args[0] && args[0].url) || args[0] || '');
          if (INTERESTING_URL.test(url)) {
            promise.then((res) => {
              try { res.clone().text().then((t) => harvest(t, url), () => {}); } catch (e) { /* поток уже прочитан */ }
            }, () => {});
          }
        } catch (e) { /* не мешаем странице */ }
        return promise;
      };
    }

    const origOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
      try { this[MARK + 'Url'] = String(url); } catch (e) { /* readonly-прокси */ }
      return origOpen.call(this, method, url, ...rest);
    };
    const origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.send = function (...args) {
      try {
        const url = this[MARK + 'Url'] || '';
        if (INTERESTING_URL.test(url)) {
          this.addEventListener('load', () => {
            try {
              const rt = this.responseType;
              if (rt === '' || rt === 'text') harvest(this.responseText, url);
              else if (rt === 'json' && this.response) harvest(JSON.stringify(this.response), url);
            } catch (e) { /* нечитаемый ответ */ }
          });
        }
      } catch (e) { /* не мешаем странице */ }
      return origSend.apply(this, args);
    };
  }

  /**
   * Часть данных приходит уже в HTML — в SSR-состоянии или в <script type="application/json">.
   * Такие данные fetch-перехват не увидит, поэтому забираем их отдельно.
   */
  function harvestInlineState() {
    for (const key of ['__NUXT__', '__INITIAL_STATE__', '__DNS_STATE__', '__PRELOADED_STATE__']) {
      try {
        const state = window[key];
        if (!state || typeof state !== 'object') continue;
        const found = scanForSeries(state, 'window.' + key);
        if (found.length) {
          capturedSeries.push(...found);
          log('ряд найден в', key, found.map((f) => f.points.length));
        }
      } catch (e) { /* геттер бросил — пропускаем */ }
    }
    for (const el of document.querySelectorAll('script[type="application/json"], script[type="application/ld+json"]')) {
      const text = el.textContent || '';
      if (text.length > 1e6 || !/price|цен/i.test(text)) continue;
      try {
        const found = scanForSeries(JSON.parse(text), 'inline-json');
        if (found.length) {
          capturedSeries.push(...found);
          log('ряд найден в inline JSON', found.map((f) => f.points.length));
        }
      } catch (e) { /* не JSON — пропускаем */ }
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // 2. Поиск блока «История цены» на странице
  // ──────────────────────────────────────────────────────────────────────────

  const HEADING_RE = /истори[яию]\s+цен/i;
  const RANGE_RE = /от\s*([\d\s .,]+)\s*(?:₽|руб)\s*до\s*([\d\s .,]+)\s*(?:₽|руб)/i;

  function parseRuNumber(s) {
    const cleaned = String(s).replace(/[\s ]/g, '').replace(',', '.');
    const n = parseFloat(cleaned);
    return isFinite(n) ? n : null;
  }

  /**
   * Ищет все виджеты истории цены: контейнер с заголовком «История цены» и svg
   * с ломаной. Их бывает несколько — в каталоге и избранном график открывается
   * в модалке поверх страницы, где уже может быть отрисован свой.
   */
  function findWidgets() {
    const found = [];
    const seen = new Set();

    const heads = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (HEADING_RE.test(n.nodeValue || '')) heads.push(n.parentElement);
    }
    for (const head of heads) {
      if (!head || isOwn(head)) continue;
      let el = head;
      // выше body не поднимаемся: там в выборку попадут все иконки каталога
      for (let i = 0; i < 8 && el && el !== document.body; i++) {
        const svg = [...el.querySelectorAll('svg')]
          .find((s) => !isOwn(s) && !seen.has(s) && looksLikeChart(s) && extractSvgPoints(s));
        if (svg) { seen.add(svg); found.push({ container: el, svg, heading: head }); break; }
        el = el.parentElement;
      }
    }

    // запасной путь: svg с длинной ломаной рядом с диапазоном «от … ₽ до … ₽»
    for (const svg of document.querySelectorAll('svg')) {
      if (isOwn(svg) || seen.has(svg) || !looksLikeChart(svg) || !extractSvgPoints(svg)) continue;
      let el = svg.parentElement;
      for (let i = 0; i < 5 && el; i++) {
        if (RANGE_RE.test(el.textContent || '')) {
          seen.add(svg);
          found.push({ container: el, svg, heading: null });
          break;
        }
        el = el.parentElement;
      }
    }
    return found;
  }

  function findWidget() { return findWidgets()[0] || null; }

  /** Дешёвый отсев иконок до разбора геометрии: у графика длинный d/points. */
  function looksLikeChart(svg) {
    for (const el of svg.querySelectorAll('path, polyline')) {
      const d = el.getAttribute('d') || el.getAttribute('points') || '';
      if (d.length > 80) return true;
    }
    return false;
  }

  /** Все фигуры svg, похожие на график: и линия, и заливка. */
  function extractSvgShapes(svg) {
    const shapes = [];
    for (const el of svg.querySelectorAll('path, polyline')) {
      const points = el.tagName.toLowerCase() === 'polyline'
        ? parsePolyline(el.getAttribute('points') || '')
        : parsePathD(el.getAttribute('d') || '');
      if (points.length < 4) continue;
      const fill = (el.getAttribute('fill') || getComputedStyle(el).fill || '').trim();
      shapes.push({
        el,
        points,
        isFill: !!fill && fill !== 'none' && fill !== 'transparent',
        isClosed: /z/i.test(el.getAttribute('d') || '')
      });
    }
    return shapes;
  }

  /** Достаёт из svg самую длинную ломаную — нужно только для поиска виджета. */
  function extractSvgPoints(svg) {
    const shapes = extractSvgShapes(svg);
    if (!shapes.length) return null;
    return shapes.reduce((a, b) => (b.points.length > a.points.length ? b : a));
  }

  /**
   * У заливки путь замкнут на базовую линию: «M x0,низ … L xn,низ Z». Эти точки
   * лежат на уровне цены 0 (или низа шкалы) и, если их не убрать, минимум цены
   * окажется привязан к ним — линия схлопнется в почти прямую с обрывом на конце.
   */
  function stripAreaClosure(points) {
    if (points.length < 6) return points;
    const eps = 1;
    const maxY = Math.max(...points.map((p) => p.y));
    let a = 0, b = points.length - 1;
    const onBaseline = (p) => Math.abs(p.y - maxY) < eps;
    // крайняя точка на дне и соединена с соседкой вертикальным отрезком
    const isClosure = (i, j) => onBaseline(points[i])
      && (Math.abs(points[i].x - points[j].x) < eps || onBaseline(points[j]));
    while (b - a > 3 && isClosure(a, a + 1)) a++;
    while (b - a > 3 && isClosure(b, b - 1)) b--;
    return points.slice(a, b + 1);
  }

  /**
   * Текущая цена товара — независимая опорная точка: последняя точка истории
   * должна ей равняться. По ней выбираем, какая фигура svg действительно график.
   */
  function currentPriceFromPage(minPrice, maxPrice) {
    const candidates = [];
    for (const el of document.querySelectorAll('script[type="application/ld+json"]')) {
      try { collectPrices(JSON.parse(el.textContent || ''), candidates); } catch (e) { /* не JSON */ }
    }
    for (const el of document.querySelectorAll('[itemprop="price"]')) {
      const v = parseRuNumber(el.getAttribute('content') || el.textContent || '');
      if (v) candidates.push(v);
    }
    if (!minPrice || !maxPrice) return candidates[0] || null;
    // цена должна попадать в диапазон истории, иначе это цена другого товара
    const tol = (maxPrice - minPrice) * 0.02 + 1;
    return candidates.find((p) => p >= minPrice - tol && p <= maxPrice + tol) || null;
  }

  function collectPrices(node, out, depth = 0) {
    if (depth > 6 || node == null || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const v of node) collectPrices(v, out, depth + 1); return; }
    for (const k of Object.keys(node)) {
      const v = node[k];
      if (/^price$/i.test(k)) {
        const n = typeof v === 'number' ? v : parseRuNumber(v);
        if (isPlausiblePrice(n)) out.push(n);
      } else collectPrices(v, out, depth + 1);
    }
  }

  function parsePolyline(str) {
    const nums = (str.match(/-?\d+(?:\.\d+)?/g) || []).map(Number);
    const out = [];
    for (let i = 0; i + 1 < nums.length; i += 2) out.push({ x: nums[i], y: nums[i + 1] });
    return out;
  }

  /**
   * Разбирает атрибут d. Нужны только опорные точки (M/L/C-endpoint),
   * поэтому у кривых берём конечную точку сегмента.
   */
  function parsePathD(d) {
    const out = [];
    const re = /([MLCSQTHVAmlcsqthva])([^MLCSQTHVAmlcsqthva]*)/g;
    let cur = { x: 0, y: 0 };
    let m;
    while ((m = re.exec(d))) {
      const cmd = m[1];
      const args = (m[2].match(/-?\d*\.?\d+(?:e[-+]?\d+)?/gi) || []).map(Number);
      const rel = cmd === cmd.toLowerCase();
      const up = cmd.toUpperCase();
      const step = { M: 2, L: 2, T: 2, C: 6, S: 4, Q: 4, H: 1, V: 1, A: 7 }[up] || 2;
      for (let i = 0; i + step <= args.length; i += step) {
        const seg = args.slice(i, i + step);
        let x = cur.x, y = cur.y;
        if (up === 'H') { x = rel ? cur.x + seg[0] : seg[0]; }
        else if (up === 'V') { y = rel ? cur.y + seg[0] : seg[0]; }
        else if (up === 'A') { x = rel ? cur.x + seg[5] : seg[5]; y = rel ? cur.y + seg[6] : seg[6]; }
        else {
          const dx = seg[step - 2], dy = seg[step - 1];
          x = rel ? cur.x + dx : dx;
          y = rel ? cur.y + dy : dy;
        }
        cur = { x, y };
        out.push({ x, y });
      }
    }
    return out;
  }

  // ──────────────────────────────────────────────────────────────────────────
  // 3. Получение ряда цен: Vue → сеть → геометрия svg
  // ──────────────────────────────────────────────────────────────────────────

  /** Читает данные из состояния Vue-компонентов внутри виджета. */
  function seriesFromVue(container) {
    const nodes = [container, ...container.querySelectorAll('*')].slice(0, 400);
    for (const node of nodes) {
      const vue3 = node.__vueParentComponent;
      const vue2 = node.__vue__;
      const roots = [];
      if (vue3) roots.push(vue3.props, vue3.setupState, vue3.data, vue3.ctx);
      if (vue2) roots.push(vue2.$props, vue2.$data);
      for (const root of roots) {
        if (!root || typeof root !== 'object') continue;
        let found;
        try { found = scanForSeries(unwrapRefs(root), 'vue'); } catch (e) { continue; }
        if (found.length) {
          found.sort((a, b) => b.points.length - a.points.length);
          log('ряд найден во Vue-состоянии', found[0].points.length);
          return found[0].points;
        }
      }
    }
    return null;
  }

  /** Vue 3 хранит значения в ref-обёртках {value: …} — разворачиваем на пару уровней. */
  function unwrapRefs(obj, depth = 0) {
    if (depth > 4 || obj == null || typeof obj !== 'object') return obj;
    if (Array.isArray(obj)) return obj.map((v) => unwrapRefs(v, depth + 1));
    if ('value' in obj && Object.keys(obj).length <= 3) return unwrapRefs(obj.value, depth + 1);
    const out = {};
    for (const k of Object.keys(obj)) {
      if (k.startsWith('__') || k.startsWith('$')) continue;
      try { out[k] = unwrapRefs(obj[k], depth + 1); } catch (e) { /* геттер бросил — пропускаем */ }
    }
    return out;
  }

  /**
   * Восстанавливает цены из геометрии готового графика.
   * Работает независимо от того, от нуля построена ось или нет: y линейно связан
   * с ценой, а две опорные точки дают подпись «от MIN ₽ до MAX ₽».
   */
  function seriesFromGeometry(points, minPrice, maxPrice) {
    const ys = points.map((p) => p.y);
    const yBottom = Math.max(...ys); // самая низкая точка на экране = минимальная цена
    const yTop = Math.min(...ys);
    if (yBottom - yTop < 1e-6) return points.map((p) => ({ t: null, p: minPrice, x: p.x }));
    const k = (maxPrice - minPrice) / (yTop - yBottom);
    return points.map((p) => ({ t: null, p: minPrice + (p.y - yBottom) * k, x: p.x }));
  }

  // ──────────────────────────────────────────────────────────────────────────
  // 4. Отрисовка
  // ──────────────────────────────────────────────────────────────────────────

  const nf = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 });
  const fmtPrice = (p) => nf.format(Math.round(p)) + ' ₽';

  const MONTHS = ['янв', 'февр', 'март', 'апр', 'май', 'июнь', 'июль', 'авг', 'сент', 'окт', 'нояб', 'дек'];

  function toDate(t) {
    if (t == null) return null;
    if (t instanceof Date) return isNaN(t) ? null : t;
    if (typeof t === 'number') {
      const ms = t < 1e11 ? t * 1000 : t; // секунды или миллисекунды
      const d = new Date(ms);
      return isNaN(d) ? null : d;
    }
    if (typeof t === 'string') {
      const ru = t.match(/^(\d{2})\.(\d{2})\.(\d{4})/);
      if (ru) return new Date(+ru[3], +ru[2] - 1, +ru[1]);
      const d = new Date(t);
      return isNaN(d) ? null : d;
    }
    return null;
  }

  const dateFmt = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' });
  const fmtDate = (d) => (d ? dateFmt.format(d).replace(' г.', '') : '');

  /** «Круглые» значения для горизонтальной сетки. */
  function niceTicks(min, max, count = 5) {
    const span = max - min;
    if (span <= 0) return [min];
    const rawStep = span / count;
    const mag = Math.pow(10, Math.floor(Math.log10(rawStep)));
    const step = [1, 1.5, 2, 2.5, 3, 4, 5, 10].map((m) => m * mag).find((s) => s >= rawStep) || 10 * mag;
    const ticks = [];
    for (let v = Math.ceil(min / step) * step; v <= max + 1e-6; v += step) ticks.push(v);
    return ticks;
  }

  function isDarkTheme() {
    try {
      const bg = getComputedStyle(document.body).backgroundColor || '';
      const m = bg.match(/\d+/g);
      if (!m) return false;
      const [r, g, b] = m.map(Number);
      return (r * 0.299 + g * 0.587 + b * 0.114) < 128;
    } catch (e) { return false; }
  }

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const svgEl = (name, attrs) => {
    const el = document.createElementNS(SVG_NS, name);
    for (const k in attrs) el.setAttribute(k, attrs[k]);
    return el;
  };

  function buildChart(series, opts) {
    // viewBox строим под фактическую ширину контейнера: 1 единица = 1 px,
    // иначе растягивание svg исказило бы подписи по горизонтали
    const W = Math.max(280, Math.round(opts.width || 640));
    const H = opts.height || 200;
    const PAD = { top: 18, right: 14, bottom: 26, left: 74 };
    const plotW = W - PAD.left - PAD.right;
    const plotH = H - PAD.top - PAD.bottom;

    const prices = series.map((s) => s.p);
    const min = Math.min(...prices);
    const max = Math.max(...prices);
    const span = max - min || Math.max(1, max * 0.01);
    // ключевое отличие от штатного графика: низ шкалы — минимальная цена, не ноль
    const yMin = min - span * PADDING_RATIO;
    const yMax = max + span * PADDING_RATIO;

    const sx = (i) => PAD.left + (series.length === 1 ? plotW / 2 : (i / (series.length - 1)) * plotW);
    const sy = (p) => PAD.top + (1 - (p - yMin) / (yMax - yMin)) * plotH;

    const dark = isDarkTheme();
    const colors = {
      line: opts.lineColor || '#f5a623',
      grid: dark ? 'rgba(255,255,255,.12)' : 'rgba(0,0,0,.10)',
      text: dark ? 'rgba(255,255,255,.7)' : 'rgba(0,0,0,.6)',
      strong: dark ? 'rgba(255,255,255,.85)' : 'rgba(0,0,0,.75)'
    };

    const svg = svgEl('svg', {
      viewBox: `0 0 ${W} ${H}`,
      width: '100%',
      height: String(H),
      role: 'img',
      'aria-label': 'История цены с масштабом от минимальной цены'
    });
    svg.style.cssText = 'display:block;width:100%;overflow:visible;touch-action:pan-y';

    const gradId = 'dns-fair-grad-' + Math.random().toString(36).slice(2, 8);
    const defs = svgEl('defs');
    const grad = svgEl('linearGradient', { id: gradId, x1: '0', y1: '0', x2: '0', y2: '1' });
    grad.append(
      svgEl('stop', { offset: '0%', 'stop-color': colors.line, 'stop-opacity': '0.28' }),
      svgEl('stop', { offset: '100%', 'stop-color': colors.line, 'stop-opacity': '0' })
    );
    defs.appendChild(grad);
    svg.appendChild(defs);

    // сетка и подписи цен
    for (const tick of niceTicks(yMin, yMax, 5)) {
      const y = sy(tick);
      svg.appendChild(svgEl('line', {
        x1: PAD.left, y1: y, x2: W - PAD.right, y2: y,
        stroke: colors.grid, 'stroke-width': '1', 'vector-effect': 'non-scaling-stroke'
      }));
      const label = svgEl('text', {
        x: PAD.left - 8, y: y + 4, 'text-anchor': 'end',
        fill: colors.text, 'font-size': '11', 'font-family': 'inherit'
      });
      label.textContent = nf.format(Math.round(tick));
      svg.appendChild(label);
    }

    const linePts = series.map((s, i) => [sx(i), sy(s.p)]);

    // заливка под линией
    const areaD = `M${linePts[0][0]},${PAD.top + plotH} `
      + linePts.map(([x, y]) => `L${x},${y}`).join(' ')
      + ` L${linePts[linePts.length - 1][0]},${PAD.top + plotH} Z`;
    svg.appendChild(svgEl('path', { d: areaD, fill: `url(#${gradId})` }));

    svg.appendChild(svgEl('path', {
      d: 'M' + linePts.map(([x, y]) => `${x},${y}`).join(' L'),
      fill: 'none', stroke: colors.line, 'stroke-width': '2',
      'stroke-linejoin': 'round', 'stroke-linecap': 'round',
      'vector-effect': 'non-scaling-stroke'
    }));

    // подписи оси X
    const xLabels = opts.xLabels && opts.xLabels.length
      ? opts.xLabels
      : buildXLabels(series);
    for (const { i, text } of xLabels) {
      const label = svgEl('text', {
        x: sx(i), y: H - 8, 'text-anchor': 'middle',
        fill: colors.text, 'font-size': '11', 'font-family': 'inherit'
      });
      label.textContent = text;
      svg.appendChild(label);
    }

    // интерактивные элементы
    const hoverLine = svgEl('line', {
      y1: PAD.top, y2: PAD.top + plotH, stroke: colors.grid,
      'stroke-width': '1', 'vector-effect': 'non-scaling-stroke', visibility: 'hidden'
    });
    const hoverDot = svgEl('circle', {
      r: '4', fill: '#fff', stroke: colors.line, 'stroke-width': '2', visibility: 'hidden'
    });
    svg.append(hoverLine, hoverDot);

    return { svg, sx, sy, min, max, colors, hoverLine, hoverDot, W, PAD, plotW };
  }

  /** Подписи месяцев по датам ряда: по одной на каждый новый месяц. */
  function buildXLabels(series) {
    const out = [];
    let prev = -1;
    series.forEach((s, i) => {
      const d = toDate(s.t);
      if (!d) return;
      if (d.getMonth() !== prev) {
        prev = d.getMonth();
        out.push({ i, text: MONTHS[d.getMonth()] });
      }
    });
    return out;
  }

  /** Переносит подписи оси X из оригинального svg, если своих дат нет. */
  function xLabelsFromOriginal(svg, series) {
    const box = svg.viewBox && svg.viewBox.baseVal && svg.viewBox.baseVal.width
      ? svg.viewBox.baseVal
      : { x: 0, width: svg.clientWidth || 1 };
    const texts = [...svg.querySelectorAll('text')]
      .filter((t) => /^[а-яё]{3,8}$/i.test((t.textContent || '').trim()))
      .map((t) => ({ x: parseFloat(t.getAttribute('x')) || 0, text: (t.textContent || '').trim() }));
    if (!texts.length || !box.width) return [];
    return texts.map(({ x, text }) => ({
      i: Math.round(((x - box.x) / box.width) * (series.length - 1)),
      text
    }));
  }

  /**
   * Выбирает, какая фигура svg на самом деле является графиком: перебирает все
   * пути и их варианты со срезанным замыканием и сверяет последнюю точку
   * с текущей ценой товара.
   */
  function pickGeometrySeries(svg, minPrice, maxPrice) {
    const shapes = extractSvgShapes(svg);
    if (!shapes.length) return null;
    const currentPrice = currentPriceFromPage(minPrice, maxPrice);
    const span = maxPrice - minPrice;
    let best = null;

    for (const shape of shapes) {
      const variants = [{ points: shape.points, trimmed: false }];
      // срезаем замыкание только у заливок и замкнутых путей: у чистой линии
      // крайняя точка на минимуме — это настоящая цена, а не базовая линия
      if (shape.isFill || shape.isClosed) {
        const stripped = stripAreaClosure(shape.points);
        if (stripped.length !== shape.points.length) variants.push({ points: stripped, trimmed: true });
      }

      for (const variant of variants) {
        if (variant.points.length < 4) continue;
        const series = seriesFromGeometry(variant.points, minPrice, maxPrice);
        let penalty = 0;
        // главный критерий: график обязан заканчиваться текущей ценой
        if (currentPrice) penalty += (Math.abs(series[series.length - 1].p - currentPrice) / span) * 100;
        if (shape.isFill) penalty += 2;
        // в необрезанном варианте осталось замыкание на базовую линию
        if (!variant.trimmed && variants.length > 1) penalty += 1;
        penalty -= Math.min(variant.points.length, 100) / 1000;
        if (!best || penalty < best.penalty) {
          best = { series, penalty, shape, trimmed: variant.trimmed, currentPrice };
        }
      }
    }
    if (best) {
      log('выбрана фигура графика:', best.shape.el.tagName,
        best.shape.isFill ? 'заливка' : 'линия',
        best.trimmed ? '(замыкание срезано)' : '',
        'штраф', best.penalty.toFixed(2),
        'текущая цена', best.currentPrice);
    }
    return best;
  }

  /** Цвет линии берём у самого графика, чтобы не выбиваться из оформления сайта. */
  function strokeColorOf(svg, preferred) {
    const usable = (el) => {
      if (!el) return null;
      const c = (el.getAttribute('stroke') || getComputedStyle(el).stroke || '').trim();
      return c && c !== 'none' && c !== 'transparent' ? c : null;
    };
    return usable(preferred)
      || usable([...svg.querySelectorAll('path, polyline')].find((el) => usable(el)))
      || '#f5a623';
  }

  function renderWidget(widget) {
    const { container, svg: origSvg } = widget;
    const text = container.textContent || '';
    const rangeMatch = text.match(RANGE_RE);

    const minPrice = rangeMatch ? parseRuNumber(rangeMatch[1]) : null;
    const maxPrice = rangeMatch ? parseRuNumber(rangeMatch[2]) : null;
    const hasRange = minPrice && maxPrice && maxPrice > minPrice;

    /**
     * Перехваченный ряд может принадлежать другому товару (рекомендации, соседние
     * карточки), поэтому сверяем его границы с подписью «от MIN ₽ до MAX ₽».
     */
    const matchesRange = (points) => {
      if (!hasRange || !points) return !!points;
      const ps = points.map((p) => p.p);
      const tol = Math.max(1, (maxPrice - minPrice) * 0.02);
      return Math.abs(Math.min(...ps) - minPrice) <= tol && Math.abs(Math.max(...ps) - maxPrice) <= tol;
    };

    // 1) исходные данные из Vue, 2) из перехваченной сети, 3) из геометрии графика
    let series = null;
    const fromVue = seriesFromVue(container);
    if (matchesRange(fromVue)) series = fromVue;
    else if (fromVue) log('ряд из Vue не совпал с подписью диапазона — игнорируем');

    if (!series && capturedSeries.length) {
      const best = capturedSeries
        .slice()
        .sort((a, b) => b.points.length - a.points.length)
        .find((c) => matchesRange(c.points));
      if (best) {
        series = best.points;
        log('используем ряд из сети:', best.source);
      }
    }

    let usedGeometry = false;
    let picked = null;
    if ((!series || series.length < 3) && hasRange) {
      picked = pickGeometrySeries(origSvg, minPrice, maxPrice);
      if (picked) {
        series = picked.series;
        usedGeometry = true;
        log('ряд восстановлен из геометрии графика:', series.length, 'точек');
      }
    }
    if (!series || series.length < 2) { warn('не удалось получить данные истории цены'); return false; }

    // при равных ценах перерисовывать нечего
    const prices = series.map((s) => s.p);
    if (Math.max(...prices) - Math.min(...prices) < 1e-6) { log('цена не менялась — оставляем как есть'); return false; }

    const lineColor = strokeColorOf(origSvg, picked && picked.shape.el);
    const origHost = origSvg.closest('div') || origSvg;
    const slot = origHost.parentElement;
    // повторный проход (ресайз, перерисовка Vue) — убираем прошлый график
    const stale = slot.querySelector(`[data-${dash(MARK)}="chart"]`);
    // оригинал после первой отрисовки скрыт и высоты не имеет — берём её у своего графика
    const prevSvg = stale && stale.querySelector('svg');
    const height = prevSvg
      ? Number(prevSvg.getAttribute('height')) || 180
      : Math.max(160, Math.round(origSvg.getBoundingClientRect().height || 0) || 180);
    const width = Math.round(
      (stale && stale.clientWidth) || origSvg.getBoundingClientRect().width || slot.clientWidth || 640
    );

    const chart = buildChart(series, {
      height,
      width,
      lineColor: lineColor === 'none' ? '#f5a623' : lineColor,
      xLabels: usedGeometry ? xLabelsFromOriginal(origSvg, series) : null
    });

    const wrap = document.createElement('div');
    wrap.dataset[MARK] = 'chart';
    wrap.style.cssText = 'position:relative;width:100%';
    wrap.appendChild(chart.svg);

    const tip = document.createElement('div');
    tip.style.cssText = [
      'position:absolute', 'pointer-events:none', 'opacity:0', 'transition:opacity .1s',
      'padding:6px 10px', 'border-radius:8px', 'font-size:12px', 'line-height:1.35',
      'white-space:nowrap', 'z-index:10', 'transform:translate(-50%,-100%)',
      'background:' + (isDarkTheme() ? '#333' : '#fff'),
      'color:' + (isDarkTheme() ? '#fff' : '#222'),
      'box-shadow:0 2px 10px rgba(0,0,0,.18)'
    ].join(';');
    wrap.appendChild(tip);
    attachHover(wrap, chart, series, tip);

    const footer = document.createElement('div');
    const min = chart.min, max = chart.max;
    const swing = ((max - min) / min) * 100;
    footer.style.cssText = 'margin-top:6px;font-size:12px;opacity:.65;display:flex;gap:12px;flex-wrap:wrap';
    footer.textContent = `Мин ${fmtPrice(min)} · Макс ${fmtPrice(max)} · размах ${swing.toFixed(1)}%`
      // при фолбэке цены сняты с пикселей исходного графика, поэтому не точны до рубля
      + (usedGeometry ? ' · промежуточные значения ≈' : '');
    wrap.appendChild(footer);

    // оригинал прячем, но оставляем в DOM — Vue продолжает им управлять
    origHost.style.display = 'none';
    origHost.dataset[MARK] = 'original';
    if (stale) stale.remove();
    slot.insertBefore(wrap, origHost);
    watchResize(slot, widget);

    api.series = series;
    log('график перерисован:', series.length, 'точек,', usedGeometry ? 'источник: геометрия' : 'источник: данные');
    return true;
  }

  /** При изменении ширины контейнера перестраиваем svg — viewBox привязан к пикселям. */
  const resizeWatched = new WeakSet();
  function watchResize(slot, widget) {
    if (resizeWatched.has(slot) || typeof ResizeObserver === 'undefined') return;
    resizeWatched.add(slot);
    let lastWidth = slot.clientWidth;
    let timer = null;
    new ResizeObserver(() => {
      if (Math.abs(slot.clientWidth - lastWidth) < 16) return;
      lastWidth = slot.clientWidth;
      clearTimeout(timer);
      timer = setTimeout(() => {
        try { renderWidget(widget); } catch (e) { warn('ошибка перерисовки при ресайзе', e); }
      }, 150);
    }).observe(slot);
  }

  function attachHover(wrap, chart, series, tip) {
    const { svg, sx, sy, hoverLine, hoverDot, W } = chart;
    const move = (ev) => {
      const rect = svg.getBoundingClientRect();
      if (!rect.width) return;
      const vx = ((ev.clientX - rect.left) / rect.width) * W;
      let bi = 0, bd = Infinity;
      for (let i = 0; i < series.length; i++) {
        const d = Math.abs(sx(i) - vx);
        if (d < bd) { bd = d; bi = i; }
      }
      const px = sx(bi), py = sy(series[bi].p);
      hoverLine.setAttribute('x1', px);
      hoverLine.setAttribute('x2', px);
      hoverLine.setAttribute('visibility', 'visible');
      hoverDot.setAttribute('cx', px);
      hoverDot.setAttribute('cy', py);
      hoverDot.setAttribute('visibility', 'visible');
      const d = toDate(series[bi].t);
      tip.innerHTML = (d ? `<div style="opacity:.6">${fmtDate(d)}</div>` : '')
        + `<div style="font-weight:600">${fmtPrice(series[bi].p)}</div>`;
      // не даём подсказке уехать за края блока
      tip.style.left = Math.min(94, Math.max(6, (px / W) * 100)) + '%';
      tip.style.top = (py / (svg.viewBox.baseVal.height || 200)) * rect.height - 10 + 'px';
      tip.style.opacity = '1';
    };
    const leave = () => {
      tip.style.opacity = '0';
      hoverLine.setAttribute('visibility', 'hidden');
      hoverDot.setAttribute('visibility', 'hidden');
    };
    svg.addEventListener('pointermove', move);
    wrap.addEventListener('pointerleave', leave);
  }

  // ──────────────────────────────────────────────────────────────────────────
  // 5. Запуск и наблюдение за DOM
  // ──────────────────────────────────────────────────────────────────────────

  let renderTimer = null;
  let rendered = false;
  let misses = 0;
  let lastUrl = location.href;

  function scheduleRender(delay = 200) {
    clearTimeout(renderTimer);
    renderTimer = setTimeout(tryRender, delay);
  }

  function tryRender() {
    if (!document.body) return;
    if (location.href !== lastUrl) { // переход внутри SPA — начинаем заново
      lastUrl = location.href;
      rendered = false;
      misses = 0;
    }
    const widgets = findWidgets();
    if (!widgets.length) { misses++; return; }
    for (const widget of widgets) {
      // уже наш график в этом блоке — пропускаем
      if (widget.container.querySelector(`[data-${dash(MARK)}="chart"]`)) { rendered = true; continue; }
      try {
        if (renderWidget(widget)) { rendered = true; misses = 0; } else misses++;
      } catch (e) {
        misses++;
        warn('ошибка отрисовки', e);
      }
    }
  }

  function start() {
    try { harvestInlineState(); } catch (e) { warn('сбой чтения inline-состояния', e); }
    scheduleRender(0);
    /*
     * Наблюдаем всё время жизни страницы и не отключаемся: в каталоге, избранном
     * и сравнении график живёт в модалке, которую открывают когда угодно. Чтобы
     * обход текстовых узлов не мешал прокрутке длинных списков, после серии
     * промахов переходим на редкие проверки.
     */
    const mo = new MutationObserver(() => scheduleRender(misses > 40 ? 1500 : 300));
    mo.observe(document.body, { childList: true, subtree: true });
    // блок подгружается лениво — подстраховываемся редкими повторами
    let ticks = 0;
    const iv = setInterval(() => {
      if (++ticks > 20 || rendered) return clearInterval(iv);
      scheduleRender(0);
    }, 1000);
  }

  patchNetwork();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }

  api.rerender = () => { rendered = false; tryRender(); };
  api.captured = capturedSeries;
  api.findWidget = findWidget;
  api.findWidgets = findWidgets;
})();
