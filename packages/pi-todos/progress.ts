interface ProgressItem {
  name: string;
  done: boolean;
}

/** 紧凑视图以首个未完成项为焦点，保留前两项作为上下文。 */
export function progressLines(title: string, items: ProgressItem[], active: boolean, compact = true) {
  const done = items.filter(item => item.done).length;
  const first = items.findIndex(item => !item.done);
  const start = compact ? Math.max(0, (first < 0 ? done : first) - 2) : 0;
  const lines = [`${title} ${done}/${items.length}`];
  for (const [i, item] of items.entries()) {
    if (compact && (i < start || i >= start + 5)) continue;
    lines.push(`${item.done ? '✓' : active && i === first ? '●' : '○'} ${item.name}`);
  }
  return lines;
}
