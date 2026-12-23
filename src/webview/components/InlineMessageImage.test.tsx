import { createSignal, flush as flushSolid } from 'solid-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render } from '@solidjs/web';
import {
  InlineMessageImage,
  getInlineImagePresentation,
  preloadInlineImageDimensions,
} from './InlineMessageImage';

let container: HTMLDivElement | null = null;
let cleanup: (() => void) | undefined;

function renderImage(src = 'https://example.test/image.png', allowCover?: boolean) {
  container = document.createElement('div');
  document.body.appendChild(container);
  cleanup = render(
    () => <InlineMessageImage src={src} alt="diagram.png" allowCover={allowCover} />,
    container!
  );
  return container.querySelector<HTMLImageElement>('.chat-image-img')!;
}

function loadImage(image: HTMLImageElement, naturalWidth: number, naturalHeight: number) {
  Object.defineProperties(image, {
    naturalWidth: { configurable: true, value: naturalWidth },
    naturalHeight: { configurable: true, value: naturalHeight },
  });
  // SAFETY: The rendered DOM fixture provides the browser shape used by this statement.
  image.parentElement!.getBoundingClientRect = () => ({ width: 640, height: 360 }) as DOMRect;
  image.dispatchEvent(new Event('load'));
  flushSolid();
}

afterEach(() => {
  cleanup?.();
  flushSolid();
  cleanup = undefined;
  container?.remove();
  flushSolid();
  container = null;
  vi.restoreAllMocks();
  flushSolid();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('InlineMessageImage', () => {
  it('skips preloading when Image is unavailable', async () => {
    vi.stubGlobal('Image', undefined);

    await expect(
      preloadInlineImageDimensions('https://example.test/no-image-global.png')
    ).resolves.toBeUndefined();
    flushSolid();
  });

  it('uses cover for a sufficiently large image with a compatible crop', () => {
    const image = renderImage();
    flushSolid();

    loadImage(image, 1600, 1000);

    expect(image.classList.contains('chat-image-img-cover')).toBe(true);
    expect(container?.querySelector('.chat-image-ambient')).toBeNull();
  });

  it('contains images with ambient fill when cover is disabled', () => {
    const image = renderImage('https://example.test/tile.png', false);
    flushSolid();

    loadImage(image, 1600, 1000);

    expect(image.classList.contains('chat-image-img-ambient')).toBe(true);
    expect(container?.querySelector('.chat-image-ambient')).toBeInstanceOf(HTMLImageElement);
  });

  it('places a blurred copy behind portrait images', () => {
    const image = renderImage();
    flushSolid();

    loadImage(image, 1080, 1920);

    expect(image.classList.contains('chat-image-img-ambient')).toBe(true);
    const ambient = container?.querySelector<HTMLImageElement>('.chat-image-ambient');
    expect(ambient?.getAttribute('src')).toBe('https://example.test/image.png');
    expect(ambient?.getAttribute('alt')).toBe('');
    expect(ambient?.getAttribute('aria-hidden')).toBe('true');
  });

  it('preserves the presentation when a reconciled image remounts with the same source', () => {
    const src = 'https://example.test/reconciled-image.png';
    const image = renderImage(src);
    flushSolid();
    loadImage(image, 1080, 1920);
    expect(image.classList.contains('chat-image-img-ambient')).toBe(true);

    cleanup?.();
    flushSolid();
    container?.remove();
    flushSolid();
    cleanup = undefined;
    container = null;

    const reconciledImage = renderImage(src);
    flushSolid();

    expect(reconciledImage.classList.contains('chat-image-img-ambient')).toBe(true);
    expect(reconciledImage.parentElement?.querySelector('.chat-image-ambient')).toBeInstanceOf(
      HTMLImageElement
    );
  });

  it('uses decoded dimensions before painting an existing-session image', () => {
    vi.spyOn(HTMLImageElement.prototype, 'complete', 'get').mockReturnValue(true);
    vi.spyOn(HTMLImageElement.prototype, 'naturalWidth', 'get').mockReturnValue(1080);
    vi.spyOn(HTMLImageElement.prototype, 'naturalHeight', 'get').mockReturnValue(1920);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(0, 0, 640, 360)
    );

    const image = renderImage('https://example.test/existing-session-image.png');
    flushSolid();

    expect(image.classList.contains('chat-image-img-ambient')).toBe(true);
    expect(image.parentElement?.querySelector('.chat-image-ambient')).toBeInstanceOf(
      HTMLImageElement
    );
  });

  it('uses dimensions decoded by the composer before mounting the sent image', async () => {
    class DecodedImage {
      src = '';
      naturalWidth = 1080;
      naturalHeight = 1920;

      async decode() {}
    }
    vi.stubGlobal('Image', DecodedImage);
    const src = 'data:image/png;base64,composer-handoff';

    await preloadInlineImageDimensions(src);
    flushSolid();
    const image = renderImage(src);
    flushSolid();

    expect(image.classList.contains('chat-image-img-ambient')).toBe(true);
  });

  it('abandons an image decode that does not settle', async () => {
    vi.useFakeTimers();
    class StalledImage {
      static latest: StalledImage | undefined;
      private value = '';
      naturalWidth = 0;
      naturalHeight = 0;

      constructor() {
        StalledImage.latest = this;
      }

      get src() {
        return this.value;
      }

      set src(value: string) {
        this.value = value;
      }

      decode() {
        return new Promise<void>(() => {});
      }
    }
    vi.stubGlobal('Image', StalledImage);

    const preload = preloadInlineImageDimensions('data:image/png;base64,stalled');
    await vi.advanceTimersByTimeAsync(10_000);
    flushSolid();

    await expect(preload).resolves.toBeUndefined();
    flushSolid();
    expect(StalledImage.latest?.src).toBe('');
  });

  it('shows a small image at its own size instead of upscaling it', () => {
    const image = renderImage();
    flushSolid();

    loadImage(image, 256, 256);

    expect(image.classList.contains('chat-image-img-natural')).toBe(true);
    expect(container?.querySelector('.chat-image-ambient')).toBeNull();
  });

  it('switches to the natural size when the frame grows around a loaded image', () => {
    vi.useFakeTimers();
    let notifyResize: ResizeObserverCallback | undefined;
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: ResizeObserverCallback) {
          notifyResize = callback;
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );
    const image = renderImage('https://example.test/resized-icon.png');
    flushSolid();
    const frame = image.parentElement!;
    Object.defineProperties(image, {
      naturalWidth: { configurable: true, value: 256 },
      naturalHeight: { configurable: true, value: 256 },
    });
    const resize = (width: number, height: number) => {
      // SAFETY: The rendered DOM fixture provides the browser shape used by this statement.
      frame.getBoundingClientRect = () => ({ width, height }) as DOMRect;
      const entry: ResizeObserverEntry = {
        target: frame,
        borderBoxSize: [],
        contentBoxSize: [],
        contentRect: frame.getBoundingClientRect(),
        devicePixelContentBoxSize: [],
      };
      // SAFETY: The settled observer ignores its observer argument.
      notifyResize?.([entry], {} as ResizeObserver);
      vi.advanceTimersByTime(100);
      flushSolid();
    };
    // SAFETY: The rendered DOM fixture provides the browser shape used by this statement.
    frame.getBoundingClientRect = () => ({ width: 400, height: 225 }) as DOMRect;
    image.dispatchEvent(new Event('load'));
    flushSolid();
    expect(image.classList.contains('chat-image-img-ambient')).toBe(true);

    resize(758, 426);
    expect(image.classList.contains('chat-image-img-natural')).toBe(true);

    resize(400, 225);
    expect(image.classList.contains('chat-image-img-ambient')).toBe(true);
  });
});

describe('InlineMessageImage preview frame', () => {
  let notifyResize: ResizeObserverCallback | undefined;
  let frameTop = 100;
  let frameWidth = 640;

  /** Renders the image in a 16:9 preview frame inside a transcript scroller at top 0. */
  function renderInFrame() {
    vi.useFakeTimers();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: ResizeObserverCallback) {
          notifyResize = callback;
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );
    container = document.createElement('div');
    container.className = 'interactive-list';
    // SAFETY: The rendered DOM fixture provides the browser shape used by this statement.
    container.getBoundingClientRect = () => ({ top: 0 }) as DOMRect;
    const frame = document.createElement('button');
    frame.className = 'chat-image-preview-trigger';
    const [src, setSrc] = createSignal('https://example.test/icon.png');
    container.append(frame);
    document.body.append(container);
    cleanup = render(() => <InlineMessageImage src={src()} alt="icon.png" />, frame);
    flushSolid();
    const image = frame.querySelector<HTMLImageElement>('.chat-image-img')!;
    // Like the CSS frame: 16:9 of its width, or its fitted height.
    // SAFETY: The rendered DOM fixture provides the browser shape used by this statement.
    frame.getBoundingClientRect = () =>
      ({
        top: frameTop,
        width: frameWidth,
        height: fittedHeight() ?? (frameWidth * 9) / 16,
      }) as DOMRect;
    const fittedHeight = () =>
      image.classList.contains('chat-image-img-fits-frame')
        ? Number.parseFloat(image.style.getPropertyValue('--chat-image-fit-height'))
        : null;
    const load = (width: number, height: number) => {
      Object.defineProperties(image, {
        naturalWidth: { configurable: true, value: width },
        naturalHeight: { configurable: true, value: height },
      });
      image.dispatchEvent(new Event('load'));
      flushSolid();
    };
    const resize = (width: number) => {
      frameWidth = width;
      const entry: ResizeObserverEntry = {
        target: frame,
        borderBoxSize: [],
        contentBoxSize: [],
        contentRect: frame.getBoundingClientRect(),
        devicePixelContentBoxSize: [],
      };
      // SAFETY: The settled observer ignores its observer argument.
      notifyResize?.([entry], {} as ResizeObserver);
      vi.advanceTimersByTime(100);
      flushSolid();
    };
    const replace = (next: string) => {
      setSrc(next);
      flushSolid();
    };
    return { image, load, resize, replace, fittedHeight };
  }

  it('decides by width alone and never grows a fitted frame', () => {
    frameTop = 100;
    frameWidth = 400;
    const { image, load, resize, fittedHeight } = renderInFrame();
    load(256, 256);
    expect(image.className).toContain('chat-image-img-ambient');
    expect(fittedHeight()).toBeNull();

    resize(640);
    expect(image.className).toContain('chat-image-img-natural');
    expect(fittedHeight()).toBe(256);

    // The fitted frame is 256px tall; the 16:9 reserve of the width still decides presentation.
    resize(400);
    expect(image.className).toContain('chat-image-img-ambient');
    expect(fittedHeight()).toBe(256);
  });

  it('keeps the frame of an image that loads above the scrolled view', () => {
    frameTop = -50;
    frameWidth = 640;
    const { image, load, resize, fittedHeight } = renderInFrame();
    load(256, 256);

    expect(image.classList.contains('chat-image-img-natural')).toBe(true);
    expect(fittedHeight()).toBeNull();

    // A later check in view, such as a width change, may fit it.
    frameTop = 100;
    resize(640);
    expect(fittedHeight()).toBe(256);
  });

  it('keeps a fitted height when another image replaces it above the scrolled view', () => {
    frameTop = 100;
    frameWidth = 640;
    const { load, resize, replace, fittedHeight } = renderInFrame();
    load(256, 256);
    expect(fittedHeight()).toBe(256);

    frameTop = -50;
    replace('https://example.test/smaller.png');
    load(64, 48);
    expect(fittedHeight()).toBe(256);

    frameTop = 100;
    resize(640);
    expect(fittedHeight()).toBe(48);
  });

  it('leaves room for the frame margin before fitting', () => {
    frameTop = 100;
    frameWidth = 382;
    const { load, fittedHeight } = renderInFrame();
    // 210px fits the 215px reserve, but not with a 10px margin above and below.
    load(320, 210);
    expect(fittedHeight()).toBeNull();
  });
});

describe('getInlineImagePresentation', () => {
  it('uses ambient fill when cover would crop too much of a large image', () => {
    expect(getInlineImagePresentation(3000, 1000, 640, 360)).toBe('ambient');
  });

  it('keeps the natural size of images that fit the frame, whatever their aspect ratio', () => {
    expect(getInlineImagePresentation(400, 320, 640, 360)).toBe('natural');
    expect(getInlineImagePresentation(180, 320, 640, 360)).toBe('natural');
    expect(getInlineImagePresentation(640, 360, 640, 360)).toBe('natural');
  });

  it('fills the frame with a thumbnail that was scaled down from a larger original', () => {
    expect(getInlineImagePresentation(384, 216, 640, 360, true)).toBe('contain');
    expect(getInlineImagePresentation(216, 384, 640, 360, true)).toBe('ambient');
  });

  it('scales an image down when only one side exceeds the frame', () => {
    expect(getInlineImagePresentation(200, 400, 640, 360)).toBe('ambient');
    expect(getInlineImagePresentation(700, 300, 640, 360)).toBe('contain');
  });
});
