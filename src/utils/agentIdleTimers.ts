// Updating a deadline is much cheaper than clearing and creating a timeout
// for every PTY packet. The timer checks the latest deadline when it wakes.
export class AgentIdleTimers {
  private readonly timers = new Map<string, { handle: number; deadline: number }>();

  schedule(id: string, delay: number, onIdle: (id: string) => void): void {
    const deadline = performance.now() + delay;
    const previous = this.timers.get(id);
    if (previous && deadline >= previous.deadline) {
      previous.deadline = deadline;
      return;
    }
    if (previous) window.clearTimeout(previous.handle);

    const timer = { handle: 0, deadline };
    const check = () => {
      if (this.timers.get(id) !== timer) return;
      const remaining = timer.deadline - performance.now();
      if (remaining > 0) {
        timer.handle = window.setTimeout(check, Math.ceil(remaining));
        return;
      }
      this.timers.delete(id);
      onIdle(id);
    };
    this.timers.set(id, timer);
    timer.handle = window.setTimeout(check, delay);
  }

  delete(id: string) {
    const timer = this.timers.get(id);
    if (timer) window.clearTimeout(timer.handle);
    this.timers.delete(id);
  }

  clear() {
    for (const timer of this.timers.values()) window.clearTimeout(timer.handle);
    this.timers.clear();
  }
}
