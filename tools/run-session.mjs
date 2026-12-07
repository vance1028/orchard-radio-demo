// 用仓库模拟终端连开两场，驱动讲解/录放/领听服务，
// 最后辨别：节目真正交付的声道、补录、以及原来已经对外说过的范围。
// 用法：npm run session
import assert from 'node:assert/strict';
import { createConnection } from 'node:net';
import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { start, encode, reader } from './equipment.mjs';
import { GuideService, waitFor } from './guide.mjs';

const HOST = '127.0.0.1';

async function controlClient(port) {
  const socket = createConnection({ port, host: HOST });
  const inbox = [];
  let waiter = null;
  socket.on('data', reader('line', (message) => {
    if (waiter) {
      const take = waiter;
      waiter = null;
      take(message);
    } else {
      inbox.push(message);
    }
  }));
  await once(socket, 'connect');
  return {
    call(op) {
      return new Promise((resolve) => {
        socket.write(encode(op, 'line'));
        if (inbox.length) resolve(inbox.shift());
        else waiter = resolve;
      });
    },
    close() { socket.destroy(); },
  };
}

const say = (text) => console.log(text);
const businessOps = new Set(['reencode', 'relay-set', 'queue-clip']);
const fieldLog = (resp) => resp.requests
  .filter((r) => businessOps.has(r.request?.op))
  .map((r) => ({ id: r.id, device: r.device, boot: r.boot, at: r.at, op: r.request.op }));

// advance 屏障：各设备位置都已越过 t 时刻（含）之前的全部事件
const delivered = (service, fixture, t) => {
  const want = new Map();
  for (const e of fixture.events) if (e.at <= t) want.set(e.device, (want.get(e.device) ?? 0) + 1);
  return [...want].every(([d, n]) => (service.links.get(d)?.lastPosition ?? 0) >= n);
};
// inject 屏障：注入返回的 position 已被服务收下
const injected = (service, device, position) =>
  (service.links.get(device)?.lastPosition ?? 0) >= position;

const fixture1 = JSON.parse(await readFile(new URL('../fixtures/session.json', import.meta.url), 'utf8'));
const fixture2 = JSON.parse(await readFile(new URL('../fixtures/session-serve.json', import.meta.url), 'utf8'));

// 旧发射机只能固定档广播，新机检测到缺帧才可请设备重新编码
const capabilities = { 'bus-old': { reencode: false }, digital: { reencode: true } };
const service = new GuideService({ parameters: fixture1.parameters, capabilities });

// ================= 第一场：p-dig =================
say('=== 第一场 p-dig（地瓜演示，同步现场 + 远端音频）===');
const eq1 = await start(fixture1);
const ctl1 = await controlClient(eq1.address.controller);
service.attach(eq1.address, fixture1.devices);
await service.whenAllOnline();
service.openProgram('p-dig');

await ctl1.call({ op: 'advance', to: 105 });
await waitFor(() => delivered(service, fixture1, 105), { label: '第一场来件' });
const slowKey = 'p-dig|slow|L2#11';
const hole = service.knownHoles.get(`${slowKey}:52-52`);
assert.ok(hole, '应检测到慢速声道缺帧 seq 52（丢了一对句子）');
assert.equal(hole.start, 120);
assert.equal(hole.end, 240);
const autoReq = service.commands.get(`reencode:${slowKey}:seq:52-52`);
assert.ok(autoReq, '新机检测到缺帧后应请求重新编码');
assert.equal(autoReq.device, 'digital');
assert.ok(![...service.commands.values()].some((c) => c.device === 'bus-old'), '旧发射机固定档，不可请重新编码');
say(`· 慢速声道缺帧 [120,240)，已向新机请重新编码（${autoReq.id}）`);

let heard = service.heardRanges('group-3', 'p-dig', 'slow');
assert.deepEqual(heard.heard, [[0, 120], [240, 360]], '已听只认锁频上报 ∩ 当时已交付');
assert.ok(heard.claimedUnverified.length > 0, '耳机报播到 556 超出已交付，超出部分不采信');
say(`· group-3 上报播到 556.25，实际只交付到 360 且有缺口：已听 ${JSON.stringify(heard.heard)}，其余不采信`);

const early = service.emitClip({ subscriber: 'group-3', program: 'p-dig', action: 'pick', at: 200 });
assert.equal(early.ok, false, '慢速缺一对句子时不许借方言声道冒充');
assert.deepEqual(early.missing, [[120, 240]]);
say('· 点播 pick 被拒：慢速缺 [120,240)，不许借方言声道冒充');

await ctl1.call({ op: 'advance', to: 900 });
const inj52 = await ctl1.call({ op: 'inject', device: 'digital', kind: 'audio', body: { sender: 'L2', boot: 11, program: 'p-dig', variant: 'slow', seq: 52, duration: 120, codec: 'pcm16', data: 'BAgM' } });
await waitFor(() => injected(service, 'digital', inj52.position), { label: '补录到达' });
assert.equal(service.knownHoles.get(`${slowKey}:52-52`).state, 'filled');
assert.equal(autoReq.observed, true, '补录实际到达，重编码命令才算被观测');
say('· 补录 seq 52 到达，缺口 [120,240) 填上（与现场解说同长是个例，不作假设）');

await ctl1.call({ op: 'advance', to: 930 });
const plan1 = service.continueListening({ subscriber: 'group-3', program: 'p-dig', households: 3, at: 930 });
const boxStep1 = plan1.steps.find((s) => s.action === 'box');
assert.equal(boxStep1.status, 'pending-recording');
assert.equal(boxStep1.listenable, false, '设备收下配置不等于可以听');
assert.equal(plan1.option, 'directed-units');
say(`· 930 三户申请续听：pick 缺口可补听，box 待补录（不可听）；方案=${plan1.option}，备用发射留给 1280 的下一场`);

const dispatch1 = service.dispatchReceiver({ subscriber: 'group-3', program: 'p-dig', variant: 'slow', channel: '8', at: 931 });
await waitFor(() => service.commands.get(dispatch1.command)?.receipt, { label: '录放台回执' });
assert.equal(service.commands.get(dispatch1.command).observed, false, '回执不等于实际锁频');
say(`· 派出接收器（定向设备 ${dispatch1.unit} + 频道 8）：设备已收下配置，实际未锁频，不能当成可以听`);

await ctl1.call({ op: 'advance', to: 1200 });
const inj54 = await ctl1.call({ op: 'inject', device: 'digital', kind: 'audio', body: { sender: 'L2', boot: 11, program: 'p-dig', variant: 'slow', seq: 54, duration: 360, codec: 'pcm16', data: 'BQYH' } });
await waitFor(() => injected(service, 'digital', inj54.position), { label: 'box 补录到达' });
const plan2 = service.continueListening({ subscriber: 'group-3', program: 'p-dig', households: 3, at: 1200 });
assert.equal(plan2.option, 'directed-units');
assert.equal(plan2.replay.mode, '错时回听');
assert.ok(plan2.replay.end > fixture1.parameters.slots.windowEnd, '回放超出备用窗口，只能走定向设备');
assert.ok(plan2.replay.end <= fixture1.parameters.requests.nextLatest);
say(`· 同一续听申请：box 补录已到（360–720，长度 360≠120 的补录），回放 ${plan2.replay.start}→${plan2.replay.end} 错时回听，超备用窗口 1450 故走定向设备`);

const clipBox = service.emitClip({ subscriber: 'group-3', program: 'p-dig', action: 'box', at: 1200 });
assert.equal(clipBox.ok, true);
assert.deepEqual(clipBox.clip.range, [360, 720]);
assert.equal(clipBox.clip.segments[0].kind, 'fill');
say(`· 实际发出可回听内容 box ${JSON.stringify(clipBox.clip.range)}，来源 ${clipBox.clip.channel}`);

await ctl1.call({ op: 'advance', to: 1210 });
const injRelay = await ctl1.call({ op: 'inject', device: 'playback', kind: 'relay', body: { bank: 'A', spare: 1, channel: '8', mode: 'active' } });
await waitFor(() => injected(service, 'playback', injRelay.position) && service.commands.get(dispatch1.command).observed, { label: '实际锁频观测' });
say('· 频道 8 实际锁频观测到达，此刻起才算可以听');

await ctl1.call({ op: 'advance', to: 1220 });
await ctl1.call({ op: 'isolate', device: 'ear-cabinet' });
await waitFor(() => !service.links.get('ear-cabinet').online, { label: '耳端断开' });
const clipPick = service.emitClip({ subscriber: 'group-3', program: 'p-dig', action: 'pick', at: 1230 });
assert.equal(clipPick.ok, true, '耳端断开，录放台仍应实办有人领取的新段');
await waitFor(() => service.commands.get(clipPick.clip.command)?.receipt, { label: '录放台收下 pick 片段' });
say('· 耳机柜断线：录放台仍实办 pick 片段领取与回听排队');

await ctl1.call({ op: 'connect', device: 'ear-cabinet' });
await waitFor(() => service.links.get('ear-cabinet').online, { label: '耳端重连' });
await ctl1.call({ op: 'advance', to: 1240 });
await ctl1.call({ op: 'restart', device: 'ear-cabinet' });
await waitFor(() => service.links.get('ear-cabinet').online && service.links.get('ear-cabinet').knownBoot === 10, { label: '耳端换代' });
await waitFor(() => service.unknownIntervals.some((u) => u.device === 'ear-cabinet'), { label: '回读 gap 标记' });
say('· 耳机柜重启换代（boot 10），回读 gap 如实标记未知区间');

await ctl1.call({ op: 'advance', to: 1250 });
const injStale = await ctl1.call({ op: 'inject', device: 'ear-cabinet', kind: 'ear', body: { subscriber: 'group-3', program: 'p-dig', variant: 'slow', boot: 9, locked: true, played: 8900, buffer: [8900, 10500] } });
await ctl1.call({ op: 'advance', to: 1255 });
const injFresh = await ctl1.call({ op: 'inject', device: 'ear-cabinet', kind: 'ear', body: { subscriber: 'group-3', program: 'p-dig', variant: 'slow', boot: 10, locked: true, played: 11520, buffer: [11520, 11520] } });
await waitFor(() => injected(service, 'ear-cabinet', injFresh.position) && injected(service, 'ear-cabinet', injStale.position), { label: '耳端新上报' });
assert.equal(service.subscribers.get('group-3').stale.length, 1, '旧代次播放点绕回被拒收');
heard = service.heardRanges('group-3', 'p-dig', 'slow');
assert.deepEqual(heard.heard, [[0, 720]], '新代次上报播到 720，旧播放点绕回不当新课已听');
say('· 旧 boot 的播放点绕回被拒；新代次上报后已听 [0,720]');

const plan3 = service.continueListening({ subscriber: 'group-3', program: 'p-dig', households: 3, at: 1260 });
assert.ok(plan3.steps.every((s) => s.status === 'heard'), '同一申请第三次办理：全部已听');
assert.equal(plan3.option, 'settled');
say('· 同一续听申请第三次办理：先前内容全部覆盖，无需再排回放');

const received1 = fieldLog(await ctl1.call({ op: 'requests' }));
service.detach();
ctl1.close();
await eq1.close();
say(`· 第一场设备实际收到的业务命令：${received1.map((r) => r.op).join('、')}`);

// ================= 第二场：p-serve（新动作日志） =================
say('');
say('=== 第二场 p-serve（另一场，新动作日志 cut/steam）===');
const eq2 = await start(fixture2);
const ctl2 = await controlClient(eq2.address.controller);
service.updateParameters(fixture2.parameters);
service.attach(eq2.address, fixture2.devices);
await service.whenAllOnline();
service.openProgram('p-serve');

await ctl2.call({ op: 'advance', to: 80 });
await waitFor(() => delivered(service, fixture2, 80), { label: '第二场来件' });
const dialect = service.channels.get('p-serve|dialect|L1#4');
assert.deepEqual(dialect.coverage(), [[0, 240]], '方言声道序号 65535→0 回绕顺接');
say('· 方言声道序号回绕（65535→0）正确顺接，覆盖 [0,240)');

const refused = service.emitClip({ subscriber: 'group-5', program: 'p-serve', action: 'cut', at: 90 });
assert.equal(refused.reason, 'no-consent', '未锁频的组不能认定其同意听取的语言');
say('· group-5 未锁频：点播被拒（无法认定同意听取的语言）');

const planA = service.continueListening({ subscriber: 'group-3', program: 'p-serve', households: 2, at: 100 });
assert.ok(planA.steps.some((s) => s.status === 'pending-recording'), 'cut 后段与 steam 待补录');
say(`· 100 两户申请续听：cut 已听 [0,120]，[120,240) 可补听，[240,300] 与 steam 待补录`);

await ctl2.call({ op: 'advance', to: 110 });
await ctl2.call({ op: 'restart', device: 'digital' });
await waitFor(() => service.links.get('digital').online && service.links.get('digital').knownBoot === 12, { label: '发射机换代' });
assert.equal(service.channels.get('p-serve|slow|L2#11').frozen, true, '换代后旧声道冻结');
const cancelled = [...service.commands.values()].filter((c) => c.cancelled === 'transmitter-changed');
assert.ok(cancelled.length >= 2, '旧代次的重编码请求作废');
say('· 发射机换代（boot 12）：旧声道冻结成档案，旧代次重编码请求作废');

const injS0 = await ctl2.call({ op: 'inject', device: 'digital', kind: 'audio', body: { sender: 'L2', boot: 12, program: 'p-serve', variant: 'slow', seq: 0, duration: 120, codec: 'pcm16', data: 'AQID' } });
await waitFor(() => injected(service, 'digital', injS0.position), { label: '新声道首段' });
const spliced = service.emitClip({ subscriber: 'group-3', program: 'p-serve', action: 'cut', at: 120 });
assert.equal(spliced.ok, false, '换了发射机不能用相同频道号拼上半课');
assert.equal(spliced.tried.length, 2, '两条声道各自尝试，绝不拼接');
say(`· 换发射机后点播 cut 被拒：L2#11 缺 [240,300]、L2#12 缺 [120,300]，不拼接`);

const planB = service.continueListening({ subscriber: 'group-3', program: 'p-serve', households: 2, at: 130 });
const cutGap = planB.steps.find((s) => s.action === 'cut' && s.status === 'pending-recording');
assert.deepEqual(cutGap.range, [240, 300]);
assert.ok(cutGap.request.includes('L2#12'), '向新发射机请重新编码');
say('· 同一申请再办：向新发射机请补 [240,300] 与 steam');

await ctl2.call({ op: 'advance', to: 200 });
const injS1 = await ctl2.call({ op: 'inject', device: 'digital', kind: 'audio', body: { sender: 'L2', boot: 12, program: 'p-serve', variant: 'slow', seq: 1, duration: 180, codec: 'pcm16', data: 'BAUGCA==' } });
await waitFor(() => injected(service, 'digital', injS1.position), { label: 'cut 补录到达' });
const clipCut = service.emitClip({ subscriber: 'group-3', program: 'p-serve', action: 'cut', at: 210 });
assert.equal(clipCut.ok, true);
assert.equal(clipCut.clip.channel, 'p-serve|slow|L2#12');
assert.deepEqual(clipCut.clip.range, [0, 300]);
say(`· 补录到达（长 180≠标称 120）：cut 由 ${clipCut.clip.channel} 交付 ${JSON.stringify(clipCut.clip.range)}`);

const dispatch2 = service.dispatchReceiver({ subscriber: 'group-3', program: 'p-serve', variant: 'slow', channel: '9', at: 220 });
await waitFor(() => service.commands.get(dispatch2.command)?.receipt, { label: '频道 9 回执' });
assert.equal(dispatch2.status !== 'locked', true, '频道 9 只有收下配置，没有锁频观测');

await ctl2.call({ op: 'advance', to: 250 });
const injEar2 = await ctl2.call({ op: 'inject', device: 'ear-cabinet', kind: 'ear', body: { subscriber: 'group-3', program: 'p-serve', variant: 'slow', boot: 9, locked: true, played: 4800, buffer: [4800, 6400] } });
await waitFor(() => injected(service, 'ear-cabinet', injEar2.position), { label: '第二场耳机上报' });
const planC = service.continueListening({ subscriber: 'group-3', program: 'p-serve', households: 2, at: 300 });
const steamStep = planC.steps.find((s) => s.action === 'steam');
assert.equal(planC.steps.find((s) => s.action === 'cut').status, 'heard');
assert.equal(steamStep.status, 'pending-recording');
assert.equal(steamStep.listenable, false, 'steam 补录未到达，收下配置不算可以听');
say('· 300 同一申请第三次办理：cut 已全部听到；steam 仍待补录（设备收下配置≠可以听）');

const received2 = fieldLog(await ctl2.call({ op: 'requests' }));
service.detach();
ctl2.close();
await eq2.close();

// ================= 辨别报告 =================
const report = service.report();
report.fieldReceived = { 'p-dig': received1, 'p-serve': received2 };

assert.equal(report.unverified.length, 2, '两条命令收下未观测：steam 重编码、频道 9 转发');
assert.deepEqual(report.programs['p-serve'].channels.find((c) => c.key === 'p-serve|slow|L2#12').supplementary, [[120, 300]]);

say('');
say('=== 辨别报告 ===');
for (const [program, view] of Object.entries(report.programs)) {
  say(`【${program}】（开于 ${view.openedAt}）`);
  for (const ch of view.channels) {
    const fill = ch.supplementary.length ? `，补录 ${JSON.stringify(ch.supplementary)}` : '';
    const holes = ch.holes.length ? `，残留缺口 ${JSON.stringify(ch.holes.map((h) => [h.start, h.end]))}` : '';
    const frozen = ch.frozen ? '（已换代冻结）' : '';
    say(`  声道 ${ch.key}${frozen}：交付 ${JSON.stringify(ch.coverage)}${fill}${holes}`);
  }
  for (const [sub, info] of Object.entries(view.subscribers)) {
    say(`  ${sub}：同意语言 ${info.consent ?? '无'}，已听 ${JSON.stringify(info.heard)}${info.staleReports ? `，拒收伪报 ${info.staleReports} 条` : ''}`);
  }
  const announced = view.announced.filter((l) => l.kind === 'clip');
  for (const a of announced) say(`  已对外说过可听：${a.action} ${JSON.stringify(a.range)}（${a.variant}）`);
}
say(`未观测命令（收下≠可以听）：${report.unverified.map((c) => c.id).join('；')}`);
say(`回读未知区间：${JSON.stringify(report.unknownIntervals)}`);
say('');
say(JSON.stringify(report, null, 2));
