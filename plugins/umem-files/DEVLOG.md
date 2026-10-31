# umem-files 开发日志

本文记录 `umem-files` 从独立文件接入边界到 P0 交付候选版的主要决策、验证和已知限制。
测试样本使用合成文档；用户的真实敏感文件没有进入仓库、fixtures、日志或模型探针。

## 2026-10：基础架构

- 建立独立 `FileStore`，使用自己的 SQLite/FTS5 数据库和内容寻址对象目录。
- 原始字节按 SHA-256 存储，文件元数据、解析 artifact、block、chunk、任务和审计分层保存。
- 接收与解析拆成两个阶段：`receive` 只保存原始文件，`parse` 由 job runner 驱动。
- 增加确定性文本归一化、中文 bigram 检索、幂等接收和失败关闭。

## 2026-10：解析器边界

- 接入可注入的 PDF.js 文本解析器，并增加页面级/段落级 block 模式。
- 增加 DOCX/OOXML P0 解析：标题、段落、简单表格和安全 XML 解析。
- 增加 XLSX P0 解析：多工作表、共享字符串、基础单元格类型和行列定位。
- 增加 PPTX P0 解析：标题、文本框、简单表格和幻灯片定位。
- 外部超链接只计数并标记 `needsReview`；外部对象、OLE、嵌入文件和未知危险关系继续拒绝。

## 2026-10：OCR 与语义层

- 建立 OCR 注入边界；OCR 引擎和栅格化器由部署方注入，不自动联网或安装引擎。
- 建立 Qwen 本地适配器；只发送规范化 chunk 文本，要求 evidence 是原文精确子串。
- 增加 summary、tag、claim、entity、relation 知识投影。
- 知识投影保留 chunk 定位、证据文本、证据哈希、置信度和 profile/model。

## 2026-10：交付硬化

- 增加 retention/purge、共享对象引用保护和脱敏审计。
- 增加 artifact kind 路径穿越保护、Qwen endpoint 严格校验、重定向拒绝和对象 SHA-256 完整性校验。
- 增加 PDF 页数/文本/块限制、DOCX 解压后 part 限制和 SQLite FTS5 能力探针。
- 增加 `requireOwnerScope` 严格隔离模式。
- 增加本地近义词/别名索引：查询时扩展 FTS，不修改原始文档或 FTS 索引。
- 增加 umem 服务共存 smoke test：服务健康、独立文件库、重开持久性和 purge。

## 当前验收

- 插件测试：20/20 个测试文件通过，共 139 个用例。
- 根项目测试：15/15 个测试文件通过，共 213 个业务用例。
- `npm run verify`：通过。
- 全部插件 JS/MJS 语法检查：通过。
- `npm pack --dry-run`：通过，包内容只包含源码、测试和文档。
- 测试没有调用真实 Qwen/OCR，也没有读取用户真实文件。

## 当前非目标与限制

- 未内置 Tesseract、PaddleOCR、Qwen-VL 等真实 OCR 引擎。
- 未验证真实 Qwen2.5-7B endpoint，只验证注入契约和假实现。
- 没有跨文档实体消解、冲突合并或 vector/embedding 索引。
- 默认不提供数据库/对象加密和密钥管理。
- 没有后台 worker、多进程 fencing 或自动调度器。
- ZIP 压缩炸弹的解压前资源控制仍依赖部署侧的进程内存、超时和文件来源限制。

## 设计原则

1. 文件和模型输出都视为不可信输入。
2. 确定性解析、证据校验和权限过滤由代码负责，模型只做可选 enrichment。
3. 敏感文件默认本地处理，不上传外部服务。
4. 失败时不提交 partial artifact、chunk 或知识投影。
5. 所有可检索知识都必须能回到原始 chunk 和定位信息。
