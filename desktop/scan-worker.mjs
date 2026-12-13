import { parentPort, workerData } from 'node:worker_threads';
import { openStore } from '../core/store.mjs';
import { checkWorkspace, exportRecovery, makeCheckpoint, revision } from '../core/workspace.mjs';
import { setGitBinary } from '../core/git.mjs';

try {
  setGitBinary(workerData.gitBinary);
  const db = openStore(workerData.database, {existing: true});
  try {
    let value;
    switch (workerData.operation) {
      case 'select': value = await makeCheckpoint(db, workerData.data, {select: true}); break;
      case 'checkpoint': value = await makeCheckpoint(db, workerData.data); break;
      case 'scan': value = await checkWorkspace(db, workerData.data); break;
      case 'recovery': value = exportRecovery(db, workerData.data); break;
      case 'revision': value = revision(workerData.data); break;
      default: throw Error('Unknown analysis operation.');
    }
    parentPort.postMessage({value});
  } finally { db.close(); }
} catch (error) {
  parentPort.postMessage({error: error.message});
}

