import { pingB, readBLabel } from './cycle-b.js';

export let liveCounter = 1;

export function bumpCounter() {
  liveCounter += 1;
  return liveCounter;
}

export function pingA() {
  return `A->${pingB()}`;
}

export function readMutual() {
  return `${readBLabel()}:${liveCounter}`;
}
