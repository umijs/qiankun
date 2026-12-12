/**
 * Classic (non-ESM) sub app: exposes lifecycles on the global, the way UMD builds do.
 * Counters live in the closure — scripts are NOT re-executed on remount, so they let
 * tests assert qiankun's lifecycle caching behavior precisely.
 */
(function (global) {
  var bootstrapCount = 0;
  var mountCount = 0;
  var unmountCount = 0;
  var bootstrapContext;

  // pollute the sandboxed window; must never be visible from the main realm
  global.__CLASSIC_POLLUTION__ = 'from-sub-classic';

  if (global.__E2E_STORAGE_PROBE__) {
    var storageProbe = String(global.__E2E_STORAGE_PROBE__);
    localStorage.setItem('probe', storageProbe);
    localStorage.namedProbe = storageProbe + '-named';
    localStorage.deleteProbe = 'remove-me';
    var namedDescriptor = Object.getOwnPropertyDescriptor(localStorage, 'namedProbe');
    var deleteSucceeded = delete localStorage.deleteProbe;

    global.__E2E_STORAGE_RESULT__ = localStorage.getItem('probe');
    global.__E2E_STORAGE_NAMED_RESULT__ = localStorage.namedProbe;
    global.__E2E_STORAGE_META_RESULT__ = [
      'has:' + String('namedProbe' in localStorage),
      'keys:' + Object.keys(localStorage).sort().join(','),
      'descriptor:' + String(namedDescriptor && namedDescriptor.value),
      'length:' + String(localStorage.length),
      'indexed:' +
        Array.from({ length: localStorage.length }, function (_, index) {
          return localStorage.key(index);
        })
          .sort()
          .join(','),
      'deleted:' + String(deleteSucceeded && !('deleteProbe' in localStorage)),
    ].join('|');
  }

  global['sub-classic'] = {
    bootstrap: function (context) {
      bootstrapCount++;
      bootstrapContext = context;
      return Promise.resolve();
    },
    mount: function (props) {
      mountCount++;
      var root = (props && props.container ? props.container : document).querySelector('#classic-root');
      root.innerHTML =
        '<h1 data-testid="classic-title">classic mounted</h1>' +
        '<p data-testid="classic-counters">bootstrap:' +
        bootstrapCount +
        ',mount:' +
        mountCount +
        ',unmount:' +
        unmountCount +
        '</p>' +
        // read a main-realm global through the sandbox: must be visible inside it
        '<p data-testid="classic-main-global">' +
        String(global.__MAIN_GLOBAL__) +
        '</p>' +
        '<p data-testid="classic-extra-global">' +
        String(global.__E2E_CLASSIC_EXTRA__ ?? 'missing') +
        '</p>' +
        '<p data-testid="storage-plugin-result">' +
        String(global.__E2E_STORAGE_RESULT__ ?? 'missing') +
        '</p>' +
        '<p data-testid="storage-plugin-named-result">' +
        String(global.__E2E_STORAGE_NAMED_RESULT__ ?? 'missing') +
        '</p>' +
        '<p data-testid="storage-plugin-meta-result">' +
        String(global.__E2E_STORAGE_META_RESULT__ ?? 'missing') +
        '</p>';
      var probe = document.createElement('p');
      probe.dataset.testid = 'classic-bootstrap-context';
      probe.textContent = JSON.stringify({
        keys: Object.keys(bootstrapContext).sort(),
        name: bootstrapContext.name,
        entry: bootstrapContext.entry,
        frozen: Object.isFrozen(bootstrapContext),
      });
      root.appendChild(probe);

      if (props && props.listenerProbe) {
        var hits = props.listenerProbe;
        // H1: 4 distinct listeners on the same event type
        for (var i = 0; i < 4; i++) {
          (function (idx) {
            window.addEventListener('qiankun:e2e-multi', function () {
              hits.multi.push(idx);
            });
          })(i);
        }
        // H2a: once listener removed before firing without passing options
        var onceFn = function () {
          hits.onceRemoved += 1;
        };
        window.addEventListener('qiankun:e2e-once', onceFn, { once: true });
        window.removeEventListener('qiankun:e2e-once', onceFn);

        // H2b: passive listener removed without options, then re-added
        var passiveFn = function () {
          hits.passiveReadded += 1;
        };
        window.addEventListener('qiankun:e2e-passive', passiveFn, { passive: true });
        window.removeEventListener('qiankun:e2e-passive', passiveFn);
        window.addEventListener('qiankun:e2e-passive', passiveFn, { passive: true });

        // H2c: once listener with EventListenerObject ({ handleEvent })
        window.addEventListener(
          'qiankun:e2e-obj-once',
          {
            handleEvent: function () {
              hits.objOnce += 1;
            },
          },
          { once: true },
        );

        // H2d: AbortSignal cleanup then re-add of same listener
        var ac = new AbortController();
        var signalFn = function () {
          hits.signalReadded += 1;
        };
        window.addEventListener('qiankun:e2e-signal', signalFn, { signal: ac.signal });
        ac.abort();
        window.addEventListener('qiankun:e2e-signal', signalFn);
      }
      return Promise.resolve();
    },
    unmount: function () {
      unmountCount++;
      return Promise.resolve();
    },
  };
})(window);
