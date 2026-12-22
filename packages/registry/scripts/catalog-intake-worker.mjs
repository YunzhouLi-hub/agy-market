import { parentPort, workerData } from 'node:worker_threads';
import { verifyCandidate } from './catalog-intake.mjs';

if (!parentPort || !workerData) throw new Error('Missing catalog verification worker input');

// Each worker has a separate environment and installer state for its temporary profile.
const result = await verifyCandidate(workerData.candidate, { previous: workerData.previous, token: process.env.GITHUB_TOKEN || '' });
parentPort.postMessage(result);
