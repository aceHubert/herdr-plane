/**
 * 事件循环内单线程执行，无需跨线程锁；WAKE 用 promise 实现毫秒级唤醒：
 * 入队 / MR / 评论事件调用 wakeNow() 让调度循环立即醒来，否则按 POLL_INTERVAL 空转。
 */
let wakeResolve: (() => void) | null = null;
export function wakeNow(): void { wakeResolve?.(); }
export function sleepWake(ms: number): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(() => { wakeResolve = null; resolve(); }, ms);
    wakeResolve = () => { clearTimeout(timer); wakeResolve = null; resolve(); };
  });
}
