# 讲解、录放与领听服务（tools/guide.mjs）

本地无线讲解、旁路录放和实操领听服务。服务只接设备端口，不接现场控制端；现场来件与设备行为见 [本地设备通讯](equipment.md)。

## 语义模型

- **声道**：同一 `program/variant` 下由同一发射机（`sender`）同一代次（`boot`）送出的语段序列。换了发射机或设备换代就是另一条声道，相同频道号也不拼接上半课。
- **编号**：`seq` 按 `audio.seqMod`（65536）以已见最大序号为参照解绕；65535→0 顺接，迟到的序号按回填处理。
- **组装**：首段锚定 tick 0，在序段按实际时长顺排；缺帧窗口按直播标称段长（首段时长）估计并标记 `estimated`。回填段与应重新编码请求到达的段记为**补录**（`fill`），补录与现场解说未必同长。
- **缺帧与重新编码**：只有检测到缺帧（序号断档或动作区间无覆盖），且设备能力表标 `reencode`（新机），才向该设备请重新编码；旧发射机固定档不可请。
- **已听**：耳机锁频（`locked`）上报的播放点 ∩ **上报时刻**实际已交付的覆盖。收音收到连续包不等于家庭组听到了完整的动作；`buffer` 是缓存不是已播；播放点按 `audio.freq` 折算 tick。
- **代次门控**：只采信当前设备代次且负载自报代次一致的上报；旧代次的播放点绕回不当新课已听。设备换代后旧声道冻结成档案（可作回听来源），旧代次的重编码请求作废。
- **回执与观测**：设备回执（`accepted`）只证明收到命令。`relay-set` 以 relay 观测 `active` 为锁频；`reencode` 以补录实际到达为观测；收下配置不等于可以听。
- **断线**：TCP 断链自动重连并按 `boot`+`after` 回读补漏；`gap` 如实标记未知区间，不编造。UDP 重上线后需 `syncDevice` 重新 listen。一个现场端断开不影响另一端实办领取与回听排队；命令按稳定 id 幂等补发。

## 主持人操作

| 操作 | 说明 |
| --- | --- |
| `openProgram(program, at?)` | 开新节目，记入对外台账 |
| `dispatchReceiver({subscriber, program, variant, channel})` | 派出接收器：指派定向设备并配置录放台转发；状态区分 `pending / accepted-not-locked / locked` |
| `continueListening({subscriber, program, households, at?})` | 续听办理：逐步列出已听 / 可补听（含来源声道）/ 待补录（不可听），并给出排程方案 |
| `emitClip({subscriber, program, action, at?})` | 实际发出可回听内容：单声道播放连续、语段边界对齐、动作标识、该组同意的语言；不满足则返回缺口与已试声道 |
| `query({program})` / `report()` | 点播前后查来源和缺口；辨别交付声道、补录与已对外说过的范围 |

续听方案选择：户数不超过 `slots.directedUnits` 时走**定向设备**（先听独立段，备用发射留给下一场，缺口按动作点协调错时回听）；否则备用发射机有空位且回放排程不超过 `slots.windowEnd` 时走**备用档**（退回常规组独立快译）；两者都不行如实拒绝。同一动作离直播超过 `policy.sameActionMaxDelayMs` 的补听标为**错时回听**。

## 运行

`npm run session` 用模拟终端连开两场（`fixtures/session.json` 与 `fixtures/session-serve.json`），逐步校验上述规则，最后打印辨别报告：各节目真正交付的声道与覆盖、补录区间、已经对外说过的范围、未观测命令与回读未知区间。`npm test` 跑全部测试。

## 联调注意

- 设备端口与现场控制端是不同的 TCP 连接，跨连接没有到达顺序保证：服务刚写完命令，控制端的 advance/inject 可能先被处理。同步屏障要按**设备位置**等（advance 后等各设备 `lastPosition` 越过该时刻前的事件数，inject 后等注入返回的 `position`），不要按服务时钟等——设备回执的 `at` 也会推进服务时钟。
- 设备换代（restart）后位置重新累计，服务侧 `lastPosition` 同步清零；回读带旧代次会得到 `gap=true`，只标未知区间，不编造。
