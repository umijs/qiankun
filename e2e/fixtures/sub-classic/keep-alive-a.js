(function (global) {
  var state = {
    intervalTicks: 0,
    windowPings: 0,
    docPings: 0,
    pauseHooks: 0,
    resumeHooks: 0,
    resizeZeroEvents: 0,
    resizeEvents: [],
    iframeLoads: 0,
  };
  // Expose observable metrics on real documentElement dataset / main-realm accessor for Playwright assertions
  var publish = function () {
    document.documentElement.setAttribute('data-ka-a-metrics', JSON.stringify(state));
  };

  var resizeObserver = null;
  var portalEl = null;

  global['sub-keep-alive-a'] = {
    bootstrap: function () {
      return Promise.resolve();
    },
    mount: function (props) {
      var container = props.container;
      var root = container.querySelector('#keep-alive-a-root');
      if (!root) throw new Error('missing #keep-alive-a-root');

      // Pre-disable the optional theme stylesheet before any pause so resume must keep it disabled.
      var disabledTheme = container.querySelector('#ka-a-disabled-theme');
      if (disabledTheme && disabledTheme.sheet) {
        disabledTheme.sheet.disabled = true;
      }

      root.innerHTML =
        '<div data-testid="ka-a-box" style="width: 480px; height: 260px;">' +
        '<h3 data-testid="ka-a-title" class="ka-shared-probe">KeepAlive A</h3>' +
        '<p data-testid="ka-a-theme" class="ka-theme-probe">Theme Probe</p>' +
        '<input data-testid="ka-a-input" type="text" value="" />' +
        '<div data-testid="ka-a-scroller" style="height: 120px; width: 300px; overflow: auto;">' +
        '<div style="height: 1200px;">Tall scrollable list in A</div>' +
        '</div>' +
        '<iframe data-testid="ka-a-iframe" srcdoc="<!doctype html><p>inner-iframe</p>" style="width: 200px; height: 60px;"></iframe>' +
        '</div>';

      var iframe = root.querySelector('[data-testid="ka-a-iframe"]');
      if (iframe) {
        iframe.addEventListener('load', function () {
          state.iframeLoads += 1;
          publish();
        });
      }

      var box = root.querySelector('[data-testid="ka-a-box"]');
      if (box && typeof ResizeObserver === 'function') {
        resizeObserver = new ResizeObserver(function (entries) {
          for (var i = 0; i < entries.length; i++) {
            var rect = entries[i].contentRect;
            state.resizeEvents.push({ width: Math.round(rect.width), height: Math.round(rect.height) });
            if (rect.width === 0 && rect.height === 0) {
              state.resizeZeroEvents += 1;
            }
          }
          publish();
        });
        resizeObserver.observe(box);
      }

      // Create a body-mounted portal tagged with data-qk-portal="sub-keep-alive-a"
      // Use ownerDocument.body (real document.body) directly to simulate AntD/Element portals
      var realBody = container.ownerDocument.body;
      portalEl = container.ownerDocument.createElement('div');
      portalEl.setAttribute('data-qk-portal', 'sub-keep-alive-a');
      portalEl.setAttribute('data-testid', 'ka-a-portal');
      portalEl.textContent = 'Portal A';
      realBody.appendChild(portalEl);

      // Register side effects through the sandboxed window & document
      global.setInterval(function () {
        state.intervalTicks += 1;
        publish();
      }, 25);

      global.addEventListener('ka-window-ping', function () {
        state.windowPings += 1;
        publish();
      });

      global.document.addEventListener('ka-doc-ping', function () {
        state.docPings += 1;
        publish();
      });

      // Expose a helper so tests can dynamically append a stylesheet through sandboxed document.head during pause
      global.__KA_A_INJECT_STYLE__ = function () {
        var style = global.document.createElement('style');
        style.id = 'ka-a-dynamic-paused-style';
        style.textContent = '.ka-dynamic-probe { color: rgb(128, 0, 128) !important; }';
        global.document.head.appendChild(style);
      };
      // Expose the helper onto main documentElement dataset callback registry via window property on container
      container.__injectPausedStyle = global.__KA_A_INJECT_STYLE__;

      publish();
      return Promise.resolve();
    },
    pause: function () {
      state.pauseHooks += 1;
      publish();
      return Promise.resolve();
    },
    resume: function () {
      state.resumeHooks += 1;
      publish();
      return Promise.resolve();
    },
    unmount: function (props) {
      if (resizeObserver) {
        resizeObserver.disconnect();
        resizeObserver = null;
      }
      if (portalEl && portalEl.parentNode) {
        portalEl.parentNode.removeChild(portalEl);
        portalEl = null;
      }
      var root = props.container.querySelector('#keep-alive-a-root');
      if (root) root.innerHTML = '';
      publish();
      return Promise.resolve();
    },
  };
})(window);
