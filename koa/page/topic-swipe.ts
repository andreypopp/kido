export function mountTopicSwipe(inTopic: () => boolean, onInbox: () => void) {
  let lastWheel = -Infinity;
  let motion: 'pending' | { x: number; y: number } | undefined;
  window.addEventListener('wheel', event => {
    const mode = event.deltaMode;
    const { deltaX: x, deltaY: y, timeStamp } = event;
    const start = timeStamp - lastWheel >= 200;
    lastWheel = timeStamp;
    if (!inTopic() || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || mode !== WheelEvent.DOM_DELTA_PIXEL) {
      motion = undefined;
      return;
    }
    if (start) {
      const blocked = event.composedPath().some(target =>
        target instanceof Element && (target.matches('#composer, .ko-draft, .cm-editor, input, textarea, select, [contenteditable]:not([contenteditable=false])') ||
          target.scrollWidth > target.clientWidth && /^(auto|scroll)$/.test(getComputedStyle(target).overflowX)));
      motion = blocked ? undefined : 'pending';
    }
    if (!motion || (x === 0 && y === 0)) return;
    if (motion === 'pending') {
      motion = Math.abs(y) > Math.abs(x) ? undefined : { x, y };
      if (!motion) return;
    } else {
      motion.x += x;
      motion.y += y;
    }
    if (motion.x <= -80 && -motion.x > 2 * Math.abs(motion.y)) {
      motion = undefined;
      onInbox();
    }
  }, { capture: true, passive: true });
  return () => { motion = undefined; };
}
