/** Share one model load among overlapping calls and release after the last caller goes idle. */
export function idleModel<T extends { dispose(): Promise<void> }>(load: () => Promise<T>, idleMs: number) {
  let model: Promise<T> | undefined;
  let disposing: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let users = 0;
  return async function use<R>(query: (value: T) => Promise<R>): Promise<R> {
    clearTimeout(timer);
    users++;
    try {
      if (disposing) await disposing;
      model ??= load().catch(error => { model = undefined; throw error; });
      return await query(await model);
    } finally {
      users--;
      if (!users && model) timer = setTimeout(() => {
        const retiring = model;
        model = undefined;
        disposing = retiring?.then(value => value.dispose()).catch(error => {
          console.error(`Semantic model release failed: ${(error as Error).message}`);
        }).finally(() => { disposing = undefined; });
      }, idleMs).unref();
    }
  };
}
