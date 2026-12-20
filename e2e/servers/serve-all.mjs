/**
 * Starts every e2e fixture static server inside a single Node process so Playwright only spawns
 * and health-checks one webServer instead of seven sequentially.
 *
 * Usage: node servers/serve-all.mjs <dir:port> [<dir:port> ...]
 */
import { startServer } from './serve.mjs';

const specs = process.argv.slice(2);
if (specs.length === 0) {
  console.error('Usage: node servers/serve-all.mjs <dir:port> ...');
  process.exit(1);
}

const entries = specs.map((spec) => {
  const splitIndex = spec.lastIndexOf(':');
  if (splitIndex === -1) {
    throw new Error(`Invalid server spec "${spec}", expected "<dir>:<port>"`);
  }
  return [spec.slice(0, splitIndex), spec.slice(splitIndex + 1)];
});

// Start all sub-app servers before binding the primary server Playwright polls for readiness,
// guaranteeing every port is already listening when the readiness check succeeds.
const [primary, ...others] = entries;
await Promise.all(others.map(([dir, port]) => startServer(dir, port)));
await startServer(primary[0], primary[1]);
