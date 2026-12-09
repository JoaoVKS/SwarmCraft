/**
 * Short undo history of parameter values. Edits are grouped: a burst of
 * changes (a slider drag, a preset load) becomes one step once things settle.
 */
export class ParamHistory<T> {
  private readonly past: T[] = [];
  /** State at the last settle point (what an undo of pending edits returns to). */
  private stable: T;
  private timer = 0;

  constructor(
    private readonly read: () => T,
    private readonly apply: (state: T) => void,
    private readonly depth = 3,
    private readonly settleMs = 400,
  ) {
    this.stable = read();
  }

  /** Call after any edit. */
  touch(): void {
    clearTimeout(this.timer);
    this.timer = window.setTimeout(() => this.settle(), this.settleMs);
  }

  /** Steps back; false when there is nothing to undo. */
  undo(): boolean {
    clearTimeout(this.timer);
    this.timer = 0;
    const current = this.read();
    // Unsettled edits are undone first, back to the last settle point.
    const target = !same(current, this.stable) ? this.stable : this.past.pop();
    if (target === undefined) return false;
    this.apply(target);
    // apply() calls touch(); the applied state is the new settle point.
    clearTimeout(this.timer);
    this.timer = 0;
    this.stable = this.read();
    return true;
  }

  get size(): number {
    return this.past.length + (same(this.read(), this.stable) ? 0 : 1);
  }

  private settle(): void {
    this.timer = 0;
    const current = this.read();
    if (same(current, this.stable)) return;
    this.past.push(this.stable);
    if (this.past.length > this.depth) this.past.shift();
    this.stable = current;
  }
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
