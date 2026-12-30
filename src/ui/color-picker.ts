import { el, registerPopoverCloser } from './dom';
import { clamp } from '../data/util';

export interface RgbColor {
  r: number;
  g: number;
  b: number;
}

export interface HsvColor {
  h: number;
  s: number;
  v: number;
}

export function parseHex(raw: string): RgbColor | null {
  const clean = raw.trim().replace(/^#/, '');
  if (/^[0-9a-f]{3,4}$/i.test(clean)) {
    const r = parseInt(clean[0] + clean[0], 16);
    const g = parseInt(clean[1] + clean[1], 16);
    const b = parseInt(clean[2] + clean[2], 16);
    return { r, g, b };
  }
  if (/^[0-9a-f]{6}$/i.test(clean) || /^[0-9a-f]{8}$/i.test(clean)) {
    return {
      r: parseInt(clean.slice(0, 2), 16),
      g: parseInt(clean.slice(2, 4), 16),
      b: parseInt(clean.slice(4, 6), 16),
    };
  }
  return null;
}

export function rgbToHex(r: number, g: number, b: number): string {
  const toHex = (n: number) => Math.round(clamp(n, 0, 255)).toString(16).padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

export function rgbToHsv(r: number, g: number, b: number): HsvColor {
  const rn = clamp(r, 0, 255) / 255;
  const gn = clamp(g, 0, 255) / 255;
  const bn = clamp(b, 0, 255) / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const d = max - min;
  let h = 0;
  if (d !== 0) {
    if (max === rn) h = ((gn - bn) / d + (gn < bn ? 6 : 0)) * 60;
    else if (max === gn) h = ((bn - rn) / d + 2) * 60;
    else h = ((rn - gn) / d + 4) * 60;
  }
  const s = max === 0 ? 0 : (d / max) * 100;
  const v = max * 100;
  return { h: h % 360, s, v };
}

export function hsvToRgb(h: number, s: number, v: number): RgbColor {
  const hn = ((h % 360) + 360) % 360;
  const sn = clamp(s, 0, 100) / 100;
  const vn = clamp(v, 0, 100) / 100;
  const c = vn * sn;
  const x = c * (1 - Math.abs(((hn / 60) % 2) - 1));
  const m = vn - c;
  let r1 = 0;
  let g1 = 0;
  let b1 = 0;
  if (hn < 60) [r1, g1, b1] = [c, x, 0];
  else if (hn < 120) [r1, g1, b1] = [x, c, 0];
  else if (hn < 180) [r1, g1, b1] = [0, c, x];
  else if (hn < 240) [r1, g1, b1] = [0, x, c];
  else if (hn < 300) [r1, g1, b1] = [x, 0, c];
  else [r1, g1, b1] = [c, 0, x];
  return {
    r: Math.round((r1 + m) * 255),
    g: Math.round((g1 + m) * 255),
    b: Math.round((b1 + m) * 255),
  };
}

export interface ColorPickerOpts {
  initialColor: string;
  ariaLabel: string;
  previewRole: string;
  swatchTitle: string;
  swatchStyle: string;
  onPreview: (hex: string) => void;
  onRevert: () => void;
  onCommit: (hex: string) => Promise<void> | void;
}

const POPOVER_FALLBACK_W = 264;
const POPOVER_FALLBACK_H = 330;
const EDGE_MARGIN = 8;

let activeCloser: (() => void) | null = null;

function normalizeHex(raw: string, fallback = '#4f8df7'): string {
  const rgb = parseHex(raw);
  return rgb ? rgbToHex(rgb.r, rgb.g, rgb.b) : fallback;
}

/**
 * Custom in-page colour picker popup anchored near a swatch button.
 * Contains SV pad, hue slider, previous/current swatches, hex and RGB fields,
 * and OK/Cancel buttons together inside one popup. Nothing saves before OK or Enter.
 */
export function createColorPickerControl(opts: ColorPickerOpts): HTMLElement {
  let saved = normalizeHex(opts.initialColor, '#4f8df7');

  const swatchBtn = el('button', {
    class: 'swatch color-picker-trigger',
    type: 'button',
    'data-role': opts.previewRole,
    'aria-label': opts.ariaLabel,
    'aria-haspopup': 'dialog',
    'aria-expanded': 'false',
    title: opts.swatchTitle,
    style: `background:${saved};${opts.swatchStyle}`,
  }) as HTMLButtonElement;

  const wrap = el('div', { class: 'color-picker-anchor' }, swatchBtn);

  let openState: {
    popover: HTMLElement;
    svPad: HTMLElement;
    cleanup: () => void;
    cancel: (restoreFocus: boolean) => void;
  } | null = null;

  const focusTrigger = () => {
    if (swatchBtn.isConnected) {
      swatchBtn.focus();
      return;
    }
    document.querySelector<HTMLElement>(`.dialog [data-role="${opts.previewRole}"]`)?.focus();
  };

  const openPopup = () => {
    if (openState) {
      openState.cancel(true);
      return;
    }
    activeCloser?.();

    const startRgb = parseHex(saved) ?? { r: 79, g: 141, b: 247 };
    let hsv = rgbToHsv(startRgb.r, startRgb.g, startRgb.b);
    let currentHex = saved;
    let closed = false;
    let draggingSv = false;

    const svThumb = el('span', { class: 'color-sv-thumb', 'aria-hidden': 'true' });
    const svPad = el('div', {
      class: 'color-sv-pad',
      role: 'slider',
      tabindex: '0',
      'aria-label': 'Saturation and brightness',
      'aria-valuemin': '0',
      'aria-valuemax': '100',
    }, svThumb);

    const hueInput = el('input', {
      type: 'range',
      class: 'color-hue-slider',
      min: '0',
      max: '359',
      step: '1',
      value: String(Math.round(hsv.h)),
      'aria-label': 'Hue',
    }) as HTMLInputElement;

    const prevSwatch = el('span', {
      class: 'color-preview-chip',
      'data-role': 'color-previous',
      style: `background:${saved}`,
    });
    const currSwatch = el('span', {
      class: 'color-preview-chip',
      'data-role': 'color-current',
      style: `background:${saved}`,
    });

    const previewPair = el('div', { class: 'color-preview-pair' },
      el('div', { class: 'color-preview-item' }, prevSwatch, el('span', { class: 'color-preview-label', text: 'Previous' })),
      el('div', { class: 'color-preview-item' }, currSwatch, el('span', { class: 'color-preview-label', text: 'Current' })));

    const hexInput = el('input', {
      type: 'text',
      class: 'input color-hex-input',
      'data-role': 'color-hex',
      'aria-label': 'Hex colour',
      maxlength: '7',
      spellcheck: 'false',
      autocomplete: 'off',
      value: saved,
    }) as HTMLInputElement;

    const makeRgbInput = (label: string, role: string, val: number) => el('input', {
      type: 'number',
      class: 'input color-rgb-input',
      'data-role': role,
      'aria-label': label,
      min: '0',
      max: '255',
      step: '1',
      value: String(val),
    }) as HTMLInputElement;

    const rInput = makeRgbInput('Red', 'color-r', startRgb.r);
    const gInput = makeRgbInput('Green', 'color-g', startRgb.g);
    const bInput = makeRgbInput('Blue', 'color-b', startRgb.b);

    const inputsGrid = el('div', { class: 'color-inputs-grid' },
      el('label', { class: 'color-field-label' }, el('span', { text: 'Hex' }), hexInput),
      el('label', { class: 'color-field-label' }, el('span', { text: 'R' }), rInput),
      el('label', { class: 'color-field-label' }, el('span', { text: 'G' }), gInput),
      el('label', { class: 'color-field-label' }, el('span', { text: 'B' }), bInput));

    const cancelBtn = el('button', {
      class: 'btn staged-color-btn',
      type: 'button',
      'data-role': 'color-cancel',
      text: 'Cancel',
    }) as HTMLButtonElement;

    const okBtn = el('button', {
      class: 'btn btn-primary staged-color-btn',
      type: 'button',
      'data-role': 'color-ok',
      text: 'OK',
    }) as HTMLButtonElement;

    const actions = el('div', { class: 'color-popover-actions' }, cancelBtn, okBtn);

    const popover = el('div', {
      class: 'color-popover',
      role: 'dialog',
      'aria-modal': 'false',
      'aria-label': opts.ariaLabel,
      'data-picker-for': opts.previewRole,
    }, svPad, el('div', { class: 'color-hue-row' }, hueInput), previewPair, inputsGrid, actions);

    const syncVisuals = (rgb: RgbColor, source?: 'hex' | 'rgb' | 'hue' | 'sv') => {
      currentHex = rgbToHex(rgb.r, rgb.g, rgb.b);
      const hueBase = hsvToRgb(hsv.h, 100, 100);
      svPad.style.backgroundColor = rgbToHex(hueBase.r, hueBase.g, hueBase.b);
      svThumb.style.left = `${clamp(hsv.s, 0, 100)}%`;
      svThumb.style.top = `${100 - clamp(hsv.v, 0, 100)}%`;
      svThumb.style.backgroundColor = currentHex;
      svPad.setAttribute('aria-valuenow', String(Math.round(hsv.s)));
      svPad.setAttribute('aria-valuetext', `Saturation ${Math.round(hsv.s)}%, brightness ${Math.round(hsv.v)}%, ${currentHex}`);
      if (source !== 'hue') hueInput.value = String(Math.round(hsv.h) % 360);
      currSwatch.style.background = currentHex;
      swatchBtn.style.background = currentHex;
      if (source !== 'hex') hexInput.value = currentHex;
      if (source !== 'rgb') {
        rInput.value = String(rgb.r);
        gInput.value = String(rgb.g);
        bInput.value = String(rgb.b);
      }
      opts.onPreview(currentHex);
    };

    const positionPopover = () => {
      const vw = Math.max(0, window.innerWidth || 1280);
      const vh = Math.max(0, window.innerHeight || 800);
      const triggerRect = swatchBtn.getBoundingClientRect();
      const popRect = popover.getBoundingClientRect();
      const popW = popRect.width > 0 ? popRect.width : POPOVER_FALLBACK_W;
      const popH = popRect.height > 0 ? popRect.height : POPOVER_FALLBACK_H;

      let top = triggerRect.bottom + 8;
      if (top + popH > vh - EDGE_MARGIN) {
        const above = triggerRect.top - popH - 8;
        if (above >= EDGE_MARGIN) top = above;
      }
      top = clamp(top, EDGE_MARGIN, Math.max(EDGE_MARGIN, vh - popH - EDGE_MARGIN));

      let left = triggerRect.left;
      if (left + popW > vw - EDGE_MARGIN) {
        left = triggerRect.right - popW;
      }
      left = clamp(left, EDGE_MARGIN, Math.max(EDGE_MARGIN, vw - popW - EDGE_MARGIN));

      popover.style.left = `${Math.round(left)}px`;
      popover.style.top = `${Math.round(top)}px`;
    };

    const updateFromSvPointer = (clientX: number, clientY: number) => {
      const rect = svPad.getBoundingClientRect();
      const width = rect.width > 0 ? rect.width : 1;
      const height = rect.height > 0 ? rect.height : 1;
      hsv = {
        h: hsv.h,
        s: clamp(((clientX - rect.left) / width) * 100, 0, 100),
        v: clamp((1 - (clientY - rect.top) / height) * 100, 0, 100),
      };
      syncVisuals(hsvToRgb(hsv.h, hsv.s, hsv.v), 'sv');
    };

    const onPointerMove = (e: PointerEvent) => {
      if (!draggingSv) return;
      updateFromSvPointer(e.clientX, e.clientY);
    };

    const onPointerUp = () => {
      draggingSv = false;
      document.removeEventListener('pointermove', onPointerMove);
      document.removeEventListener('pointerup', onPointerUp);
      document.removeEventListener('pointercancel', onPointerUp);
      window.removeEventListener('blur', onPointerUp);
    };

    svPad.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      svPad.focus();
      draggingSv = true;
      updateFromSvPointer(e.clientX, e.clientY);
      document.addEventListener('pointermove', onPointerMove);
      document.addEventListener('pointerup', onPointerUp);
      document.addEventListener('pointercancel', onPointerUp);
      window.addEventListener('blur', onPointerUp);
    });

    svPad.addEventListener('keydown', (e) => {
      const step = e.shiftKey ? 10 : 2;
      let changed = true;
      if (e.key === 'ArrowRight') hsv = { ...hsv, s: clamp(hsv.s + step, 0, 100) };
      else if (e.key === 'ArrowLeft') hsv = { ...hsv, s: clamp(hsv.s - step, 0, 100) };
      else if (e.key === 'ArrowUp') hsv = { ...hsv, v: clamp(hsv.v + step, 0, 100) };
      else if (e.key === 'ArrowDown') hsv = { ...hsv, v: clamp(hsv.v - step, 0, 100) };
      else if (e.key === 'Home') hsv = { ...hsv, s: 0 };
      else if (e.key === 'End') hsv = { ...hsv, s: 100 };
      else changed = false;
      if (!changed) return;
      e.preventDefault();
      e.stopPropagation();
      syncVisuals(hsvToRgb(hsv.h, hsv.s, hsv.v), 'sv');
    });

    hueInput.addEventListener('input', () => {
      hsv = { ...hsv, h: clamp(Number(hueInput.value) || 0, 0, 359) };
      syncVisuals(hsvToRgb(hsv.h, hsv.s, hsv.v), 'hue');
    });

    hexInput.addEventListener('input', () => {
      const rgb = parseHex(hexInput.value);
      if (!rgb) return;
      hsv = rgbToHsv(rgb.r, rgb.g, rgb.b);
      syncVisuals(rgb, 'hex');
    });

    const onRgbInput = () => {
      const r = Number(rInput.value);
      const g = Number(gInput.value);
      const b = Number(bInput.value);
      if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) return;
      const rgb = {
        r: Math.round(clamp(r, 0, 255)),
        g: Math.round(clamp(g, 0, 255)),
        b: Math.round(clamp(b, 0, 255)),
      };
      hsv = rgbToHsv(rgb.r, rgb.g, rgb.b);
      syncVisuals(rgb, 'rgb');
    };
    rInput.addEventListener('input', onRgbInput);
    gInput.addEventListener('input', onRgbInput);
    bInput.addEventListener('input', onRgbInput);

    const onKeyDown = (e: KeyboardEvent) => {
      if (closed) return;
      if (!swatchBtn.isConnected) {
        cancel(false);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        cancel(true);
        return;
      }
      if (e.key === 'Tab') {
        const focusables: HTMLElement[] = [svPad, hueInput, hexInput, rInput, gInput, bInput, cancelBtn, okBtn];
        const idx = focusables.indexOf(document.activeElement as HTMLElement);
        if (idx === -1) {
          e.preventDefault();
          (e.shiftKey ? focusables[focusables.length - 1] : focusables[0]).focus();
          return;
        }
        if (e.shiftKey && idx === 0) {
          e.preventDefault();
          focusables[focusables.length - 1].focus();
        } else if (!e.shiftKey && idx === focusables.length - 1) {
          e.preventDefault();
          focusables[0].focus();
        }
        return;
      }
      if (e.key === 'Enter' && popover.contains(document.activeElement) && document.activeElement !== cancelBtn) {
        e.preventDefault();
        e.stopImmediatePropagation();
        void commit();
      }
    };

    const onOutsidePointer = (e: Event) => {
      if (closed) return;
      const target = e.target;
      if (target instanceof Node && (popover.contains(target) || swatchBtn.contains(target))) return;
      // Swallow the trailing click on a dialog .scrim across a real
      // press-and-release hold so closing the colour popover never dismisses Settings.
      if (target instanceof Element && target.classList.contains('scrim')) {
        let releaseTimer: ReturnType<typeof setTimeout> | null = null;
        let safetyTimer: ReturnType<typeof setTimeout> | null = null;
        const disarm = () => {
          document.removeEventListener('click', swallowScrimClick, true);
          document.removeEventListener('pointerup', onRelease, true);
          document.removeEventListener('mouseup', onRelease, true);
          if (releaseTimer !== null) {
            clearTimeout(releaseTimer);
            releaseTimer = null;
          }
          if (safetyTimer !== null) {
            clearTimeout(safetyTimer);
            safetyTimer = null;
          }
        };
        const swallowScrimClick = (clickEvt: Event) => {
          disarm();
          if (clickEvt.target === target) {
            clickEvt.stopPropagation();
            clickEvt.preventDefault();
          }
        };
        const onRelease = () => {
          if (releaseTimer !== null) return;
          releaseTimer = setTimeout(disarm, 50);
          (releaseTimer as unknown as { unref?: () => void }).unref?.();
        };
        document.addEventListener('click', swallowScrimClick, true);
        document.addEventListener('pointerup', onRelease, true);
        document.addEventListener('mouseup', onRelease, true);
        safetyTimer = setTimeout(disarm, 2000);
        (safetyTimer as unknown as { unref?: () => void }).unref?.();
      }
      cancel(true);
    };

    const onViewportChange = () => {
      if (closed) return;
      if (!swatchBtn.isConnected) {
        cancel(false);
        return;
      }
      positionPopover();
    };

    let unregisterDialogClose: (() => void) | null = null;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      unregisterDialogClose?.();
      unregisterDialogClose = null;
      onPointerUp();
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('pointerdown', onOutsidePointer, true);
      document.removeEventListener('mousedown', onOutsidePointer, true);
      window.removeEventListener('resize', onViewportChange);
      window.removeEventListener('scroll', onViewportChange, true);
      popover.remove();
      swatchBtn.setAttribute('aria-expanded', 'false');
      if (openState?.popover === popover) openState = null;
      if (activeCloser === closeAsCancel) activeCloser = null;
    };

    const cancel = (restoreFocus: boolean) => {
      if (closed) return;
      cleanup();
      swatchBtn.style.background = saved;
      opts.onRevert();
      if (restoreFocus) focusTrigger();
    };

    const closeAsCancel = () => cancel(false);

    const commit = async () => {
      if (closed) return;
      const finalHex = currentHex;
      cleanup();
      swatchBtn.style.background = finalHex;
      try {
        await opts.onCommit(finalHex);
        saved = finalHex;
      } catch {
        swatchBtn.style.background = saved;
        opts.onRevert();
      }
      focusTrigger();
    };

    cancelBtn.addEventListener('click', () => cancel(true));
    okBtn.addEventListener('click', () => void commit());

    document.body.append(popover);
    swatchBtn.setAttribute('aria-expanded', 'true');
    syncVisuals(startRgb);
    positionPopover();

    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('pointerdown', onOutsidePointer, true);
    document.addEventListener('mousedown', onOutsidePointer, true);
    window.addEventListener('resize', onViewportChange);
    window.addEventListener('scroll', onViewportChange, true);

    openState = { popover, svPad, cleanup, cancel };
    activeCloser = closeAsCancel;
    unregisterDialogClose = registerPopoverCloser(closeAsCancel);
    svPad.focus();
  };

  swatchBtn.addEventListener('click', openPopup);
  return wrap;
}
