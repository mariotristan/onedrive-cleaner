function createScanPowerGuard(powerSaveBlocker) {
  const active = new Set();
  let closed = false;

  function release(id) {
    if (!active.delete(id)) return;
    powerSaveBlocker.stop(id);
  }

  return {
    async run(work) {
      if (closed) throw new Error("Cannot start a scan while the app is closing.");
      const id = powerSaveBlocker.start("prevent-app-suspension");
      active.add(id);
      try {
        return await work();
      } finally {
        release(id);
      }
    },
    stop() {
      closed = true;
      for (const id of active) release(id);
    },
  };
}

module.exports = { createScanPowerGuard };
