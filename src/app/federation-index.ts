/** Keep file descriptors and buffers bounded even when indexing long histories. */
export async function mapSessionFiles<T, R>(items: T[], read: (item: T) => Promise<R>, concurrency = 12): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  async function worker() {
    while (next < items.length) {
      const index = next++
      results[index] = await read(items[index]!)
    }
  }
  await Promise.all(Array.from({ length: Math.min(items.length, concurrency) }, worker))
  return results
}
