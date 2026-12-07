import assert from 'node:assert/strict';
import { createConnection } from 'node:net';
import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import test from 'node:test';
import { start, encode, reader } from '../tools/equipment.mjs';
import {
  GuideService, Channel, unwrapSeq, mergeRanges, subtractRanges, intersectRanges, waitFor,
} from '../tools/guide.mjs';

const host = '127.0.0.1';
const fixture1 = JSON.parse(await readFile(new URL('../fixtures/session.json', import.meta.url), 'utf8'));
const fixture2 = JSON.parse(await readFile(new URL('../fixtures/session-serve.json', import.meta.url), 'utf8'));
const capabilities = { 'bus-old': { reencode: false }, digital: { reencode: true } };

async function controlClient(port) {
  const socket = createConnection({ port, host });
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

// advance 屏障：各设备位置都已越过 t 时刻（含）之前的全部事件
const delivered = (service, fixture, t) => {
  const want = new Map();
  for (const e of fixture.events) if (e.at <= t) want.set(e.device, (want.get(e.device) ?? 0) + 1);
  return [...want].every(([d, n]) => (service.links.get(d)?.lastPosition ?? 0) >= n);
};
// inject 屏障：注入返回的 position 已被服务收下
const injected = (service, device, position) =>
  (service.links.get(device)?.lastPosition ?? 0) >= position;

async function setup(fixture) {
  const equipment = await start(fixture);
  const service = new GuideService({ parameters: fixture.parameters, capabilities });
  const ctl = await controlClient(equipment.address.controller);
  service.attach(equipment.address, fixture.devices);
  await service.whenAllOnline();
  return { equipment, service, ctl, fixture };
}

async function teardown({ equipment, service, ctl }) {
  service.detach();
  ctl.close();
  await equipment.close();
}

test('声道组装：序号回绕、缺帧估计与补录锚定', () => {
  assert.equal(unwrapSeq(0, 65535, 65536), 65536);
  assert.equal(unwrapSeq(52, 53, 65536), 52);
  assert.equal(unwrapSeq(54, 53, 65536), 54);

  const wrap = new Channel({ program: 'p', variant: 'dialect', sender: 'L1', boot: 4, device: 'bus-old', seqMod: 65536 });
  wrap.addSegment({ seq: 65535, duration: 120, position: 1, at: 1 });
  wrap.addSegment({ seq: 0, duration: 120, position: 2, at: 2 });
  assert.deepEqual(wrap.coverage(), [[0, 240]]);
  assert.deepEqual(wrap.holes(), []);

  const gap = new Channel({ program: 'p', variant: 'slow', sender: 'L2', boot: 11, device: 'digital', seqMod: 65536 });
  gap.addSegment({ seq: 51, duration: 120, position: 1, at: 1 });
  gap.addSegment({ seq: 53, duration: 120, position: 2, at: 2 });
  assert.deepEqual(gap.coverage(), [[0, 120], [240, 360]]);
  assert.deepEqual(gap.holes().map((h) => [h.start, h.end]), [[120, 240]]);
  assert.equal(gap.clipFor(0, 360).ok, false);
  assert.deepEqual(gap.clipFor(0, 360).missing, [[120, 240]]);
  assert.equal(gap.clipFor(0, 120).ok, true);

  const fill = gap.addSegment({ seq: 52, duration: 120, position: 3, at: 3 });
  assert.equal(fill.status, 'fill');
  assert.equal(fill.segment.tickStart, 120);
  assert.deepEqual(gap.coverage(), [[0, 360]]);
  assert.deepEqual(gap.holes(), []);
  assert.equal(gap.clipFor(0, 360).ok, true);
});

test('区间工具', () => {
  assert.deepEqual(mergeRanges([[5, 9], [0, 3], [3, 5]]), [[0, 9]]);
  assert.deepEqual(subtractRanges([100, 360], [[0, 120], [240, 360]]), [[120, 240]]);
  assert.deepEqual(intersectRanges([0, 556.25], [[0, 120], [240, 360]]), [[0, 120], [240, 360]]);
});

test('缺帧检测、同意语言、已听口径与片段交付', async () => {
  const ctx = await setup(fixture1);
  const { service, ctl, fixture } = ctx;
  try {
    service.openProgram('p-dig');
    await ctl.call({ op: 'advance', to: 105 });
    await waitFor(() => delivered(service, fixture, 105));

    const key = 'p-dig|slow|L2#11';
    assert.deepEqual(service.channels.get(key).holes().map((h) => [h.start, h.end]), [[120, 240]]);
    const autoReq = service.commands.get(`reencode:${key}:seq:52-52`);
    assert.ok(autoReq, '检测到缺帧才请重新编码');
    assert.equal(autoReq.device, 'digital');
    assert.ok(![...service.commands.values()].some((c) => c.device === 'bus-old'));

    assert.equal(service.consentOf('group-3', 'p-dig').variant, 'slow');
    const heard = service.heardRanges('group-3', 'p-dig', 'slow');
    assert.deepEqual(heard.heard, [[0, 120], [240, 360]], '上报播到 556.25 但当时只交付两段');
    assert.ok(heard.claimedUnverified.length > 0);

    const refused = service.emitClip({ subscriber: 'nobody', program: 'p-dig', action: 'pick' });
    assert.equal(refused.reason, 'no-consent');

    const blocked = service.emitClip({ subscriber: 'group-3', program: 'p-dig', action: 'pick' });
    assert.equal(blocked.ok, false);
    assert.deepEqual(blocked.missing, [[120, 240]], '不许借方言声道冒充慢速');

    await ctl.call({ op: 'advance', to: 900 });
    const inj = await ctl.call({ op: 'inject', device: 'digital', kind: 'audio', body: { sender: 'L2', boot: 11, program: 'p-dig', variant: 'slow', seq: 52, duration: 120, codec: 'pcm16', data: 'BAgM' } });
    await waitFor(() => injected(service, 'digital', inj.position));
    assert.equal(autoReq.observed, true);

    const clip = service.emitClip({ subscriber: 'group-3', program: 'p-dig', action: 'pick', at: 950 });
    assert.equal(clip.ok, true);
    assert.deepEqual(clip.clip.range, [0, 360], '语段边界对齐');
    assert.equal(clip.clip.action, 'pick');
    assert.equal(clip.clip.variant, 'slow');
    assert.equal(clip.clip.segments.filter((s) => s.kind === 'fill').length, 1);

    const view = service.query({ program: 'p-dig' });
    assert.deepEqual(view.channels.find((c) => c.key === key).supplementary, [[120, 240]]);
    assert.ok(view.announced.some((l) => l.kind === 'clip' && l.action === 'pick'));
  } finally {
    await teardown(ctx);
  }
});

test('回执不等于锁频；断线后旧播放点绕回不计入', async () => {
  const ctx = await setup(fixture1);
  const { service, ctl, fixture } = ctx;
  try {
    service.openProgram('p-dig');
    await ctl.call({ op: 'advance', to: 105 });
    await waitFor(() => delivered(service, fixture, 105));
    await ctl.call({ op: 'advance', to: 900 });
    const inj52 = await ctl.call({ op: 'inject', device: 'digital', kind: 'audio', body: { sender: 'L2', boot: 11, program: 'p-dig', variant: 'slow', seq: 52, duration: 120, codec: 'pcm16', data: 'BAgM' } });
    await waitFor(() => injected(service, 'digital', inj52.position));

    const dispatch = service.dispatchReceiver({ subscriber: 'group-3', program: 'p-dig', variant: 'slow', channel: '8', at: 931 });
    await waitFor(() => service.commands.get(dispatch.command)?.receipt);
    assert.equal(service.commands.get(dispatch.command).observed, false, '收下配置≠锁频');
    assert.ok(service.report().unverified.some((c) => c.id === dispatch.command));
    const injRelay = await ctl.call({ op: 'inject', device: 'playback', kind: 'relay', body: { bank: 'A', spare: 1, channel: '8', mode: 'active' } });
    await waitFor(() => injected(service, 'playback', injRelay.position) && service.commands.get(dispatch.command).observed);
    assert.ok(!service.report().unverified.some((c) => c.id === dispatch.command));

    await ctl.call({ op: 'isolate', device: 'ear-cabinet' });
    await waitFor(() => !service.links.get('ear-cabinet').online);
    const clip = service.emitClip({ subscriber: 'group-3', program: 'p-dig', action: 'pick', at: 1000 });
    assert.equal(clip.ok, true, '耳端断开，录放台仍实办领取');
    await waitFor(() => service.commands.get(clip.clip.command)?.receipt);

    await ctl.call({ op: 'connect', device: 'ear-cabinet' });
    await waitFor(() => service.links.get('ear-cabinet').online);
    await ctl.call({ op: 'restart', device: 'ear-cabinet' });
    await waitFor(() => service.links.get('ear-cabinet').online && service.links.get('ear-cabinet').knownBoot === 10);
    await waitFor(() => service.unknownIntervals.some((u) => u.device === 'ear-cabinet'));

    const injStale = await ctl.call({ op: 'inject', device: 'ear-cabinet', kind: 'ear', body: { subscriber: 'group-3', program: 'p-dig', variant: 'slow', boot: 9, locked: true, played: 8900, buffer: [8900, 10500] } });
    const injFresh = await ctl.call({ op: 'inject', device: 'ear-cabinet', kind: 'ear', body: { subscriber: 'group-3', program: 'p-dig', variant: 'slow', boot: 10, locked: true, played: 5760, buffer: [5760, 5760] } });
    await waitFor(() => injected(service, 'ear-cabinet', injStale.position) && injected(service, 'ear-cabinet', injFresh.position));
    assert.equal(service.subscribers.get('group-3').stale.length, 1, '旧代次播放点绕回被拒');
    const heard = service.heardRanges('group-3', 'p-dig', 'slow');
    assert.deepEqual(heard.heard, [[0, 360]], '新代次播到 360，与已交付一致');
  } finally {
    await teardown(ctx);
  }
});

test('换发射机不拼接；补录到位后才可交付', async () => {
  const ctx = await setup(fixture2);
  const { service, ctl, fixture } = ctx;
  try {
    service.openProgram('p-serve');
    await ctl.call({ op: 'advance', to: 80 });
    await waitFor(() => delivered(service, fixture, 80));
    assert.deepEqual(service.channels.get('p-serve|dialect|L1#4').coverage(), [[0, 240]], '序号回绕顺接');

    const refused = service.emitClip({ subscriber: 'group-5', program: 'p-serve', action: 'cut' });
    assert.equal(refused.reason, 'no-consent');

    await ctl.call({ op: 'advance', to: 110 });
    await ctl.call({ op: 'restart', device: 'digital' });
    await waitFor(() => service.links.get('digital').online && service.links.get('digital').knownBoot === 12);
    assert.equal(service.channels.get('p-serve|slow|L2#11').frozen, true);

    const inj0 = await ctl.call({ op: 'inject', device: 'digital', kind: 'audio', body: { sender: 'L2', boot: 12, program: 'p-serve', variant: 'slow', seq: 0, duration: 120, codec: 'pcm16', data: 'AQID' } });
    await waitFor(() => injected(service, 'digital', inj0.position));
    const spliced = service.emitClip({ subscriber: 'group-3', program: 'p-serve', action: 'cut', at: 120 });
    assert.equal(spliced.ok, false, '换了发射机不能用相同频道号拼上半课');
    assert.equal(spliced.tried.length, 2);

    service.continueListening({ subscriber: 'group-3', program: 'p-serve', households: 2, at: 130 });
    await ctl.call({ op: 'advance', to: 200 });
    const inj1 = await ctl.call({ op: 'inject', device: 'digital', kind: 'audio', body: { sender: 'L2', boot: 12, program: 'p-serve', variant: 'slow', seq: 1, duration: 180, codec: 'pcm16', data: 'BAUGCA==' } });
    await waitFor(() => injected(service, 'digital', inj1.position));
    const clip = service.emitClip({ subscriber: 'group-3', program: 'p-serve', action: 'cut', at: 210 });
    assert.equal(clip.ok, true);
    assert.equal(clip.clip.channel, 'p-serve|slow|L2#12');
    assert.deepEqual(clip.clip.range, [0, 300]);
    assert.deepEqual(service.query({ program: 'p-serve' }).channels.find((c) => c.key === 'p-serve|slow|L2#12').supplementary, [[120, 300]]);
  } finally {
    await teardown(ctx);
  }
});

test('续听方案：定向设备优先，备用窗口约束如实标注', async () => {
  const ctx = await setup(fixture1);
  const { service, ctl, fixture } = ctx;
  try {
    service.openProgram('p-dig');
    await ctl.call({ op: 'advance', to: 105 });
    await waitFor(() => delivered(service, fixture, 105));
    await ctl.call({ op: 'advance', to: 900 });
    const inj52 = await ctl.call({ op: 'inject', device: 'digital', kind: 'audio', body: { sender: 'L2', boot: 11, program: 'p-dig', variant: 'slow', seq: 52, duration: 120, codec: 'pcm16', data: 'BAgM' } });
    await waitFor(() => injected(service, 'digital', inj52.position));

    const plan1 = service.continueListening({ subscriber: 'group-3', program: 'p-dig', households: 3, at: 930 });
    assert.equal(plan1.option, 'directed-units');
    const box = plan1.steps.find((s) => s.action === 'box');
    assert.equal(box.status, 'pending-recording');
    assert.equal(box.listenable, false, '设备收下配置不等于可以听');

    await ctl.call({ op: 'advance', to: 1200 });
    const inj54 = await ctl.call({ op: 'inject', device: 'digital', kind: 'audio', body: { sender: 'L2', boot: 11, program: 'p-dig', variant: 'slow', seq: 54, duration: 360, codec: 'pcm16', data: 'BQYH' } });
    await waitFor(() => injected(service, 'digital', inj54.position));
    const plan2 = service.continueListening({ subscriber: 'group-3', program: 'p-dig', households: 3, at: 1200 });
    assert.equal(plan2.replay.mode, '错时回听');
    assert.ok(plan2.replay.end > fixture1.parameters.slots.windowEnd, '回放超出备用窗口');
    assert.ok(plan2.notes.some((n) => n.includes('备用窗口')));
    assert.equal(plan2.option, 'directed-units', '备用窗口装不下，定向设备可行');

    const crowded = service.continueListening({ subscriber: 'group-3', program: 'p-dig', households: 9, at: 1200 });
    assert.equal(crowded.option, 'none', '定向设备不足且备用窗口装不下时如实拒绝');
  } finally {
    await teardown(ctx);
  }
});

test('丢回执时回读补齐收件确认，重复 id 不重复执行', async () => {
  const ctx = await setup(fixture1);
  const { service, ctl, fixture } = ctx;
  try {
    service.openProgram('p-dig');
    await ctl.call({ op: 'advance', to: 105 });
    await waitFor(() => delivered(service, fixture, 105));
    await ctl.call({ op: 'drop-reply', device: 'playback' });
    const dispatch = service.dispatchReceiver({ subscriber: 'group-3', program: 'p-dig', variant: 'slow', channel: '8', at: 200 });
    const cmd = service.commands.get(dispatch.command);
    await waitFor(() => cmd.receipt, { label: '回读补齐回执' });
    const log = await ctl.call({ op: 'requests' });
    const sets = log.requests.filter((r) => r.request?.op === 'relay-set');
    assert.equal(sets.length, 1, '重复 id 在设备保留深度内返回原收件确认，不重复执行');
  } finally {
    await teardown(ctx);
  }
});
