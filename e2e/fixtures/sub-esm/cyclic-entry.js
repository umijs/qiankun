import { bumpCounter, liveCounter, pingA, readMutual } from './modules/cycle-a.js';

window.__CYCLIC_ESM_POLLUTION__ = 'sandbox-cyclic-only';

export async function bootstrap() {}

export async function mount(props) {
  const mutual = readMutual();
  const dynamicCycleA = await import('./modules/cycle-a.js');
  const beforeDynamicBump = liveCounter;
  dynamicCycleA.bumpCounter();
  const afterDynamicBump = liveCounter;
  const singletonMatch = dynamicCycleA.bumpCounter === bumpCounter && afterDynamicBump === beforeDynamicBump + 1;

  const root = (props?.container ?? document).querySelector('#esm-cyclic-root');
  root.innerHTML = [
    `<p data-testid="esm-cyclic-mutual">${mutual}</p>`,
    `<p data-testid="esm-cyclic-ping">${pingA()}</p>`,
    `<p data-testid="esm-cyclic-singleton">${String(singletonMatch)}:${afterDynamicBump}</p>`,
  ].join('');
}

export async function unmount(props) {
  const root = (props?.container ?? document).querySelector('#esm-cyclic-root');
  if (root) root.innerHTML = '';
}
