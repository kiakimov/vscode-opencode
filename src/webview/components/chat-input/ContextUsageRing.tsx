const CONTEXT_USAGE_WARNING_PERCENT = 70;
const CONTEXT_USAGE_ERROR_PERCENT = 90;
const RING_CIRCUMFERENCE = 87.96;

/** Circular context-window fill shared by the composer button and session list rows. */
export function ContextUsageRing(props: { percent: number; class?: string }) {
  return (
    <svg
      class={props.class ? `circular-progress ${props.class}` : 'circular-progress'}
      viewBox="0 0 36 36"
    >
      <circle class="progress-bg" cx="18" cy="18" r="14" />
      <circle
        class="progress-arc"
        cx="18"
        cy="18"
        r="14"
        stroke-dasharray={`${RING_CIRCUMFERENCE}`}
        stroke-dashoffset={`${RING_CIRCUMFERENCE - (props.percent / 100) * RING_CIRCUMFERENCE}`}
      />
    </svg>
  );
}

export function formatContextUsageTitle(percent: number, available = true) {
  return available ? `Context usage (${Math.round(percent)}%)` : 'Context usage unavailable';
}

/** Tone class that colors a nearly full context window. */
export function getContextUsageTone(percent: number) {
  if (percent >= CONTEXT_USAGE_ERROR_PERCENT) return 'error';
  if (percent >= CONTEXT_USAGE_WARNING_PERCENT) return 'warning';
  return '';
}
