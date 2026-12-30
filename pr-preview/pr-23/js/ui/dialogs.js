// Non-blocking toasts and Promise-based confirm / prompt dialogs.
//
// toast(message, { tone, duration })  → { close() }
//   tone: 'info' | 'ok' | 'warn' | 'error'; duration in ms (0 = until closed).
// confirmDialog(message, opts)       → Promise<boolean>
// promptDialog(message, opts)        → Promise<string | null>
//
// Dialogs are built per call as <dialog class="modal"> and removed on close.
// Escape / Cancel / backdrop click resolve as cancelled. The toast region is a
// manual popover when supported, so toasts stay visible above open modal
// dialogs (the top layer).

import { icon } from './icons.js';

const TONE_ICON = { info: 'sparkles', ok: 'check', warn: 'sparkles', error: 'x' };
const supportsPopover = () => typeof HTMLElement !== 'undefined' && 'showPopover' in HTMLElement.prototype;

let region = null;
function toastRegion() {
  region = region?.isConnected ? region : document.querySelector('.toast-region');
  if (!region) {
    region = document.createElement('div');
    region.className = 'toast-region';
    region.setAttribute('aria-live', 'polite');
    document.body.append(region);
  }
  if (supportsPopover() && !region.hasAttribute('popover')) region.setAttribute('popover', 'manual');
  return region;
}

// Re-show the popover so it is the newest top-layer element (above any modal).
function raiseRegion(r) {
  if (!r.hasAttribute('popover')) return;
  try {
    if (r.matches(':popover-open')) r.hidePopover();
    if (r.childElementCount) r.showPopover();
  } catch { /* not connected / unsupported */ }
}

export function toast(message, { tone = 'info', duration } = {}) {
  const r = toastRegion();
  const t = document.createElement('div');
  t.className = `toast toast-${tone}`;
  t.setAttribute('role', tone === 'error' ? 'alert' : 'status');
  const msg = document.createElement('div');
  msg.className = 'toast-msg';
  msg.textContent = String(message ?? '');
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'btn btn-ghost btn-icon btn-sm toast-close';
  close.setAttribute('aria-label', 'Dismiss');
  close.append(icon('x'));
  t.append(icon(TONE_ICON[tone] || 'sparkles'), msg, close);

  let timer = 0;
  let gone = false;
  const dismiss = () => {
    if (gone) return;
    gone = true;
    clearTimeout(timer);
    t.classList.add('is-leaving');
    const done = () => {
      t.remove();
      if (!r.childElementCount && r.hasAttribute('popover')) {
        try { r.hidePopover(); } catch { /* already hidden */ }
      }
    };
    t.addEventListener('animationend', done, { once: true });
    setTimeout(done, 400); // reduced motion: no animationend
  };
  close.onclick = dismiss;

  r.append(t);
  while (r.childElementCount > 4) r.firstElementChild.remove();
  raiseRegion(r);

  const ms = duration ?? (tone === 'error' ? 9000 : tone === 'warn' ? 7000 : 4500);
  const arm = () => { if (ms > 0) timer = setTimeout(dismiss, ms); };
  t.addEventListener('pointerenter', () => clearTimeout(timer));
  t.addEventListener('pointerleave', () => { if (!gone) arm(); });
  arm();
  return { close: dismiss };
}

// Shared modal builder. body(form) adds controls; result(dialog) maps the
// confirmed state to a value.
function modal({ title, message, okLabel, cancelLabel, danger, body, result, cancelValue }) {
  return new Promise((resolve) => {
    const dlg = document.createElement('dialog');
    dlg.className = 'modal modal-sm';
    const form = document.createElement('form');
    form.method = 'dialog';
    form.className = 'modal-form';

    const head = document.createElement('header');
    head.className = 'modal-header';
    const h = document.createElement('h2');
    h.textContent = title;
    head.append(h);

    const main = document.createElement('div');
    main.className = 'modal-body';
    if (message) {
      const p = document.createElement('p');
      p.className = 'modal-message';
      p.textContent = message;
      main.append(p);
    }
    body?.(main);

    const foot = document.createElement('footer');
    foot.className = 'modal-footer';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'btn';
    cancel.textContent = cancelLabel;
    cancel.onclick = () => dlg.close('cancel');
    const ok = document.createElement('button');
    ok.type = 'submit';
    ok.value = 'ok';
    ok.className = `btn ${danger ? 'btn-danger' : 'btn-primary'}`;
    ok.textContent = okLabel;
    foot.append(cancel, ok);

    form.append(head, main, foot);
    dlg.append(form);
    dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close('cancel'); });
    dlg.addEventListener('close', () => {
      const value = dlg.returnValue === 'ok' ? result(dlg) : cancelValue;
      dlg.remove();
      resolve(value);
    }, { once: true });
    document.body.append(dlg);
    dlg.returnValue = '';
    dlg.showModal();
    (dlg.querySelector('input') || (danger ? cancel : ok)).focus();
  });
}

export function confirmDialog(message, {
  title = 'Are you sure?', okLabel = 'OK', cancelLabel = 'Cancel', danger = false,
} = {}) {
  return modal({ title, message, okLabel, cancelLabel, danger, result: () => true, cancelValue: false });
}

export function promptDialog(message, {
  title = 'Enter a value', value = '', placeholder = '', okLabel = 'OK', cancelLabel = 'Cancel', type = 'text',
} = {}) {
  let input;
  return modal({
    title, message, okLabel, cancelLabel, danger: false,
    body: (main) => {
      input = document.createElement('input');
      input.type = type;
      input.className = 'field modal-input';
      input.value = value;
      input.placeholder = placeholder;
      input.autocomplete = 'off';
      input.spellcheck = false;
      main.append(input);
    },
    result: () => input.value,
    cancelValue: null,
  });
}
