# 微应用生命周期与 props

[`loadMicroApp`](/zh-CN/api/load-micro-app) 涉及两项公开契约：微应用需要导出生命周期函数，主应用则会获得用于控制实例的 `MicroApp` 句柄。明确双方职责后，才能保证微应用的挂载、更新、卸载和重新挂载行为稳定可靠。

导出解析与钩子顺序等实现细节见[生命周期解析原理](/zh-CN/internals/lifecycle-resolution)。

## 微应用契约

每个微应用都必须导出 `bootstrap`、`mount` 和 `unmount`，也可以选择导出 `update`：

```ts
import type { BootstrapContext } from 'qiankun';

type HostProps = {
  accountId: string;
};

type MountProps = HostProps & { container: HTMLElement };

export async function bootstrap(context: BootstrapContext) {
  // context 仅含当前应用的 name 和 entry，不含业务 props 或 container。
  // 在此执行与挂载位置、用户状态无关的初始化。
}

export async function mount(props: MountProps) {
  // 在 props.container 内创建并渲染界面。
}

export async function update(props: HostProps) {
  // 不重新挂载，直接应用主应用传来的变更。
}

export async function unmount(props: MountProps) {
  // 销毁 mount 创建的界面并释放资源。
}
```

原生 ESM 应用既可以使用上述具名导出，也可以默认导出生命周期对象。Classic 构建则通过打包工具提供同样的对象。具体配置参见 [Vite](/zh-CN/cookbook/prepare-a-vite-app) 和 [Webpack](/zh-CN/cookbook/prepare-a-webpack-app) 接入指南。

## 主应用通过句柄控制实例

`loadMicroApp` 会立即返回句柄，并异步执行首次挂载。主应用应保存该句柄，用于获取状态、更新实例和执行清理：

```ts
const microApp = loadMicroApp({
  name: 'account-app',
  entry: 'https://accounts.example.com/',
  container,
  props: { accountId: '42' },
});

await microApp.mountPromise;

if (microApp.update) {
  await microApp.update({ accountId: '84' });
}

await microApp.unmount();

// 需要时，可以再次挂载同一个句柄。
await microApp.mount();
```

只有微应用导出 `update` 后，句柄才会提供 `update` 方法。如果微应用不支持直接更新，应先将其卸载，再创建或挂载符合当前状态的实例。

## bootstrap 的初始化上下文

`bootstrap` 用于执行不依赖挂载位置和业务状态的初始化。用户、路由、主题等可变数据应在 `mount` 或 `update` 中读取。

框架根节点、路由实例和视图状态应在 `mount` 中创建，并在 `unmount` 中销毁。

`bootstrap` 只接收 `BootstrapContext`，即只读的 `{ name, entry }`。qiankun 会单独构造并冻结该对象，不传入业务 props、容器或 single-spa 的挂载能力。

## props、容器与主应用钩子

主应用提供的 `props` 会传入微应用的 `mount`、`unmount` 和可选的 `update`。调用 `mount` 和 `unmount` 时，qiankun 还会提供 `props.container`，即当前实例所使用的 `HTMLElement`。

渲染和 DOM 查询都应限定在该容器内。不要通过页面级全局选择器挂载，否则会破坏多实例能力，并使微应用依赖主应用的文档结构。容器仅归当前实例使用；微应用卸载后必须停止访问该容器，即使主应用后续会复用此节点。

`props` 还可用于显式传递回调、共享服务和主应用状态。需要建立持续通信机制时，参见[应用间共享状态与通信](/zh-CN/cookbook/communicate-between-apps)。

主应用生命周期钩子（`beforeLoad`、`beforeMount`、`afterMount`、`beforeUnmount`、`afterUnmount`）用于观察微应用的状态变化。主应用需要记录日志、展示加载状态或执行策略检查时，可以使用这些钩子，详见[生命周期钩子（`LifeCycles`）](/zh-CN/api/lifecycles)。渲染与清理逻辑仍应由微应用自身的生命周期负责。

## 运行时标记

微应用在 qiankun 中运行时，qiankun 会在**该微应用自己沙箱内的 `window`** 上注入两个运行时标记，不会写入主应用的全局 `window`（仅在关闭沙箱 `sandbox: false` 时才会写入全局 `window`）：

- `window.__POWERED_BY_QIANKUN__`：值为 `true`，用于区分微应用是由 qiankun 加载还是独立运行（独立运行时自行渲染，嵌入时交由 `mount` 渲染）。
- `window.__INJECTED_PUBLIC_PATH_BY_QIANKUN__`：值为入口 URL 的源与目录，Webpack 微应用通常在入口顶部将其赋给 `__webpack_public_path__`，确保异步分块从微应用自身的源加载。

微应用只需在自身运行上下文中读取这两个标记，不应手动修改；类型定义见[类型参考](/zh-CN/api/types#window-扩展)。

## 挂载、卸载与重新挂载

- `bootstrap` 在每次加载微应用代码后、首次挂载前执行一次；复用已加载的实例时不再重复执行，缓存回收后重新加载则会再次执行；
- `mount` 创建可见的应用，并且可能执行多次；
- `unmount` 必须清理由 `mount` 创建的所有可见内容和副作用；
- `update`（如果已导出）将主应用提供的新 props 应用于已挂载实例。

重新挂载时，qiankun 会重建入口 DOM 并再次调用 `mount`。命中实例缓存时，入口脚本和模块顶层代码不会再次执行；缓存回收后重新加载则会再次执行入口和 `bootstrap`。因此，应在 `mount` 中创建可销毁的框架根节点和视图状态，并在 `unmount` 中将其销毁，不要依赖顶层代码的执行次数。缓存策略见[运行多个微应用实例](/zh-CN/cookbook/run-multiple-instances)。

## 清理是双方共同的责任

微应用的 `unmount` 执行完成后，qiankun 会停用沙箱并清空实例容器。微应用仍须清理由自身创建、且不属于容器 DOM 树的资源，包括：

- 框架根节点和 Portal；
- 主应用状态仓库或事件总线的订阅；
- 尚未结束的请求、Worker、Observer 和其他外部资源；
- 被主应用回调或服务保留的引用。

必须处理 `unmount()` 返回的 Promise。如果当前流程允许等待，应在卸载完成后再移除容器；如果框架的清理回调无法等待异步操作，就先调用 `unmount()` 并给它的 Promise 挂上 `catch`，然后再释放句柄引用。生命周期实现应支持反复挂载和卸载，且不得产生重复监听或残留界面。

卸载后已加载的实例会保留，供同名应用复用；需要释放时调用 `unload()`。销毁会撤销隔离膜，因此微应用还应在 `unmount` 中清理尚未执行的定时器和异步回调。详见 [loadMicroApp](/zh-CN/api/load-micro-app#unload)。

如果需要根据 URL 自动激活微应用，可以使用 [`registerMicroApps`](/zh-CN/api/register-micro-apps)。此方式采用相同的微应用契约，但由路由决定挂载和卸载时机。

## 继续阅读

- [loadMicroApp](/zh-CN/api/load-micro-app)：完整的句柄与 Promise 参考。
- [加载一个微应用实例](/zh-CN/concepts/architecture)：微应用的整体运行模型。
- [运行多个微应用实例](/zh-CN/cookbook/run-multiple-instances)：容器与实例模式。
- [生命周期解析原理](/zh-CN/internals/lifecycle-resolution)：供维护者阅读的导出发现与钩子顺序。
