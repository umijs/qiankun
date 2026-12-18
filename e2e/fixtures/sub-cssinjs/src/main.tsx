/**
 * Real CSS-in-JS micro app using `styled-components` (production CSSOMTag) and `@emotion/css`
 * (speedy CSSOM sheet). Both libraries keep module-level sheet caches across warm remounts,
 * exercising CSSOM rule replay, cached sheet forwarding (`insertRule` / `deleteRule` / `cssRules`),
 * `@keyframes` + `@scope` style isolation, and early container clearing.
 */
import { css as emotionCss, keyframes as emotionKeyframes } from '@emotion/css';
import { useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import styled, { createGlobalStyle, keyframes as scKeyframes } from 'styled-components';

const scPulse = scKeyframes`
  from {
    opacity: 0.4;
  }
  to {
    opacity: 1;
  }
`;

const StyledCard = styled.div<{ $accent: 'initial' | 'remount' }>`
  color: rgb(10, 20, 30);
  background-color: ${(props) => (props.$accent === 'remount' ? 'rgb(40, 50, 60)' : 'rgb(220, 230, 240)')};
  animation: ${scPulse} 10s paused both;
`;

// Mounted only after clicking the dynamic button (post-remount) so its CSS rule is first inserted through a retained sheet.
const StyledLazyBadge = styled.span`
  display: inline-block;
  border-top: 2px solid rgb(70, 80, 90);
`;

// createGlobalStyle calls styled-components' CSSOMTag.deleteRules / insertRules when toggled or updated.
const GlobalAccent = createGlobalStyle<{ $color: string }>`
  .cssinjs-global-probe {
    border-bottom: 3px solid ${(props) => props.$color};
  }
`;

const emotionPulse = emotionKeyframes`
  from {
    opacity: 0.5;
  }
  to {
    opacity: 1;
  }
`;

let emotionInitialClass: string | undefined;
let emotionDynamicClass: string | undefined;

function getEmotionInitialClass(): string {
  emotionInitialClass ??= emotionCss`
    color: rgb(25, 95, 165);
    animation: ${emotionPulse} 10s paused both;
  `;
  return emotionInitialClass;
}

function getEmotionDynamicClass(): string {
  emotionDynamicClass ??= emotionCss`
    background-color: rgb(110, 45, 155);
  `;
  return emotionDynamicClass;
}

function App({ mountCount }: { mountCount: number }) {
  const [dynamicEnabled, setDynamicEnabled] = useState(false);
  const [globalEnabled, setGlobalEnabled] = useState(true);
  const [globalColor, setGlobalColor] = useState('rgb(180, 60, 40)');

  const emotionClass = `${getEmotionInitialClass()}${dynamicEnabled ? ` ${getEmotionDynamicClass()}` : ''}`;

  return (
    <div>
      {globalEnabled && <GlobalAccent $color={globalColor} />}
      <p data-testid="cssinjs-mount-count">mount:{mountCount}</p>
      <StyledCard data-testid="sc-card" $accent={dynamicEnabled ? 'remount' : 'initial'}>
        styled-components card
      </StyledCard>
      {dynamicEnabled && <StyledLazyBadge data-testid="sc-lazy-badge">styled-components lazy badge</StyledLazyBadge>}
      <p className="cssinjs-global-probe" data-testid="sc-global-probe">
        styled-components global probe
      </p>
      <div className={emotionClass} data-testid="emotion-card">
        emotion card
      </div>
      <button type="button" data-testid="enable-dynamic" onClick={() => setDynamicEnabled(true)}>
        enable dynamic
      </button>
      <button type="button" data-testid="toggle-global" onClick={() => setGlobalEnabled((prev) => !prev)}>
        toggle global
      </button>
      <button type="button" data-testid="update-global-color" onClick={() => setGlobalColor('rgb(20, 140, 80)')}>
        update global color
      </button>
    </div>
  );
}

let root: Root | undefined;
let mountCount = 0;

const lifecycles = {
  bootstrap(): Promise<void> {
    return Promise.resolve();
  },
  mount(props: { container?: Element } = {}): Promise<void> {
    mountCount += 1;
    const mountNode = props.container?.querySelector('#cssinjs-root') ?? document.getElementById('cssinjs-root');
    if (!mountNode) throw new Error('#cssinjs-root not found');
    root = createRoot(mountNode);
    root.render(<App mountCount={mountCount} />);
    return Promise.resolve();
  },
  unmount(): Promise<void> {
    root?.unmount();
    root = undefined;
    return Promise.resolve();
  },
};

// Must stay the last global write of the entry script: the sandbox reports it as the app's export.
(window as unknown as Record<string, unknown>)['sub-cssinjs'] = lifecycles;
