export function isAtBottom(viewport: HTMLElement): boolean {
  // scrollTop can be fractional, unlike scrollHeight and clientHeight.
  return viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 1;
}

export function updateWithBottomFollow(
  viewport: HTMLElement | null | undefined,
  update: () => void,
): void {
  // Measure immediately before the DOM update, not when the stream chunk arrives.
  const followBottom = viewport && isAtBottom(viewport);
  update();
  if (followBottom) viewport.scrollTop = viewport.scrollHeight;
}

export function syncLiveDetails(details: HTMLDetailsElement, active: boolean): void {
  if (details.dataset.active === String(active)) return;
  details.dataset.active = String(active);
  if (details.dataset.userToggled !== "true") details.open = active;
}
