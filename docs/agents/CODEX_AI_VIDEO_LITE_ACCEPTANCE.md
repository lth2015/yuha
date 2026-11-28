# Veo 3.1 Lite 前端交接

规格见 [AI_VIDEO_LITE_PLAN.md](../AI_VIDEO_LITE_PLAN.md)。本分支以 `3349f57` 为基准，负责「做视频」中的共享选段、分镜确认与任务状态。先合入 C1/C2，再验收或部署本分支的界面。

照片、AI 场景和封面使用同一个选段状态和播放器。AI 使用 8 秒单镜头，或 15 秒双镜头。短歌曲的双镜头版会裁到歌曲结尾。实际片段、价格与扣费结果由服务端返回，界面从确认卡展示，报价不可验证时禁止开始。失败、取消、额度不足和平台预算不足分别显示。完成后可预览和下载浏览器认得的视频文件。隐私与条款送审稿已单独交付，需负责人审定后再公开。

## 对接 C1/C2

1. **在启动事务校验分镜版本和报价。** 界面先用 `PATCH` 保存分镜并核对价格和选段，随后按 ID 调用 `/start`。两次请求之间，另一标签页仍能改分镜或报价。启动应检查已确认的版本，或者使用不可变的报价及分镜快照，再预留额度并入队。若有版本冲突，以明确错误让用户重新确认。
2. **为结果不明的写请求提供权威核对方式。** 当前标签页能跨导航和刷新保留待核对状态，读取已有任务，避免自动重发。未找到新草稿，或启动请求中断后旧草稿仍显示为 draft 时，读取结果无法证明那次写请求未到达。请在后端提供可查询且可安全重试的操作标识或明确终态，覆盖真正未提交和跨设备恢复。
3. **把细节落进共享契约。** 核对创建、读取、保存分镜、启动与取消是否返回同样的 `priceUnits`、`charged` 和状态，员工报价为 0。检查额度不足与预算／人数上限的错误码和 `reason`。核对描述和分镜输入能否统一按 300 个 Unicode 码点计算，以及短歌曲的两个源镜头是否都固定生成 8 秒后再裁切。对接后以 `packages/contracts` 的正式类型替换前端当前的临时读取类型。

## 本地复现

```sh
pnpm --filter @yuha/web typecheck
pnpm check:i18n
pnpm check:type
pnpm check:contrast
pnpm check:ui -- --only song-scene-mv
pnpm test tests/scene-mv-ui.test.ts tests/video-excerpt.test.ts tests/scene-mv-api.test.ts tests/scene-mv-budget.test.ts tests/scene-mv-store.test.ts tests/scene-mv-pipeline.test.ts tests/veo-provider.test.ts
pnpm check:invariants --json
```

测试使用独立的本地 demo 数据库。场景视频 API、任务、管线和供应商替身的回归覆盖现有实现。Lite 界面使用新契约的模拟响应。浏览器验收覆盖本地员工登录、共用选段、试听停止、分镜确认、排队后离开与返回、读取真实 720×1280 合成测试视频并下载。未执行付费请求。

## 接手验收

- 新契约可读后，使用真实 C1/C2 demo 从 `{ start, seconds: 8|15 }` 走到下载。跑同一分镜被双击／多个标签页同时启动、报价版本不符、额度不足、预算不足、取消、失败和提交结果不明的反例，逐个核对预留、释放和最终扣费。
- 等 C3 输出实际 worker 存储探针结果，再决定员工生产验收。C4 和 C5 由负责人批准后另行执行。真机验收要区分 iPhone Safari 和 Android Chrome 的预览、保存文件及分享。
- 将实测命令、结果和未通过项写进后续 PR。#205 的接口评论请求在 Codex 云环境返回 GitHub API `Forbidden`，上面的对接项可直接带入后续 PR。
