# esm-unsupported：ESM 沙箱所需能力不可用

[English](/errors/esm-unsupported)

## 触发原因

浏览器未能通过 ESM 沙箱的动态多 import map 检测。当微应用的模块图包含静态循环依赖或带类型的静态导入（`with { type: 'json' | 'css' }`）时，ESM 沙箱需要回退到动态 import map；qiankun 会在独立的同源 iframe 中先注入第一张 import map 并执行模块，再追加第二张映射并执行模块，任一步模块加载失败均会触发此错误。

检测仅在模块图实际需要动态 import map 时触发，且同一宿主文档中的检测结果会复用；Classic 脚本和无环 ESM 模块图不会触发此检测。

## 排查步骤

1. 对照[浏览器支持](/zh-CN/guide/browser-support)，确认当前浏览器满足原生 ESM 的要求。仅支持 ES 模块或单张 import map 并不足够。
2. 检查控制台中的 CSP 拒绝信息。检测通常会将强制 CSP 拦截报告为 `esm-capability-check-failed`，但此错误码不能代替完整的 CSP 排查。
3. 通过 `microApp.mountPromise` 捕获错误，并使用 `error instanceof QiankunError` 和 `error.code` 判断原因，避免匹配浏览器错误文案。

## 解决办法

使用支持动态多 import map 的浏览器，消除微应用（含懒加载分包）中的静态循环依赖与带类型静态导入，或为微应用提供 Classic 构建入口由主应用选择。qiankun 3.0 不提供动态 import map 的降级实现；关闭沙箱也不是保留隔离的兼容方案。不应要求用户修改浏览器实验开关。

若检测无法完成，会报告 [esm-capability-check-failed：ESM 能力检测未完成](/zh-CN/errors/esm-capability-check-failed)。

## 相关内容

- [浏览器支持](/zh-CN/guide/browser-support)
- [错误码与解决办法](/zh-CN/errors/)
- [esm-unsupported: Required ESM sandbox capabilities are unavailable](/errors/esm-unsupported)
