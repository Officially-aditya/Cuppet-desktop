export function sortBy(items, key, { descending = false } = {}) {
  return items
    .map((item, index) => ({ item, index, k: key(item) }))
    .sort((a, b) => {
      const an = a.k == null;
      const bn = b.k == null;
      if (an || bn) return an && bn ? a.index - b.index : an ? 1 : -1;
      const c = a.k < b.k ? -1 : a.k > b.k ? 1 : 0;
      return (descending ? -c : c) || a.index - b.index;
    })
    .map((entry) => entry.item);
}
