import { once } from 'node:events';

/*
 * Stops the in-memory MongoDB. `mongo.stop()` alone asks mongod to shut down cleanly and waits for the
 * process to end; mongod 8.2 on Windows finishes in 60 ms but only exits about 130 s later, which made
 * test files time out. The data is thrown away anyway, so the test's own mongod is killed first.
 */
export async function stopMongo(mongo) {
  for (const server of mongo.servers) {
    const child = server.instanceInfo?.instance?.mongodProcess;
    if (!child || child.exitCode !== null || child.signalCode !== null) continue;
    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    await exited;
  }
  await mongo.stop();
}
