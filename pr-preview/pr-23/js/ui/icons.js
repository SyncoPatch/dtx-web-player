// Sprite icons: <svg class="icon" aria-hidden="true"><use href="icons/sprite.svg#i-name"/></svg>.
// Pure DOM helper; names are the sprite symbol ids without the `i-` prefix.

const SVG_NS = 'http://www.w3.org/2000/svg';
export const SPRITE_URL = 'icons/sprite.svg';

export function icon(name, cls = 'icon') {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', cls);
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const use = document.createElementNS(SVG_NS, 'use');
  use.setAttribute('href', `${SPRITE_URL}#i-${name}`);
  svg.append(use);
  return svg;
}

// Replace an element's content with an icon plus an optional text label.
export function setIconLabel(el, name, label = '', { srOnly = false } = {}) {
  const parts = [icon(name)];
  if (label) {
    const span = document.createElement('span');
    span.className = srOnly ? 'sr-only' : 'btn-label';
    span.textContent = label;
    parts.push(span);
  }
  el.replaceChildren(...parts);
  return el;
}
