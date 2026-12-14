// Keep Electron alive for EOF, SIGTERM, SIGKILL and the final exit notification.
// The outer deadline also covers a stalled bootstrap or unexpected stop failure.
export function installRuntimeQuit(app, { getRuntime, dispose, deadlineMs = 5_000 }) {
  let quitting = false;
  let finished = false;
  app.on('before-quit', event => {
    if (finished) return;
    event.preventDefault();
    if (quitting) return;
    quitting = true;
    const runtime = getRuntime();
    const timer = setTimeout(() => finish(true), deadlineMs);
    function finish(force) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (force) {
        try { runtime?.forceStop(); } catch (error) { console.error(error); }
      }
      app.quit();
    }
    try { dispose(); } catch (error) { console.error(error); }
    Promise.resolve().then(() => runtime?.stop()).then(() => finish(false), error => {
      console.error(error);
      finish(true);
    });
  });
  return () => quitting;
}
