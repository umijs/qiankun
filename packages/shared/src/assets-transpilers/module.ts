/**
 * @author Kuitos
 * @since 2026-07-04
 * DOM-level entry of the ESM transpiler pipeline (RFC §9/§12):
 * `<script type="module">` elements are neutralized in place and their execution is taken over by
 * the Compartment module facade (document modules evaluated in order once the HTML stream ends;
 * dynamically appended modules evaluated immediately).
 */
import { type CompartmentModuleFacade } from '../esm-sandbox';
import { resolveUrl } from '../utils';
import { type ScriptTranspilerOpts } from './types';

const consumedImportMapType = 'qiankun-importmap';

// Unforgeable per-element record of module scripts taken over by qiankun:
// avoids leaking `data-esm` / `data-src` attributes into the live DOM and prevents
// spoofed `data-consumed="true"` attributes in raw HTML from bypassing sandboxing.
// Stored under Symbol.for on globalThis so independently bundled @qiankunjs/shared
// copies in the same realm (e.g. ESM + CJS dual-package builds) share the same set.
const consumedModuleScriptsSymbol = Symbol.for('qiankun.consumedModuleScripts');
const getConsumedModuleScripts = (): WeakSet<HTMLScriptElement> => {
  const registry = globalThis as Record<symbol, unknown>;
  let set = registry[consumedModuleScriptsSymbol] as WeakSet<HTMLScriptElement> | undefined;
  if (!set) {
    set = new WeakSet<HTMLScriptElement>();
    registry[consumedModuleScriptsSymbol] = set;
  }
  return set;
};
const consumedModuleScripts = getConsumedModuleScripts();
const inertDocuments = new WeakMap<Document, Document>();

export const isConsumedModuleScript = (script: HTMLScriptElement): boolean => consumedModuleScripts.has(script);

function getInertDocument(ownerDocument: Document): Document {
  let inertDoc = inertDocuments.get(ownerDocument);
  if (!inertDoc) {
    inertDoc = ownerDocument.implementation.createHTMLDocument('');
    inertDocuments.set(ownerDocument, inertDoc);
  }
  return inertDoc;
}

/**
 * Mark an external module script as `already started` in place before it enters the live DOM:
 * per HTML §4.12.1.1 (prepare the script element), connecting a `<script type="module" src="...">`
 * to a browsing-context-less Document sets `already started = true` (Step 9) and returns early
 * because scripting is disabled (Step 12) — before any network fetch, CSP check, SRI check, or
 * native event queueing. Adopting the exact same node back keeps its identity and real `src`
 * attribute while permanently preventing native browser execution.
 */
function neutralizeExternalModuleScript(script: HTMLScriptElement, entireUrl: string): void {
  const { ownerDocument } = script;
  const inertDoc = getInertDocument(ownerDocument);
  script.setAttribute('src', entireUrl);
  // Real browsers create a browsing-context-less Document (defaultView === null), where connecting
  // the script sets `already started = true` (Step 9) and returns before fetching (Step 12).
  // Guard against non-standard shims that attach a defaultView to createHTMLDocument() (note:
  // happy-dom ignores `defaultView === null` and still attempts to load scripts).
  /* v8 ignore else -- real browsers always return defaultView === null from createHTMLDocument */
  if (inertDoc.defaultView === null) {
    inertDoc.body.appendChild(script);
    ownerDocument.adoptNode(script);
  }
}

// mirror the classic remote-script credentials mapping (script.ts) so cross-origin module fetches
// preserve cookies for `crossorigin=use-credentials` sub apps (RFC §8)
const getCredentials = (crossOrigin: string | null): RequestInit['credentials'] | undefined => {
  switch (crossOrigin) {
    case 'anonymous':
      return 'same-origin';
    case 'use-credentials':
      return 'include';
    default:
      return undefined;
  }
};

export function transpileModuleScript(
  script: HTMLScriptElement,
  baseURI: string,
  compartment: CompartmentModuleFacade,
  opts: ScriptTranspilerOpts,
  signal?: AbortSignal,
): HTMLScriptElement {
  const { scriptTranspiledDeferred, dynamicScript } = opts;

  if (consumedModuleScripts.has(script)) {
    if (scriptTranspiledDeferred) {
      scriptTranspiledDeferred.resolve();
    }
    return script;
  }

  const srcAttribute = script.getAttribute('src');

  if (srcAttribute) {
    const entireUrl = resolveUrl(srcAttribute, baseURI);
    neutralizeExternalModuleScript(script, entireUrl);
    script.dataset.consumed = 'true';
    consumedModuleScripts.add(script);

    const dispatchModuleEvent = (type: 'load' | 'error') => {
      if (signal?.aborted) return;
      script.dispatchEvent(new Event(type));
    };
    const credentials = getCredentials(script.crossOrigin);
    const onLoad = () => dispatchModuleEvent('load');
    const onError = () => dispatchModuleEvent('error');

    if (dynamicScript) {
      void compartment
        .evaluateModuleScript({
          url: entireUrl,
          baseUrl: baseURI,
          credentials,
          onLoad,
          onError,
        })
        .catch((error: unknown) => {
          if (!signal?.aborted) {
            console.error(`[qiankun] dynamic ESM module script ${entireUrl} failed to execute`, error);
          }
        });
    } else {
      compartment.registerDocumentModule({
        url: entireUrl,
        baseUrl: baseURI,
        isEntry: script.hasAttribute('entry'),
        credentials,
        onLoad,
        onError,
      });
    }

    // module scripts never join the classic defer script chain, they are implicitly deferred
    scriptTranspiledDeferred?.resolve();
    return script;
  }

  const code = script.textContent;
  if (code) {
    // Clear inline code completely (rather than leaving a comment) so the live `<script type="module">`
    // exits at HTML §4.12.1.1 Step 5 without triggering inline CSP checks under strict policies.
    script.textContent = '';
    script.dataset.consumed = 'true';
    consumedModuleScripts.add(script);

    const credentials = getCredentials(script.crossOrigin);
    if (dynamicScript) {
      void compartment
        .evaluateModuleScript({
          code,
          baseUrl: baseURI,
          credentials,
          // Per HTML spec, inline module scripts never fire 'load', but do fire 'error' when
          // parsing or fetching/linking static imports fails.
          onError: () => {
            if (!signal?.aborted) {
              script.dispatchEvent(new Event('error'));
            }
          },
        })
        .catch((error: unknown) => {
          if (!signal?.aborted) {
            console.error('[qiankun] dynamic inline ESM module script failed to execute', error);
          }
        });
    } else {
      compartment.registerDocumentModule({
        code,
        baseUrl: baseURI,
        credentials,
      });
    }

    scriptTranspiledDeferred?.resolve();
    return script;
  }

  // first walk pass of an inline module host: the text arrives with a later pass, nothing to do yet
  return script;
}

export function consumeImportMapScript(
  script: HTMLScriptElement,
  baseURI: string,
  compartment: CompartmentModuleFacade,
): HTMLScriptElement {
  // idempotent: writable-dom re-transforms inline hosts, so a re-visit must not re-parse the leftover
  // comment (which would throw a spurious '[qiankun] failed to parse the import map')
  if (script.dataset.consumed === 'true') {
    return script;
  }

  const mapText = script.text;
  if (mapText.trim()) {
    // qiankun parses the sub app import map itself, it must never reach the host document (RFC §5)
    compartment.registerImportMap(mapText, baseURI);
    script.textContent = '/* qiankun: importmap consumed */';
    script.dataset.consumed = 'true';
  }

  // neutralize the type so the browser never merges this map into the document import map
  script.type = consumedImportMapType;
  return script;
}

export const isImportMapScriptType = (type: string): boolean =>
  type.toLowerCase() === 'importmap' || type === consumedImportMapType;
