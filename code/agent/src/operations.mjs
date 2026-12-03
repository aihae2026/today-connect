import { AsyncLocalStorage } from "node:async_hooks";

const queues = new WeakMap();
const context = new AsyncLocalStorage();

// 설정 변경·예약 작업·화면 작업이 같은 파일을 동시에 고치지 않게 한다.
export function 단독실행(conf, work) {
  if (context.getStore() === conf) return Promise.resolve().then(work);
  const task = (queues.get(conf) || Promise.resolve()).then(() => context.run(conf, work));
  queues.set(conf, task.catch(() => {}));
  return task;
}
