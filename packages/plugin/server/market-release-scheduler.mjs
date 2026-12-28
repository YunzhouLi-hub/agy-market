import { checkOfficialMarketRelease } from './market-release.mjs';
import { getMarketUpdateStatus, stageMarketSelfUpdate } from './market-self-update.mjs';
import { loadSettings } from './state.mjs';

const automaticInstalls = new Map();

export function installAutomaticRelease(expectedVersion) {
  if (automaticInstalls.has(expectedVersion)) return automaticInstalls.get(expectedVersion);
  const operation = stageMarketSelfUpdate({ expectedVersion, automatic: true })
    .finally(() => automaticInstalls.delete(expectedVersion));
  automaticInstalls.set(expectedVersion, operation);
  return operation;
}

export function startMarketReleaseScheduler() {
  const controller = new AbortController();
  const { signal } = controller;
  let timer;
  function schedule(delay) {
    if (!signal.aborted) timer = setTimeout(tick, Math.max(delay, 1000)).unref();
  }
  async function tick() {
    let next = 300000;
    try {
      const status = await getMarketUpdateStatus();
      if (status.status === 'unsupported') return;
      if (['preparing', 'queued', 'applying'].includes(status.status)) return schedule(60000);
      const release = await checkOfficialMarketRelease({ automatic: true, signal });
      next = release.nextCheckAt - Date.now();
      if (release.status === 'update-available' && process.argv[3] === '--background-activation'
          && !(status.status === 'cancelled' && status.version === release.latestVersion)
          && !(status.backupPath && ['failed', 'interrupted'].includes(status.status))
          && (await loadSettings()).autoInstallMarketUpdates === true) {
        signal.throwIfAborted();
        const staged = await installAutomaticRelease(release.latestVersion);
        if (staged.status === 'release-changed') next = 1000;
        if (staged.activation === 'hot') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'agy-market/activate', params: staged }) + '\n');
          return;
        }
      }
    } catch (error) {
      if (signal.aborted) return;
      console.error('[agy-market:updates] Background market check failed', error);
      next = error.code === 'AGY_MARKET_RELEASE_BUSY' ? 5000 : 300000;
      if (Number.isFinite(error.nextCheckAt)) next = error.nextCheckAt - Date.now();
    }
    schedule(next);
  }
  schedule(10000);
  return () => {
    clearTimeout(timer);
    controller.abort();
  };
}
