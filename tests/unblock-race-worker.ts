/**
 * One of several hubs pressing Reply & Unblock on one task at the same
 * moment, each on a connection of its own to one cuddy.db
 * (tests/chrome-unblock-reply.test.ts): it waits at the shared start line,
 * calls unblockTaskWithReply, and says whether it saved or why it was refused.
 */
import { parentPort, workerData } from "worker_threads";
import { openLedger } from "../src/core/db";
import { unblockTaskWithReply } from "../src/core/tasks";

const { dbPath, taskId, body, startLine } = workerData as { dbPath: string; taskId: string; body: string; startLine: SharedArrayBuffer };
const line = new Int32Array(startLine);
const db = openLedger(dbPath);
// Slot 1 counts the hubs at the line; slot 0 turns 1 when the test lets them all go at once.
Atomics.add(line, 1, 1);
Atomics.wait(line, 0, 0);
try {
  unblockTaskWithReply(taskId, { body }, { db });
  parentPort!.postMessage({ saved: true });
} catch (err) {
  parentPort!.postMessage({ saved: false, code: (err as { code?: string }).code ?? String(err) });
} finally {
  db.close();
}
