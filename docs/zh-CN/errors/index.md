# 错误码与解决办法

qiankun 自身抛出的 `QiankunError` 带有稳定的 `code` 属性，消息末尾附有对应解决方案的官网链接。

[English](/errors/)

## 识别框架错误

```ts
import { loadMicroApp, QiankunError } from 'qiankun';

const microApp = loadMicroApp({ name, entry, container });

void microApp.mountPromise.catch((error: unknown) => {
  if (error instanceof QiankunError) {
    console.error(error.code, error.message);
  } else {
    console.error(error);
  }
});
```

loader、沙箱和共享模块抛出的框架错误都是同一个 `QiankunError` 类的实例。微应用自身、浏览器或 single-spa 也可能抛出其他类型的错误，调用方应一并处理。

## 公开约定

```ts
import { type QiankunErrorCode } from 'qiankun';

declare class QiankunError extends Error {
  readonly code: QiankunErrorCode;
  readonly cause?: unknown;
}
```

对外承诺包括：用 `instanceof QiankunError` 识别框架错误、只读的 `code` 属性、可选的底层 `cause` 属性，以及部分场景导出的专用子类（如 [`LoadAppTimeoutError`](/zh-CN/api/error-handling#load-timeout)）。`QiankunError` 只由 qiankun 内部创建，构造函数不属于公开 API。`message` 末尾附有解决方案链接，链接统一指向中文页，各页顶部提供英文入口。

## 错误码约定

错误码使用小写英文单词和连字符，按触发原因与解决方法命名。同一原因在不同包出现时共用错误码；文件移动、文案调整或新增其他错误均不改变已有错误码。程序判断请使用 `error.code`，避免依赖完整错误消息。

## 错误码索引

### 入口与生命周期

- [lifecycle-missing：生命周期导出不完整](/zh-CN/errors/lifecycle-missing)
- [entry-duplicate：`entry` 脚本重复](/zh-CN/errors/entry-duplicate)
- [entry-script-failed：`entry` 脚本加载失败](/zh-CN/errors/entry-script-failed)
- [entry-body-missing：入口响应缺少正文流](/zh-CN/errors/entry-body-missing)

### 应用实例与加载超时

- [app-already-mounted：微应用已挂载](/zh-CN/errors/app-already-mounted)
- [app-not-mounted：微应用未挂载](/zh-CN/errors/app-not-mounted)
- [app-unloaded：微应用已销毁](/zh-CN/errors/app-unloaded)
- [app-teardown-failed：微应用清理失败](/zh-CN/errors/app-teardown-failed)
- [load-timeout：微应用加载超时](/zh-CN/errors/load-timeout)
- [load-timeout-invalid：加载超时配置无效](/zh-CN/errors/load-timeout-invalid)

### 容器与沙箱

- [container-required：缺少应用容器](/zh-CN/errors/container-required)
- [container-head-missing：容器内缺少 head 节点](/zh-CN/errors/container-head-missing)
- [sandbox-mount-conflict：沙箱挂载状态冲突](/zh-CN/errors/sandbox-mount-conflict)
- [compartment-disposed：隔离实例已销毁](/zh-CN/errors/compartment-disposed)

### ESM 能力与模块系统

- [esm-unsupported：ESM 沙箱所需能力不可用](/zh-CN/errors/esm-unsupported)
- [esm-capability-check-failed：ESM 能力检测未完成](/zh-CN/errors/esm-capability-check-failed)
- [module-hooks-conflict：模块加载钩子冲突](/zh-CN/errors/module-hooks-conflict)
- [module-descriptor-invalid：模块描述符无效](/zh-CN/errors/module-descriptor-invalid)
- [module-registration-sealed：文档模块注册已结束](/zh-CN/errors/module-registration-sealed)
- [module-unresolved：模块说明符无法解析](/zh-CN/errors/module-unresolved)
- [module-specifier-reserved：使用了保留模块说明符](/zh-CN/errors/module-specifier-reserved)
- [module-resolve-invalid：模块解析结果无效](/zh-CN/errors/module-resolve-invalid)
- [module-redirect-cycle：模块重定向循环](/zh-CN/errors/module-redirect-cycle)
- [module-context-missing：模块加载上下文丢失](/zh-CN/errors/module-context-missing)
- [module-rewrite-invalid：模块改写区间异常](/zh-CN/errors/module-rewrite-invalid)
