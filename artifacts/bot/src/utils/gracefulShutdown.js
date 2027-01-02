/**
 * gracefulShutdown — idempotent, bounded process shutdown.
 *
 * Runs cleanup steps in order (stop accepting work → stop schedulers →
 * close DB), each isolated so one failing step cannot skip the rest.
 * A hard deadline guarantees the process actually exits: if steps hang
 * (e.g. a stuck DB disconnect) the deadline forces exit instead of
 * leaving a zombie that the host has to SIGKILL — which is how polling
 * conflicts (409) and half-written state happen on redeploy.
 *
 * Second signal while shutting down is ignored (already exiting).
 */
function createShutdown({
  steps = [],
  timeoutMs = 15_000,
  exit = (code) => process.exit(code),
  logger = console,
} = {}) {
  let shuttingDown = false;

  async function shutdown(signal = 'SIGTERM') {
    if (shuttingDown) return false;
    shuttingDown = true;
    logger.log(`[Shutdown] ${signal} received — shutting down gracefully…`);

    const deadline = new Promise((resolve) => {
      const timer = setTimeout(() => resolve('timeout'), timeoutMs);
      if (timer.unref) timer.unref();
    });
    const runSteps = (async () => {
      for (const step of steps) {
        try {
          await step.fn();
        } catch (err) {
          logger.error(`[Shutdown] step "${step.name}" failed:`, err?.message || err);
        }
      }
      return 'done';
    })();

    const outcome = await Promise.race([runSteps, deadline]);
    if (outcome === 'timeout') {
      logger.error(`[Shutdown] exceeded ${timeoutMs}ms — forcing exit`);
      exit(1);
    } else {
      logger.log('[Shutdown] ✅ clean exit');
      exit(0);
    }
    return true;
  }

  return { shutdown, isShuttingDown: () => shuttingDown };
}

module.exports = { createShutdown };
