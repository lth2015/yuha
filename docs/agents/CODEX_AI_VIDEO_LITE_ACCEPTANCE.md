# Veo 3.1 Lite 前端交接

规格见 [AI_VIDEO_LITE_PLAN.md](../AI_VIDEO_LITE_PLAN.md)。本分支以 `3349f57` 为基准，负责「做视频」中的共享选段、分镜确认与任务状态。请在同一测试分支联调 C1/C2 和本界面。上线前须通过联调。

照片、AI 场景和封面使用同一个选段状态和播放器。AI 使用 8 秒单镜头，或 15 秒双镜头。短歌曲的双镜头版会裁到歌曲结尾。实际片段、价格与扣费结果由服务端返回，界面从确认卡展示，报价不可验证时禁止开始。失败、取消、额度不足和平台预算不足分别显示。完成后可预览和下载浏览器认得的视频文件。隐私与条款送审稿已单独交付，需负责人审定后再公开。

## 对接 C1/C2（[#206](https://github.com/lth2015/yuha/pull/206) · `f6e17c0`）

1. **在启动事务校验分镜版本和报价。** 界面先用 `PATCH` 保存分镜并核对价格和选段，随后按 ID 调用 `/start`。两次请求之间，另一标签页仍能改分镜或报价。实测先保存 A 的分镜，再保存 B 的分镜，随后按同一 ID 调 start，返回 202 并预留 1 首额度，入队后的分镜是 B 的文字。启动应检查已确认的版本，或者使用不可变的报价及分镜快照，再预留额度并入队。若有版本冲突，以明确错误让用户重新确认。
2. **为结果不明的写请求提供权威核对方式。** 当前标签页能跨导航和刷新保留待核对状态，读取已有任务，避免自动重发。未找到新草稿，或启动请求中断后旧草稿仍显示为 draft 时，读取结果无法证明那次写请求未到达。请在后端提供可查询且可安全重试的操作标识或明确终态，覆盖真正未提交和跨设备恢复。
3. **按规格接受短歌双镜头。** 把隔离环境的一首歌设为 12 秒后，`{ start: 0, seconds: 15 }` 返回 `400 too_short`。应保留双镜头档，最终选段裁到原曲尾部。当前 API 和 worker 都按成片跨度推算源镜头时长。短歌改造后须保证两个源镜头都用 8 秒，预算与实际请求使用同一值。
4. **严格校验新请求的档位。** 实测 `{ start: 0, seconds: 8.04 }` 返回 `201`，结果被归到 8 秒。当前请求形状只应接受 8 或 15。旧的 `clipStart/clipEnd` 容差可独立处理。
5. **把扣费状态和可展示的失败原因纳入共享契约。** #206 返回 `priceUnits` 和 `credit`（`none/held/spent/returned/compensated`）。前端已读取；建议把正式 DTO 和错误原因定义在 `packages/contracts`。本地替身模拟上游提交结果不明，账本返还额度且只有一次请求，但任务统一返回 `failure: shot_failed`，界面无法显示「未收到可确认的结果」。此外，可选描述和分镜仍用 UTF-16 长度，描述与模板拼接也可能让预填的分镜超过编辑上限。

## 本地复现

```sh
pnpm --filter @yuha/web typecheck
pnpm check:i18n
pnpm check:type
pnpm check:contrast
pnpm check:ui -- --only song-scene-mv
pnpm test tests/scene-mv-ui.test.ts tests/video-excerpt.test.ts tests/scene-mv-api.test.ts tests/scene-mv-budget.test.ts tests/scene-mv-store.test.ts tests/scene-mv-pipeline.test.ts tests/veo-provider.test.ts
pnpm check:invariants --json
pnpm test tests/scene-mv-api.test.ts tests/scene-mv-budget.test.ts tests/storage-probe.test.ts tests/scene-mv-ui.test.ts tests/video-excerpt.test.ts
```

环境为本地 demo，使用本地数据库、文件存储、demo worker 和合成音视频。员工浏览器验收使用真实的本地 API。

| 项目 | 结果 |
| --- | --- |
| 前端、共享选段、场景 MV 管线、供应商替身的回归 | 原基准 7 文件，78 项通过 |
| #206 和本界面的本地联调 | 5 文件，62 项通过，包括计费正例、重复启动、额度不足、取消、失败、删除、每日和平台预算、worker 存储探针单测 |
| 并发及结果不明独立复核 | 同任务并发 start 返回 202/409，只预留一次。模拟供应商提交结果不明后只有一次供应商请求，返回 `credit: returned`，可用和预留余额恢复 |
| 本地员工浏览器 | 分别完成 8 秒、15 秒两档，报价均为 0，开始后离开并回来，下载实际 720×1280 MP4。ffprobe 的音视频时长分别为 8.000、15.000 秒，账本状态均为 `none` |
| C3 本地 worker 探针 | 在本地文件适配器的 `scene-mv/` 路径成功写入、读取及删除 |
| 数据库一致性 | 本地 `check:invariants` 共 16 条，0 异常 |
| 补充检查 | `check:limits` 在未改动的后台和 Marketplace 文件里有 6 个既有报错 |

短歌双镜头和非整数档位的补充反例未通过，复现见上。结果不明的账本检查通过，任务原因仍需保留。三语与 360、393、768、1280 像素宽的 132 个界面已通过。浏览器另核对了共享选段的真实试听停止。

## 接手验收

- 上述契约问题修复后，使用 C1/C2 demo 再从 `{ start, seconds: 8|15 }` 走到下载。跑同一分镜被双击／多个标签页同时启动、报价版本不符、额度不足、预算不足、取消、失败和提交结果不明的反例，逐个核对预留、释放和最终扣费。
- 等 C3 输出实际 worker 存储探针结果，再决定员工生产验收。C4 和 C5 由负责人批准后另行执行。真机验收要区分 iPhone Safari 和 Android Chrome 的预览、保存文件及分享。
- 将实测命令、结果和未通过项写进后续 PR。#205 和 #206 的接口评论请求在 Codex 云环境返回 GitHub API `Forbidden`，上面的对接项可直接带入后续 PR。
