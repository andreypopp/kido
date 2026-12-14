export function dots() {
  const view = document.createElement('span');
  view.className = 'ko-dots';
  view.setAttribute('role', 'img');
  view.setAttribute('aria-label', 'working');
  for (let index = 0; index < 3; index++) view.append(document.createElement('span'));
  return view;
}

export function phase(root: ParentNode, since: number | undefined) {
  const start = since === undefined ? 0 : since - performance.timeOrigin;
  for (const view of root.querySelectorAll<HTMLElement>('.ko-dots')) {
    if (typeof view.getAnimations !== 'function') continue;
    for (const animation of view.getAnimations({ subtree: true })) if (animation.playState !== 'paused' && animation.startTime !== start) animation.startTime = start;
  }
}
