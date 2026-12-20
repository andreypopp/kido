export function scrollRow(row: HTMLElement, box: HTMLElement) {
  const target = row.getBoundingClientRect(), top = box.getBoundingClientRect().top + box.clientTop, bottom = top + box.clientHeight;
  if (target.top < top) box.scrollTop += target.top - top;
  else if (target.bottom > bottom) box.scrollTop += target.bottom - bottom;
}
