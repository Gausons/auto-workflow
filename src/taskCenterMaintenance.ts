// Local commits wake a tenant promptly. The slower pass recovers missed events,
// including commits from other workbench processes sharing the database.
export function scheduleTaskCenterCheck(check: () => Promise<void | 'busy'>, onError: (error: unknown) => void) {
  let closed = false, requested = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: Promise<void> | undefined;

  function schedule() {
    if (closed || pending) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      requested = false;
      pending = Promise.resolve().then(() => closed ? undefined : check())
        .then(result => { if (result === 'busy') requested = true; })
        .catch(error => { requested = true; onError(error); })
        .finally(() => { pending = undefined; schedule(); });
    }, requested ? 1500 : 30_000);
    timer.unref();
  }
  function wake() {
    if (closed || requested) return;
    requested = true;
    schedule();
  }
  wake();
  return {
    wake,
    async close() { closed = true; clearTimeout(timer); await pending; }
  };
}
