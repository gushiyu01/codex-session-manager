# Web 批量导出设计

## 目标

在不引入第三方依赖的前提下，同时支持“勾选多条会话导出”和“导出当前筛选结果”。导出范围可同时包含 active 和 archived Sessions，输出为一个 ZIP 文件。

## 交互

会话列表每行增加复选框，选择集在状态筛选和搜索切换后保留。批量工具栏提供全选当前结果、清空选择、导出格式、是否包含内部记录，以及“导出已选”和“导出当前结果”两个操作。

## 服务端

`POST /api/sessions/export-batch` 接收 selected 或 filter 模式。它复用 `exportSessions()` 生成单会话文件和 `manifest.json`，再通过本地 ZIP 实现打包。ZIP 采用 store-only 格式，避免引入 npm 依赖，并保留 UTF-8 文件名。

## 错误与测试

空选择、非法格式、非法筛选和不存在的 Session 返回 400/404。任一 rollout 缺失时批量导出整体失败，避免用户误以为已完整备份。测试覆盖显式 ID 批量、当前筛选批量、ZIP 目录结构、active/archived 混合导出和 Web 鉴权。
