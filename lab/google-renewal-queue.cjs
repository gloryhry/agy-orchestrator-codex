'use strict';

const LIMIT = 3;

// A retry deadline may arrive while unrelated requests are still running. Wake the
// same round to fill free slots, without waiting for all other accounts to finish.
function createRenewalQueue(startBatch) {
  let round;
  let running = 0;
  let scanning = false;
  let requested = false;

  function completed() {
    running--;
    wake();
  }

  async function scan() {
    scanning = true;
    try {
      while (requested && running < LIMIT) {
        requested = false;
        const jobs = await startBatch(round.attempted, LIMIT - running);
        for (const job of jobs) {
          round.attempted.add(job.email.toLowerCase());
          running++;
          // startRenewal already records each failure and exposes it on the account.
          job.result.then(completed, completed);
        }
      }
    } catch (error) {
      round.reject(error);
      round = undefined;
      return;
    } finally {
      scanning = false;
    }
    if (!running) {
      round.resolve();
      round = undefined;
    }
  }

  function wake() {
    requested = true;
    if (round && !scanning && running < LIMIT) void scan();
  }

  return () => {
    round ??= { ...Promise.withResolvers(), attempted: new Set() };
    const { promise } = round;
    wake();
    return promise;
  };
}

module.exports = { createRenewalQueue, LIMIT };
