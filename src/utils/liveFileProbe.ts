// While a read is in flight, any number of changes require only one more
// read. A closed viewer must never apply a delayed response.
export function createLiveFileProbe(
  readSize: () => Promise<number>,
  onSize: (size: number) => void,
  onError: (message: string) => void,
) {
  let running = false;
  let pending = false;
  let disposed = false;

  async function refresh() {
    if (disposed || document.hidden) return;
    if (running) {
      pending = true;
      return;
    }
    running = true;
    try {
      do {
        pending = false;
        try {
          const size = await readSize();
          if (!disposed && !document.hidden) onSize(size);
        } catch (error) {
          if (!disposed && !document.hidden) onError(error instanceof Error ? error.message : String(error));
        }
      } while (pending && !disposed && !document.hidden);
    } finally {
      running = false;
    }
  }

  return { refresh, dispose: () => { disposed = true; } };
}
