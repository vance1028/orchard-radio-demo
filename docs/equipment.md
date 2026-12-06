# 本地设备通讯

启动时公布本机控制端口和各设备地址。设备线路使用三种格式。line 为 UTF-8 JSON 加换行，binary 消息前有两个字节的大端载荷长度，udp 为 UDP 单报文 UTF-8 JSON。TCP 字节分块与消息边界独立。设备线路的接收能力以地址返回的 wire 为准。

订阅 UDP 通知时给设备端口发 op=listen 及 id，收到 online 以后可接收设备报文。TCP 设备新连可发 hello。命令携带 op 和 id。设备只确认已接收命令，实际物理观测单独发送。重复 id 在该设备保留深度内返回原收件确认。read 允许带 boot、after，按启动周期和位置返回尚保留的来件、gap 和近期收件回执。只有当前设备代次可以回读，单设备位置 position 不能跨设备推断事件顺序。业务负载 body 中注明的时标与外层设备注入时间 at 保持独立。

本地场景控制端使用 JSON 行。advance 携带 to 按场景时钟毫秒发送已有设备观测。inject 携带 device、kind、body，模拟现场人员新送来的原始来件。isolate、connect、restart、drop-reply 可指定单一 device 检查真实断链和重新上电。requests 返回设备实际收到的带 id 请求。它们供合成工位模拟人员输入和复核。设备收件日志不会自动生成实际控制结果、订阅报告或业务去向。

## 现场设备与资料

audio 含 sender、boot、program、variant、seq、duration、codec、data，合成 PCM 片段用 base64。action 含 station、program、name、startTick、endTick。ear 含 subscriber、program、variant、boot、locked、played、buffer，played/buffer 表示设备实际采样点。relay 含 bank、spare、channel、mode，命令接受和已实际锁频分别记录。 演练 PCM 仅保留这一课句子对应的合成占位采样，出流正确性由合成播放台验证。音频本地采样点与场景时间通过 program 和动作记录相联。备用设备的窗口仅限制同时可发的声道。
