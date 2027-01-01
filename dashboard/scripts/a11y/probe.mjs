// Runs inside the page: the contrast each text and field REALLY has, after every
// background, alpha and opacity on the way up is composited.
export function probe() {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 1;
  const pen = canvas.getContext('2d', { willReadFrequently: true });
  const seenColours = new Map();
  /** Any CSS colour → [r, g, b, alpha]. Alpha is split off: a 1px canvas rounds it. */
  const parse = (css) => {
    if (seenColours.has(css)) return seenColours.get(css);
    let alpha = 1;
    let solid = css;
    const legacy = /^rgba\((.+),\s*([\d.]+)\)$/.exec(css);
    const modern = /^(.*?)\s*\/\s*([\d.]+%?)\)$/.exec(css);
    if (legacy) { alpha = +legacy[2]; solid = `rgb(${legacy[1]})`; }
    else if (modern) { alpha = modern[2].endsWith('%') ? parseFloat(modern[2]) / 100 : +modern[2]; solid = `${modern[1]})`; }
    pen.clearRect(0, 0, 1, 1);
    pen.fillStyle = '#000';
    pen.fillStyle = solid;
    pen.fillRect(0, 0, 1, 1);
    const [r, g, b] = pen.getImageData(0, 0, 1, 1).data;
    seenColours.set(css, [r, g, b, alpha]);
    return seenColours.get(css);
  };
  const over = (front, back) => [0, 1, 2].map((i) => front[i] * front[3] + back[i] * (1 - front[3]));
  const mix = (a, b, share) => [0, 1, 2].map((i) => a[i] * share + b[i] * (1 - share));
  const luminance = (c) => {
    const [r, g, b] = c.map((v) => { const x = v / 255; return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a, b) => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100;
  };
  const paint = (el, ink) => {
    const chain = [];
    for (let e = el; e; e = e.parentElement) chain.unshift(e);
    const step = (i, back) => {
      const style = getComputedStyle(chain[i]);
      const inside = over(parse(style.backgroundColor), back);
      const result = i < chain.length - 1 ? step(i + 1, inside) : ink ? over(ink, inside) : inside;
      return mix(result, back, +style.opacity);
    };
    return step(0, [255, 255, 255]);
  };
  const visible = (el) => {
    const box = el.getBoundingClientRect();
    return box.width >= 2 && box.height >= 2 && box.bottom > 0 && box.top < innerHeight
      && el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  };
  const name = (el) => (el.getAttribute('aria-label') || el.textContent || el.tagName).trim().replace(/\s+/g, ' ').slice(0, 40);

  const text = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const words = walker.currentNode.data.trim();
    const el = walker.currentNode.parentElement;
    if (!/[\p{L}\p{N}]/u.test(words) || !el || el.closest('script,style,option,title,.sr-only,:disabled') || !visible(el)) continue;
    text.push({ words: words.slice(0, 40), ratio: ratio(paint(el, parse(getComputedStyle(el).color)), paint(el)) });
  }
  const fields = [];
  for (const el of document.querySelectorAll('input:not([type=checkbox]),select,textarea,[role=switch]')) {
    if (!visible(el) || el.disabled) continue;
    const style = getComputedStyle(el);
    const outside = paint(el.parentElement);
    const isSwitch = el.getAttribute('role') === 'switch';
    // The palette's own field has no box: the line under it is its edge.
    if (!isSwitch && style.borderTopWidth === '0px') continue;
    fields.push({ name: name(el), edge: Math.max(
      style.borderTopWidth === '0px' ? 0 : ratio(paint(el, parse(style.borderTopColor)), outside),
      isSwitch ? ratio(paint(el), outside) : 0) });
    if (el.placeholder) text.push({ words: `placeholder: ${el.placeholder.slice(0, 28)}`, ratio: ratio(paint(el, parse(getComputedStyle(el, '::placeholder').color)), paint(el)) });
  }
  return { text, fields };
}

/** Runs inside the page: what has focus, whether it is named, on screen and ringed. */
export function focused() {
  const el = document.activeElement;
  if (!el || el === document.body) return null;
  const style = getComputedStyle(el);
  const box = el.getBoundingClientRect();
  const label = el.getAttribute('aria-label') || [...(el.labels ?? [])].map((l) => l.textContent).join(' ')
    || (el.getAttribute('aria-labelledby') && document.getElementById(el.getAttribute('aria-labelledby'))?.textContent)
    || el.textContent || el.title || '';
  return {
    tag: el.tagName.toLowerCase(), role: el.getAttribute('role'), id: el.dataset.testid ?? null,
    name: label.trim().replace(/\s+/g, ' ').slice(0, 60),
    visible: el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && box.width > 0 && box.bottom > 0 && box.top < innerHeight,
    ring: style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) >= 2,
    inDialog: el.closest('[role=dialog]') !== null,
    size: [Math.round(box.width), Math.round(box.height)],
  };
}
