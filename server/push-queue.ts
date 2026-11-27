/** push で値を積み、for await で取り出せる非同期キュー */
export type PushQueue<T> = AsyncIterable<T> & {
  push: (value: T) => void;
  end: () => void;
};

export const createPushQueue = <T>(): PushQueue<T> => {
  const buffer: T[] = [];
  const waiters: ((r: IteratorResult<T>) => void)[] = [];
  let ended = false;
  return {
    push(value) {
      if (ended) throw new Error('終了済みのキューに push しました');
      const w = waiters.shift();
      w ? w({ value, done: false }) : buffer.push(value);
    },
    end() {
      ended = true;
      waiters.splice(0).forEach((w) => w({ value: undefined, done: true }));
    },
    [Symbol.asyncIterator]() {
      return {
        next: () => {
          const v = buffer.shift();
          if (v !== undefined) return Promise.resolve({ value: v, done: false });
          if (ended) return Promise.resolve({ value: undefined, done: true });
          return new Promise((resolve) => waiters.push(resolve));
        },
      };
    },
  };
};
