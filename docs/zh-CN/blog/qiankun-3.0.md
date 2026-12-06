# qiankun 3.0：面向现代浏览器的微前端运行时

> 距离上一次正式版本发布已经 3 年了

![qiankun 3.0：面向现代浏览器的微前端运行时](/blog/qiankun-3.0-cover-zh.png)

从 2019 年 1.0 开源、2020 年 2.0 转向「微应用加载器」到现在，在很长一段时间里，qiankun 服务了大量中后台应用。但 2.x 毕竟是当年面向 Webpack UMD 和 IE 兼容期写出来的架构，随着 Vite、原生 ESM 和新的浏览器标准陆续普及，2.x 在底层上已经很难继续往上叠功能了。

所以 3.0 我们没有在 2.x 上继续修补，而是面向现代浏览器把运行时重新写了一遍。

## 本次升级带来了什么？

新功能：

- 客户端流式渲染与 `@qiankunjs/loader` 流式 HTML Entry 加载器
- 原生 ESM 沙箱，支持直接接入 `<script type="module">` 和 Vite 应用
- 基于原生 CSS `@scope` 的样式隔离
- 可独立使用的 JS 沙箱 `@qiankunjs/sandbox`
- 官方 React 与 Vue 的 `<MicroApp />` 组件，分别由 `@qiankunjs/react` 和 `@qiankunjs/vue` 提供
- 统一支持 Webpack 4/5 和 Vite 的构建插件 `@qiankunjs/bundler-plugin`
- 官方 Agent Skill，执行 `npx skills add umijs/qiankun` 后可让 coding agent 直接生成接入代码

架构与 API 调整：

- 仓库拆分为 pnpm monorepo，将 `loader`、`sandbox`、`shared` 等模块发布为独立包
- `start()` 不再接收全局配置，所有运行配置移到各个应用的 `configuration` 中
- 区分 `unmount()` 与 `unload()`，前者临时卸载并保留短期实例缓存，后者彻底销毁实例
- 新增 `isRuntimeCompatible()`、`loadTimeout` 和带稳定错误码的 `QiankunError`
- 移除 IE 兼容、快照沙箱、Shadow DOM 样式隔离和 `initGlobalState`

### 客户端流式渲染

大部分 Web 服务器本身就支持流式响应 HTML。过去这种优化依赖服务端，只对首屏生效，次屏通过路由切换微应用时无法流式渲染。

qiankun 3.0 之前加载 HTML Entry 也是串行的。加载器会先等完整 HTML 响应返回，再用正则从整段文本里提取 `<link>` 和 `<script>`，最后拉取脚本并用 `eval` 执行。即便服务端做了流式响应，前端也吃不到收益。

3.0 重写了 `@qiankunjs/loader`，切到了客户端流式渲染方案。加载器在接收 HTML 响应流的同时增量解析，把内容流式写入微应用容器，并将 `<head>` 虚拟化为 `<qiankun-head>`，次屏切换微应用时也能和首屏一样边接收边渲染：

![qiankun 2.x 串行加载与 3.0 客户端流式渲染对比](/blog/streaming-rendering-zh.gif)

```mermaid
gantt
    title HTML Entry 加载时序对比（示意）
    dateFormat x
    axisFormat %Lms
    tickInterval 100millisecond
    todayMarker off

    section 2.x 串行
    等待下载完整 HTML               :done, a1, 0, 180
    正则提取 link / script          :done, a2, 180, 290
    拉取外链 CSS / JS               :done, a3, 290, 410
    样式改写与 eval 执行            :done, a4, 410, 500

    section 3.0 流式
    流式接收 HTML 分块              :active, b1, 0, 180
    TreeWalker 增量解析并写入 DOM   :active, b2, 20, 200
    提前发现并并行加载 CSS / JS     :active, b3, 35, 220
    接入沙箱并原生执行脚本          :active, b4, 120, 300
```

这一改动主要带来三处收益：

- **更好的性能**。响应流的任意一帧里出现外链脚本或外链样式时，加载器就会立刻捕获并处理，不用等整份 HTML 下完再用正则扫大文本，解析也从正则换成了原生 `TreeWalker`。在 500K HTML 的 benchmark 测试中，平均渲染耗时从 500ms 降到 300ms，下降约 40%。由于流式解析本身就会提前发现并加载资源，2.x 里复杂的 `prefetch` 策略基本不再需要，`prefetchApps` 仍保留但已标记为废弃。
- **更少的 bug**。加载器不再用 `eval` 手动执行脚本，而是把处理后的 `<script>` 节点插进 DOM 交给浏览器原生执行。沙箱不必再模拟 `script.onload` 和 `script.onerror`，避免了和浏览器原生行为不一致带来的边界问题。脱离 `eval` 后，开启 DevTools 时的内存泄漏，以及严格 CSP 禁用 `eval` 的限制也一并解决。
- **支持流式 SSR 与自定义扩展**。搭配服务端流式 SSR，微前端的首屏和次屏都能流式渲染。加载器还开放了 `streamTransformer` 和 `nodeTransformer` 两个钩子，分别用于在读取阶段处理 HTML 响应流，以及在写入容器前改写 DOM 节点。

> 注意：3.0 要求一份 HTML Entry 里最多只能有一个带 `entry` 属性的外链脚本。使用 `@qiankunjs/bundler-plugin` 时会自动加上，不需要手动修改 HTML。

### 原生 ESM 沙箱

2.x 时期被问得最多的问题，就是 Vite 怎么接入 qiankun。

2.x 的沙箱靠 `with(proxy)` 包裹脚本代码，再从 `window` 上读取生命周期，这套方式适合 UMD 和 Classic 脚本。但 `<script type="module">` 强制运行在严格模式下，禁用 `with` 语法，拥有独立的模块作用域，生命周期也应当直接通过模块导出。过去接入 Vite 只能靠社区 hack，或者把产物降级打成 UMD。

3.0 专门实现了一套原生 ESM 沙箱，不依赖 iframe，也没有自己重新造一个模块加载器。模块的实例化和求值仍然交给浏览器原生 ESM 加载器完成，qiankun 只在拉取源码与模块求值之间介入，用纯 JS 词法分析器 `es-module-lexer` 扫描改写模块，再通过动态 `<script type="importmap">` 映射给浏览器原生执行：

```mermaid
flowchart LR
  Src["微应用 ESM 源码"]
  Lexer["es-module-lexer 扫描"]

  subgraph R ["源码改写与映射"]
    G["全局访问改写
    顶部解构 __qk_view"]
    M["依赖路径改写
    拼接 instanceKey 前缀"]
    Blob["生成 blob 模块"]
    Map["动态注入 import map
    instanceKey/url → blob"]
    G --> Blob
    M --> Blob
    M --> Map
    Blob --> Map
  end

  Native(["浏览器原生执行
  import(blobUrl)"])
  Proxy(["当前实例 Proxy 隔离膜"])

  Src --> Lexer
  Lexer --> G
  Lexer --> M
  Map --> Native
  Native -.->|"全局读写"| Proxy
```

引擎会为每个微应用实例生成带递增序号的唯一 `instanceKey`，将静态依赖改写为 `<instanceKey>/<url>` 写入动态 import map，并接管动态 `import()` 和 `import.meta`；同时在模块顶部从当前实例的 `__qk_view` 解构 `window`、`document` 等全局对象。同一微应用加载多个实例时，模块图和全局状态互不串扰；全程通过 `blob:` 模块执行，CSP 只需放开 `blob:`，不要求 `'unsafe-eval'`。

因为模块最终仍由浏览器原生加载和求值，`import`/`export`、动态 `import()`、top-level `await`、循环依赖和 live binding 都能正常工作。配合 `@qiankunjs/bundler-plugin/vite`，Vite 开发服务器和生产构建都可以直接接入，微应用只需从入口模块直接导出生命周期，不再需要打成 UMD 或挂到 `window` 上：

```ts
export async function bootstrap() {}

export async function mount({ container }: { container: HTMLElement }) {
  render(container);
}

export async function unmount() {
  root?.unmount();
}
```

> 注意：
> 1. 原生 ESM 沙箱依赖浏览器支持动态注入多个 import map，需要 Chrome / Edge 133+ 或 Safari 18.4+。Firefox 目前尚未默认支持，3.0 也不提供降级方案。首次加载 ESM 前框架会自动做能力检测，不支持时会抛出 `esm-unsupported` 错误，需要兼容 Firefox 的业务继续使用 Classic 构建即可。
> 2. 接入 Vite 开发服务器时会主动关闭微应用内部的 HMR 连接，避免沙箱内部触发整页刷新，修改代码后需要手动刷新页面。另外，重新挂载时模块顶层代码不会再次执行，应用实例和状态应在 `mount` 中创建、在 `unmount` 中销毁。

### 基于原生 `@scope` 的样式隔离

2.x 的 Shadow DOM 方案 `strictStyleIsolation` 在实际业务里坑不少，弹窗和下拉框一旦挂到 `document.body` 就会丢样式。基于选择器改写的 `experimentalStyleIsolation` 同样存在覆盖不到的边界。

3.0 移除了这两种模式，改用浏览器原生的 CSS `@scope`：

```ts
loadMicroApp(
  { name: 'catalog', entry: '//localhost:7100', container },
  { sandbox: { styleIsolation: true } },
);
```

开启后微应用仍留在主文档中。内联 `<style>`、外链样式表和 `insertRule` 注入的样式都会被包裹在 `@scope ([data-name="<appName>"])` 里，静态 `@keyframes` 动画名也会按应用自动加前缀。

> 注意：样式隔离默认关闭，且只做单向隔离，防止微应用样式污染外部，不阻止主应用样式影响微应用。它依赖浏览器原生 `@scope`，需要 Chrome / Edge 118+、Safari 17.4+ 或 Firefox 146+，不提供 polyfill。挂到容器外的 Portal 依然不在作用域内，建议挂载到 `props.container` 中。

### 独立沙箱与配套工具

除了运行时本身，3.0 还把三块配套能力拆成独立包提供了出来：

- `@qiankunjs/sandbox` 是基于 Proxy 隔离膜重写的 JS 沙箱，默认开启，不再兼容 IE。即使不做微前端，也可以单独引入它来隔离可信第三方脚本的全局变量、定时器和事件监听。
- `@qiankunjs/react` 和 `@qiankunjs/vue` 提供了官方 `<MicroApp />` 组件。2.0 推出 `loadMicroApp` 后，大部分业务都要自己包一层组件；3.0 直接内置了加载态和错误边界插槽，微应用当普通组件用就行。
- `@qiankunjs/bundler-plugin` 同时支持 Webpack 4/5 和 Vite，省去手写 `library`、`libraryTarget`、`jsonpFunction` 等构建配置的工作。

3.0 也砍掉了不属于微前端框架职责的功能。全局通信 `initGlobalState` 已移除，推荐直接通过 `props` 传入业务自己的 store 或事件总线；`start()` 上的全局配置也全部收归到应用级。

## 升级指南

下面列几个 2.x 升到 3.0 最常见的改动，完整对照可以看文档里的 [从 qiankun 2.x 迁移](/zh-CN/cookbook/migrate-from-2x)。

### 1. `entry` 改为 HTML URL，`container` 改为 `HTMLElement`

```diff
 registerMicroApps([
   {
     name: 'react-app',
-    entry: { scripts: ['//localhost:7100/main.js'], styles: ['//localhost:7100/main.css'] },
+    entry: '//localhost:7100',
-    container: '#subapp',
+    container: document.querySelector('#subapp')!,
     activeRule: '/react',
   },
 ]);
```

### 2. 配置从 `start()` 移到应用级 `configuration`

```diff
-registerMicroApps(apps);
-start({
-  prefetch: 'all',
-  sandbox: { experimentalStyleIsolation: true },
-  singular: true,
-});
+registerMicroApps(
+  apps.map((app) => ({
+    ...app,
+    configuration: {
+      sandbox: {
+        styleIsolation: true,
+      },
+    },
+  })),
+);
+start();
```

### 3. 微应用改用 `@qiankunjs/bundler-plugin`

Webpack：

```diff
-const packageName = require('./package.json').name;
+const { QiankunWebpackPlugin } = require('@qiankunjs/bundler-plugin');

 module.exports = {
   output: {
-    library: `${packageName}`,
-    libraryTarget: 'umd',
-    jsonpFunction: `webpackJsonp_${packageName}`,
-    globalObject: 'window',
+    publicPath: 'auto',
   },
+  plugins: [
+    new HtmlWebpackPlugin({ template: './src/index.html' }),
+    new QiankunWebpackPlugin(),
+  ],
 };
```

Vite：

```ts
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { qiankun } from '@qiankunjs/bundler-plugin/vite';

export default defineConfig({
  plugins: [react(), qiankun()],
});
```

### 4. 区分 `unmount()` 与 `unload()`

3.0 会对 `loadMicroApp` 加载的实例做短期缓存。`unmount()` 只卸载视图，再次挂载时会复用实例；需要彻底释放沙箱和资源时调用 `unload()`：

```ts
const app = loadMicroApp({ name: 'account-app', entry, container });
await app.mountPromise;

await app.unmount(); // 暂时移除，后续可复用
await app.unload();  // 彻底销毁
```

## 快速体验

安装：

```bash
npm i qiankun
```

如果使用 Claude Code、Cursor 这类 coding agent，可以直接安装官方 Agent Skill，让它按 3.0 的约定生成主应用和微应用配置：

```bash
npx skills add umijs/qiankun
```

想先看运行效果可以直接打开在线示例 [examples.qiankunjs.com](https://examples.qiankunjs.com)。里面包含 React 和 Vue 两个主应用、多种技术栈的微应用以及独立沙箱演示，每个微应用里都可以直接测试全局变量、定时器和样式隔离。

配合 3.0 发布，我们也启用了全新的 Logo 和独立域名官网 [www.qiankunjs.com](/zh-CN/)，重新整理了上手教程、实用指南、API 参考、错误码排查和运行时原理等全套文档。原官网 `qiankun.umijs.org` 已自动重定向至新站，2.x 文档归档在 [v2.qiankun.umijs.org](https://v2.qiankun.umijs.org)。试用过程中遇到问题欢迎到 GitHub 提 issue 👻。

- GitHub：[https://github.com/umijs/qiankun](https://github.com/umijs/qiankun)
- 文档：[https://www.qiankunjs.com/zh-CN/](https://www.qiankunjs.com/zh-CN/)
- 2.x 归档文档：[https://v2.qiankun.umijs.org](https://v2.qiankun.umijs.org)
- 在线示例：[https://examples.qiankunjs.com](https://examples.qiankunjs.com)
- 3.0 路线图：[https://github.com/umijs/qiankun/discussions/1378](https://github.com/umijs/qiankun/discussions/1378)

## 致谢

感谢参与 qiankun 3.x 开发的每一位贡献者，排名不分先后：

@aladdin-add @bravepg @chessl @gongshun @hakushinring @huangkevin-apr @ice-zjchen @internettrans @linghaoSu @nayonglin @officialasishkumar @qiongshusheng @qiYuei @wanghangit
