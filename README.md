# 赶集广播终端的频道接续与分组回听

本地设备台架供无线耳机、录放端与传输时序联调，提供合成现场参数、设备各自的传输入口和现场原始读数。设备字段与通信见 [本地设备通讯](docs/equipment.md)。

使用 Node.js 22.14.0 和内置库，无第三方依赖。`npm test` 检查报文、回读与断线时的设备行为。`npm run equipment` 启动模拟设备，第一行打印端口。用 Ctrl+C 停止。可以向本地控制端注入新设备来件。`fixtures/session.json` 保存一组现场来件与设备参数。

讲解、录放与领听服务在 `tools/guide.mjs`（语义与操作见 [服务说明](docs/guide.md)）。`npm run session` 用模拟终端连开两场（`fixtures/session.json`、`fixtures/session-serve.json`），打印辨别报告：节目真正交付的声道、补录和原来已经对外说过的范围。
