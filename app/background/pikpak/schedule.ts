import type { Semaphore } from "async-mutex";

// 排队时只取消当前任务，不能调用 Semaphore.cancel() 清空其他标签的队列。
// 一旦开始执行，必须等待操作自己的终止信号和回执，不能假定已提交的写操作可撤回。
export function schedule<T>(
  pool: Pick<Semaphore, "runExclusive">,
  signal: AbortSignal | undefined,
  work: () => Promise<T>,
): Promise<T> {
  if (!signal) return pool.runExclusive(work);
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const cancel = () => reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
    pool.runExclusive(() => {
      signal.removeEventListener("abort", cancel);
      signal.throwIfAborted();
      return work();
    }).then(resolve, reject);
  });
}
