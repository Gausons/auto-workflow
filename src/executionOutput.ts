// Keep both the opening constraints and the conclusion. A fixed split makes
// appending deltas to an already clipped preview reproduce the same boundary.
export function boundedOutput(text: string, limit = 24_000): string {
  if (text.length <= limit) return text;
  const marker = '\n[中间内容因长度限制截断，请核对原始记录]\n';
  const half = Math.floor((limit - marker.length) / 2);
  const start = text.slice(0, half).replace(/[\uD800-\uDBFF]$/, ' ');
  const end = text.slice(-(limit - marker.length - half)).replace(/^[\uDC00-\uDFFF]/, ' ');
  return start + marker + end;
}
