import { bumpCounter, liveCounter } from './cycle-a.js';

export function pingB() {
  return `B(live=${liveCounter})`;
}

export function readBLabel() {
  bumpCounter();
  return `B-saw-${liveCounter}`;
}
