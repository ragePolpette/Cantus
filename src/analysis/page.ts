/** Bound the serialized page as well as its item count, keeping a stable offset into the snapshot. */
export function pageRows<T>(rows: readonly T[], offset: number, limit: number, maxChars = 16_000) {
  const items: T[] = [];
  let remaining = maxChars;
  let next = offset;
  const omitted: number[] = [];
  for (const row of rows.slice(offset, offset + limit)) {
    const size = JSON.stringify(row).length + 1;
    if (size > maxChars) omitted.push(next);
    else {
      if (size > remaining) break;
      items.push(row);
      remaining -= size;
    }
    next++;
  }
  return { items, page: { offset, limit, total: rows.length, omitted, ...(next < rows.length ? { nextOffset: next } : {}) } };
}

export function pageNotes(page: ReturnType<typeof pageRows>["page"]): string[] {
  return [
    ...(page.omitted.length ? [`Oversized entries omitted at offsets: ${page.omitted.join(", ")}.`] : []),
    ...(page.nextOffset !== undefined ? [`Next offset: ${page.nextOffset}.`] : []),
  ];
}
