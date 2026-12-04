export function advanceDeskScrollOffset(offset: number, scrollTop: number, distance: number, maxOffset: number): number {
  // Follow manual scrolling while retaining subpixel progress between frames.
  const start = Math.abs(scrollTop - offset) > 1 ? scrollTop : offset;
  const nextOffset = start + distance;
  return nextOffset >= maxOffset - 1 ? maxOffset : nextOffset;
}
