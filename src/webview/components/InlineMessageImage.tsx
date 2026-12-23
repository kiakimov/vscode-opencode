import { createEffect, Show, createMemo, createSignal, onSettled, untrack } from 'solid-js';
import { isFunction } from '../lib/runtime-values';
import { createDeferredImage, deferredFilePath, IMAGE_PLACEHOLDER } from '../lib/deferred-content';
import { observeSettledResize } from '../lib/settled-resize-observer';
import { THUMBNAIL_MAX_EDGE } from '../../shared/thumbnails';

export type InlineImagePresentation = 'contain' | 'cover' | 'ambient' | 'natural';

const MIN_COVER_VISIBLE_FRACTION = 0.72;
const MAX_CACHED_IMAGE_DIMENSIONS = 16;
const IMAGE_DECODE_TIMEOUT_MS = 10_000;
const cachedImageDimensions = new Map<string, { width: number; height: number }>();

function getImageDimensionCacheKey(src: string) {
  if (src.length <= 256) return src;

  let sample = '';
  for (let index = 0; index < 32; index += 1) {
    sample += src[Math.floor((index * (src.length - 1)) / 31)];
  }
  return `${src.length}:${src.slice(0, 48)}:${sample}:${src.slice(-48)}`;
}

function rememberImageDimensions(src: string, width: number, height: number) {
  if (width <= 0 || height <= 0) return;
  const key = getImageDimensionCacheKey(src);
  cachedImageDimensions.delete(key);
  cachedImageDimensions.set(key, { width, height });
  while (cachedImageDimensions.size > MAX_CACHED_IMAGE_DIMENSIONS) {
    const oldestKey = cachedImageDimensions.keys().next().value;
    if (oldestKey === undefined) break;
    cachedImageDimensions.delete(oldestKey);
  }
}

function getCachedImageDimensions(src: string) {
  return cachedImageDimensions.get(getImageDimensionCacheKey(src));
}

export async function preloadInlineImageDimensions(src: string) {
  if (deferredFilePath(src)) return;
  if (getCachedImageDimensions(src) || globalThis.Image === undefined) return;

  const image = new globalThis.Image();
  image.src = src;
  if (!isFunction(image.decode)) return;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const decoded = await Promise.race([
      image.decode().then(() => true),
      new Promise<false>((resolve) => {
        timeout = setTimeout(() => resolve(false), IMAGE_DECODE_TIMEOUT_MS);
      }),
    ]);
    if (!decoded) {
      image.src = '';
      return;
    }
    rememberImageDimensions(src, image.naturalWidth, image.naturalHeight);
  } catch {
    // The normal message image load path remains the fallback for unsupported formats.
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

export function getInlineImagePresentation(
  naturalWidth: number,
  naturalHeight: number,
  frameWidth: number,
  frameHeight: number,
  downscaled = false
): InlineImagePresentation {
  if (naturalWidth <= 0 || naturalHeight <= 0) return 'contain';
  // An image that fits the frame keeps its own size; upscaling only blurs small images and icons.
  // A thumbnail of a larger original still fills the frame, as the original would.
  if (!downscaled && naturalWidth <= frameWidth && naturalHeight <= frameHeight) return 'natural';

  const imageRatio = naturalWidth / naturalHeight;
  if (imageRatio < 1) return 'ambient';
  if (frameWidth <= 0 || frameHeight <= 0) return 'contain';

  const frameRatio = frameWidth / frameHeight;
  const coverScale = Math.max(frameWidth / naturalWidth, frameHeight / naturalHeight);
  const visibleFraction = Math.min(imageRatio / frameRatio, frameRatio / imageRatio);

  if (visibleFraction < MIN_COVER_VISIBLE_FRACTION) return 'ambient';
  return coverScale <= 1 ? 'cover' : 'contain';
}

/** Room a fitted frame keeps for the margin around it, so fitting never grows a row. */
const FIT_FRAME_MARGIN = 20;

/**
 * Whether a frame at `frameTop` can get `shrink` pixels shorter without moving the text a
 * reader sees: it must not start above the top of the transcript, and the transcript must either
 * follow its end or have enough content below to absorb the change without a scroll clamp.
 */
function canShrinkFrame(element: HTMLElement, frameTop: number, shrink: number) {
  const scroller = element.closest('.interactive-list');
  if (!scroller) return frameTop >= -0.5;
  if (frameTop < scroller.getBoundingClientRect().top - 0.5) return false;
  const distanceFromBottom = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;
  return distanceFromBottom < 2 || distanceFromBottom >= shrink;
}

export function InlineMessageImage(props: { src: string; alt: string; allowCover?: boolean }) {
  const [visible, setVisible] = createSignal(false);
  // Repeated snapshots replace FilePart objects without changing the attachment URL.
  // Do not restart visibility observation or cancel an in-flight thumbnail in that case.
  const source = createMemo(() => props.src);
  const name = createMemo(() => props.alt);
  const content = createDeferredImage(source, true, visible);
  const [src, setSrc] = createSignal(untrack(content.url));
  let previousSource = untrack(source);
  let previousAlt = untrack(name);
  let handoffSource: string | undefined;
  createEffect(
    () => [source(), name(), content.url()] as const,
    ([original, alt, next]) => {
      if (original !== previousSource || alt !== previousAlt) {
        // Only retain the same local attachment during its acknowledgement. Carousel navigation
        // and replacement attachments must never display the previous attachment as a fallback.
        handoffSource =
          deferredFilePath(original) &&
          previousSource.startsWith('data:image/') &&
          alt === previousAlt
            ? original
            : undefined;
        previousSource = original;
        previousAlt = alt;
      }
      if (handoffSource === original) {
        if (next === IMAGE_PLACEHOLDER) return;
        const image = new Image();
        image.src = next;
        let cancelled = false;
        void image
          .decode()
          .then(() => {
            if (cancelled) return;
            handoffSource = undefined;
            setSrc(next);
          })
          .catch(() => {
            // Keep the already painted local image if a generated thumbnail cannot be decoded.
          });
        return () => {
          cancelled = true;
        };
      }
      setSrc(next);
      return;
    }
  );
  const [presentation, setPresentation] = createSignal<InlineImagePresentation>('contain');
  // A single preview frame can shrink from its 16:9 reserve to a small image. Once fitted, its
  // height only ever shrinks, so later sources and widths never grow the row.
  const [fittedHeight, setFittedHeight] = createSignal<number | null>(null);
  let currentSrc = untrack(src);
  let imageRef: HTMLImageElement | undefined;

  const updatePresentationFromDimensions = (
    image: HTMLImageElement,
    width: number,
    height: number
  ) => {
    const parent = image.parentElement;
    const frame = parent?.getBoundingClientRect();
    // A preview frame may already fit a natural image, so use the 16:9 height it reserves.
    const frameHeight =
      frame && parent?.classList.contains('chat-image-preview-trigger')
        ? (frame.width * 9) / 16
        : (frame?.height ?? 0);
    // Deferred parts show host thumbnails; one that reaches the edge limit was scaled down.
    const downscaled =
      !!deferredFilePath(untrack(source)) && Math.max(width, height) >= THUMBNAIL_MAX_EDGE;
    const nextPresentation = getInlineImagePresentation(
      width,
      height,
      frame?.width ?? 0,
      frameHeight,
      downscaled
    );
    setPresentation(
      props.allowCover === false && nextPresentation === 'cover' ? 'ambient' : nextPresentation
    );
    // Carousel slides keep one height and tiles are square; only single frames fit.
    if (
      !frame ||
      !parent?.classList.contains('chat-image-preview-trigger') ||
      parent.classList.contains('message-image-carousel-preview-trigger') ||
      nextPresentation !== 'natural' ||
      height + FIT_FRAME_MARGIN > frameHeight
    )
      return;
    const current = untrack(fittedHeight) ?? frameHeight;
    if (height < current && canShrinkFrame(parent, frame.top, current - height))
      setFittedHeight(height);
  };

  const updatePresentation = (image: HTMLImageElement) => {
    if (image.getAttribute('src') !== currentSrc) return;
    rememberImageDimensions(currentSrc, image.naturalWidth, image.naturalHeight);
    updatePresentationFromDimensions(image, image.naturalWidth, image.naturalHeight);
  };

  createEffect(src, (nextSrc) => {
    if (nextSrc === currentSrc) return;
    currentSrc = nextSrc;
    setPresentation('contain');
    queueMicrotask(() => {
      if (currentSrc === nextSrc && imageRef?.getAttribute('src') === nextSrc && imageRef) {
        const cachedDimensions = getCachedImageDimensions(nextSrc);
        if (cachedDimensions) {
          updatePresentationFromDimensions(
            imageRef,
            cachedDimensions.width,
            cachedDimensions.height
          );
        } else if (imageRef.complete && imageRef.naturalWidth > 0) {
          updatePresentation(imageRef);
        }
      }
    });
  });

  createEffect(
    () => deferredFilePath(source()),
    (path) => {
      if (!path || !imageRef) return;
      setVisible(false);
      if (typeof IntersectionObserver === 'undefined') setVisible(true);
      else {
        const observer = new IntersectionObserver(
          (entries) => {
            if (!entries.some((entry) => entry.isIntersecting)) return;
            setVisible(true);
            observer.disconnect();
          },
          { rootMargin: '200px' }
        );
        observer.observe(imageRef);
        return () => observer.disconnect();
      }
      return;
    }
  );

  const refreshPresentation = () => {
    if (!imageRef) return;
    const cachedDimensions = getCachedImageDimensions(currentSrc);
    if (cachedDimensions) {
      updatePresentationFromDimensions(imageRef, cachedDimensions.width, cachedDimensions.height);
    } else if (imageRef.complete && imageRef.naturalWidth > 0) {
      updatePresentation(imageRef);
    }
  };

  onSettled(() => {
    refreshPresentation();
    // Whether the image fits depends on the frame, which follows the chat width.
    const frame = imageRef?.parentElement;
    return frame ? observeSettledResize(frame, refreshPresentation) : undefined;
  });

  const handleLoad = (event: Event & { currentTarget: HTMLImageElement }) => {
    updatePresentation(event.currentTarget);
  };

  return (
    <>
      <Show when={presentation() === 'ambient'}>
        <img src={src()} alt="" aria-hidden="true" class="chat-image-ambient" />
      </Show>
      <img
        ref={(element) => {
          imageRef = element;
        }}
        src={src()}
        alt={props.alt}
        class={`chat-image-img chat-image-img-${presentation()}${fittedHeight() === null ? '' : ' chat-image-img-fits-frame'}`}
        style={
          fittedHeight() === null ? undefined : { '--chat-image-fit-height': `${fittedHeight()}px` }
        }
        onLoad={handleLoad}
      />
    </>
  );
}
