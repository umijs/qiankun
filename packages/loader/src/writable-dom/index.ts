/**
 * Forked from https://github.com/marko-js/writable-dom (src/index.ts, synced to v1.0.7 / aafd238f).
 *
 * Keep this file in sync with upstream: every qiankun-specific deviation is marked with a
 * `[qiankun]` comment so periodic syncs can re-apply them mechanically. The deviations are:
 * - the `assetTransformer` parameter: transforms every element in place right before insertion
 *   (enforced by assertInPlaceTransform), including inline script/style text via a grafted host.
 *   The callback is the walk's only integration seam — callers hang their own bookkeeping
 *   (e.g. marking nodes) on it, this file stays free of downstream knowledge
 * - `isSyncScript` + `clone.async = false`: preserve document order for non-blocking external
 *   scripts (see https://github.com/marko-js/writable-dom/issues/7)
 * - preload hints read the raw attributes (getAttribute) instead of the resolved properties, so
 *   the transformer can resolve them against the app entry rather than the host document
 * - an href-less stylesheet link is inert and must not block the walk
 */
enum NodeType {
  ELEMENT_NODE = 1,
  TEXT_NODE = 3,
}

type Writable = {
  write(html: string): void;
  abort(err: Error): void;
  close(): Promise<void>;
};

// [qiankun] the transformer contract: transpile the node IN PLACE and return the same reference
type AssetTransformer = <T extends Node>(clone: T) => T;

const createHTMLDocument = () => document.implementation.createHTMLDocument('');
let createDocument = (target: ParentNode, nextSibling: ChildNode | null): Document => {
  const testDoc = createHTMLDocument();
  testDoc.write('<script>');
  /**
   * Safari and potentially other browsers strip script tags from detached documents.
   * If that's the case we'll fallback to an iframe implementation.
   */
  createDocument = testDoc.scripts.length
    ? createHTMLDocument
    : // eslint-disable-next-line @typescript-eslint/no-shadow
      (target, nextSibling) => {
        const frame = document.createElement('iframe');
        frame.src = '';
        frame.style.display = 'none';
        target.insertBefore(frame, nextSibling);
        const doc = frame.contentDocument!;
        const { close } = doc;
        doc.close = () => {
          target.removeChild(frame);
          close.call(doc);
        };

        return doc;
      };

  return createDocument(target, nextSibling);
};

function writableDOM(
  this: unknown,
  target: ParentNode,
  previousSibling?: ChildNode | null,
  // [qiankun] extra parameter, threaded through the new-call branch below
  assetTransformer?: AssetTransformer,
): Writable | WritableStream<string> {
  if (this instanceof writableDOM) {
    return new WritableStream(writableDOM(target, previousSibling, assetTransformer));
  }

  const nextSibling = previousSibling ? previousSibling.nextSibling : null;
  const owner = target.ownerDocument!;
  const doc = createDocument(target, nextSibling);
  // Seed the streaming parse root with a body and template. Besides keeping parsed
  // nodes detached, the browser parser can place entry fragments that omit an
  // explicit <body> into this template without TagTransformStream buffering to EOF.
  doc.write('<!DOCTYPE html><body><template>');
  const root = (doc.body.firstChild as HTMLTemplateElement).content;
  const walker = doc.createTreeWalker(root);
  const targetNodes = new WeakMap<Node, Node>([[root, target]]);
  const targetFragments = new WeakMap<ParentNode, DocumentFragment>();
  let appendedTargets = new Set<ParentNode>();
  let scanNode: Node | null = null;
  let resolve: void | (() => void);
  let isBlocked = false;
  let endsInTag = false;
  // [qiankun] ensure doc.close() runs at most once (and removes any fallback iframe)
  let docClosed = false;
  const closeDoc = () => {
    if (docClosed) return;
    docClosed = true;
    doc.close();
  };

  return {
    write(chunk: string) {
      endsInTag = chunk.endsWith('>');
      doc.write(chunk);
      walk();
    },
    abort() {
      if (isBlocked) {
        const blockingNode = targetNodes.get(walker.currentNode) as HTMLElement | undefined;
        if (blockingNode) {
          // [qiankun] disarm handlers so the walk closure cannot stay pinned on detached nodes
          blockingNode.onload = blockingNode.onerror = null;
          blockingNode.remove();
        }
      }
      // [qiankun] close the detached parser document / fallback iframe on abort
      closeDoc();
    },
    close() {
      return new Promise((_) => {
        resolve = _;
        if (!isBlocked) walk();
      });
    },
  };

  // [qiankun] inline script/style text runs through the transformer before it reaches the live
  // host (sandbox-wrapping inline scripts, @scope-wrapping inline styles): graft the text onto a
  // detached copy of the host — transformers read the host's attributes (e.g. the script type) —
  // transform in place, then take the resulting text back
  function transformInlineText(host: Element, text: Text): Text {
    if (typeof assetTransformer !== 'function') return text;
    const graftedHost = owner.importNode(host, false);
    graftedHost.appendChild(text);
    assertInPlaceTransform(graftedHost, assetTransformer(graftedHost));
    // A transformer may intentionally remove all text. Async transformers must retain
    // a Text node and update its data after this node moves into the live host.
    return (graftedHost.firstChild as Text | null) ?? owner.createTextNode('');
  }

  function walk(): void {
    // Reused as scratch once the walk is past its start.
    let startNode = walker.currentNode;
    let node: Node | null;
    if (isBlocked) {
      // If we are blocked, we walk ahead and preload
      // any assets we can ahead of the last checked node.
      if (scanNode) walker.currentNode = scanNode;

      while ((node = walker.nextNode())) {
        const link = getPreloadLink((scanNode = node), owner);
        if (link) {
          // [qiankun] preload hints must match what the transpiler pipeline will actually fetch
          if (typeof assetTransformer === 'function') {
            assertInPlaceTransform(link, assetTransformer(link));
          }
          // [qiankun] clear preload handlers on settlement so the walk closure is not pinned
          link.onload = link.onerror = () => {
            link.onload = link.onerror = null;
            if (link.parentNode) link.parentNode.removeChild(link);
          };
          target.insertBefore(link, nextSibling);
        }
      }

      walker.currentNode = startNode;
    } else {
      if (
        startNode.nodeType === NodeType.TEXT_NODE &&
        // [qiankun] inline script/style text is held until complete and transformed once;
        // never overwrite transformed text (e.g. @scope / sandbox wrapper) with raw source.
        !isInlineScriptOrStyleTag(startNode.parentNode!) &&
        (node = targetNodes.get(startNode) ?? null) &&
        (node as Text).data !== (startNode as Text).data
      ) {
        // Text the last walk ended on may have grown since.
        (node as Text).data = (startNode as Text).data;
      }

      while ((node = walker.nextNode())) {
        const parentNode = node.parentNode!;
        // An inline script or style's children are held until it is complete:
        // once the stream closes, the chunk ends in a tag its last text did not
        // take (eg not `//</div>`), or the parser has added anything after it,
        // other than the table a foster parented ancestor was moved in front
        // of. Until then the walker parks on its element, so the next walk
        // visits them again. In SVG, its children can include comments.
        if (!resolve && isInlineScriptOrStyleTag(parentNode)) {
          walker.currentNode = startNode = parentNode.lastChild!;
          if (
            !(endsInTag && startNode.nodeType === NodeType.TEXT_NODE && !(startNode as Text).data.endsWith('>')) &&
            (!walker.nextNode() || (walker.currentNode as Element).tagName === 'TABLE')
          ) {
            walker.currentNode = parentNode;
            break;
          }
          walker.currentNode = node;
        }

        const cloneParent = targetNodes.get(parentNode) as ParentNode;
        let clone: Node = owner.importNode(node, false);
        let insertParent: ParentNode = cloneParent;
        // [qiankun] inline text landing in a script/style host is transformed once complete
        if (node.nodeType === NodeType.TEXT_NODE && isInlineScriptOrStyleTag(parentNode)) {
          clone = transformInlineText(cloneParent as Element, clone as Text);
        }
        targetNodes.set(node, clone);

        if (cloneParent.isConnected) {
          appendedTargets.add(cloneParent);
          (insertParent = targetFragments.get(cloneParent)!) ||
            targetFragments.set(cloneParent, (insertParent = owner.createDocumentFragment()));
        }

        if (isBlocking(clone)) {
          isBlocked = true;
          // eslint-disable-next-line @typescript-eslint/no-loop-func
          clone.onload = clone.onerror = () => {
            // [qiankun] clear handlers before resuming so settled assets do not pin the walk closure & detached doc
            clone.onload = clone.onerror = null;
            isBlocked = false;
            // Continue the normal content injecting walk.
            if (clone.parentNode) walk();
          };
        }

        if (node.nodeType === NodeType.ELEMENT_NODE) {
          // [qiankun] document.importNode resets the `async` attribute to true, set it back
          // manually to preserve document execution order for non-blocking external scripts.
          // see https://github.com/marko-js/writable-dom/issues/7
          if (isSyncScript(clone)) {
            clone.async = false;
          }

          // [qiankun] transpile the node in place right before insertion. The blocking bookkeeping
          // above stays wired to it; a transformer that also listens for load/error (e.g. the
          // entry bookkeeping in loadEntry) chains the previously wired handler after its own
          // logic, which keeps the entry deferred settling before the walk resumes.
          if (typeof assetTransformer === 'function') {
            assertInPlaceTransform(clone, assetTransformer(clone));
          }
        }

        insertParent.appendChild(clone);
        if (isBlocked) break;
      }

      for (const targetNode of appendedTargets) {
        targetNode.insertBefore(targetFragments.get(targetNode)!, targetNode === target ? nextSibling : null);
      }

      appendedTargets = new Set();

      if (isBlocked) {
        walk();
      } else if (resolve) {
        // [qiankun] close the detached parser document / fallback iframe once streaming completes
        closeDoc();
        // Some blocking content could have prevented load.
        resolve();
      }
    }
  }
}

export default writableDOM as {
  new (
    target: ParentNode,
    previousSibling?: ChildNode | null,
    assetTransformer?: AssetTransformer,
  ): WritableStream<string>;
  (target: ParentNode, previousSibling?: ChildNode | null, assetTransformer?: AssetTransformer): Writable;
};

/**
 * [qiankun] The asset transformer contract: transpile the node IN PLACE and return the very same
 * reference. The walk wires its blocking bookkeeping before the transform runs — swapping the node
 * would orphan those handlers (and any the app attached itself) and leave the walk blocked
 * forever, so a violation fails loudly here instead.
 */
function assertInPlaceTransform(original: Node, transformed: Node): void {
  if (transformed !== original) {
    throw new Error(
      `[qiankun] the asset transformer must transpile <${original.nodeName.toLowerCase()}> in place, but returned a different node`,
    );
  }
}

function isBlocking(node: any): node is HTMLElement {
  return (
    node.nodeType === NodeType.ELEMENT_NODE &&
    (node.blocking === 'render' ||
      (node.tagName === 'SCRIPT' &&
        node.src &&
        // [qiankun] HTML §4.12.1.1 matches "module" ASCII case-insensitively
        !(
          node.noModule ||
          node.type?.toLowerCase() === 'module' ||
          node.hasAttribute('async') ||
          node.hasAttribute('defer')
        )) ||
      (node.tagName === 'LINK' &&
        node.rel === 'stylesheet' &&
        // [qiankun] an href-less stylesheet link is inert and must not block the walk
        !!node.href &&
        (!node.media || matchMedia(node.media).matches)))
  );
}

// [qiankun] see the async note in the walk above
function isSyncScript(node: any): node is HTMLScriptElement {
  return (
    node.tagName === 'SCRIPT' &&
    !!node.src &&
    !(node.noModule || node.type?.toLowerCase() === 'module' || node.hasAttribute('async'))
  );
}

function getPreloadLink(node: any, owner: Document) {
  let link: HTMLLinkElement | undefined;
  if (node.nodeType === NodeType.ELEMENT_NODE) {
    switch (node.tagName) {
      case 'SCRIPT':
        if (node.src && !node.noModule) {
          link = owner.createElement('link');
          // [qiankun] raw attribute so the transformer can resolve it against the app entry
          link.href = node.getAttribute('src');
          if (node.getAttribute('type')?.toLowerCase() === 'module') {
            link.rel = 'modulepreload';
          } else {
            link.rel = 'preload';
            link.as = 'script';
          }
        }
        break;
      case 'LINK':
        if (node.rel === 'stylesheet' && (!node.media || matchMedia(node.media).matches)) {
          link = owner.createElement('link');
          // [qiankun] raw attribute so the transformer can resolve it against the app entry
          link.href = node.getAttribute('href');
          link.rel = 'preload';
          link.as = 'style';
        }
        break;
      case 'IMG':
        // [qiankun] skip sourceless <img> (e.g. lazy data-src) to avoid broken preload requests
        if (node.srcset || node.getAttribute('src')) {
          link = owner.createElement('link');
          link.rel = 'preload';
          link.as = 'image';
          if (node.srcset) {
            link.imageSrcset = node.srcset;
            link.imageSizes = node.sizes;
          } else {
            // [qiankun] raw attribute so the transformer can resolve it against the app entry
            link.href = node.getAttribute('src');
          }
        }
        break;
    }

    if (link) {
      if (node.integrity) {
        link.integrity = node.integrity;
      }

      if (node.crossOrigin) {
        link.crossOrigin = node.crossOrigin;
      }
    }
  }

  return link;
}

function isInlineScriptOrStyleTag(node: ParentNode): node is HTMLScriptElement | HTMLStyleElement {
  return (
    (node as Element).localName === 'style' ||
    ((node as Element).localName === 'script' && !(node as HTMLScriptElement).src)
  );
}
