(function (global) {
  global['sub-keep-alive-b'] = {
    bootstrap: function () {
      return Promise.resolve();
    },
    mount: function (props) {
      var root = props.container.querySelector('#keep-alive-b-root');
      if (!root) throw new Error('missing #keep-alive-b-root');
      root.innerHTML =
        '<div data-testid="ka-b-box">' +
        '<h3 data-testid="ka-b-shared-probe" class="ka-shared-probe">KeepAlive B Shared Probe</h3>' +
        '<p data-testid="ka-b-dynamic-probe" class="ka-dynamic-probe">KeepAlive B Dynamic Probe</p>' +
        '</div>';
      return Promise.resolve();
    },
    unmount: function (props) {
      var root = props.container.querySelector('#keep-alive-b-root');
      if (root) root.innerHTML = '';
      return Promise.resolve();
    },
  };
})(window);
