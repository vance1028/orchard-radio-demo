// 本地无线讲解、旁路录放和实操领听服务。
// 只接设备端口，不接现场控制端；设备回执（accepted）只证明收到命令，
// 不代表实际锁频或可听，物理观测单独到来。
import { createConnection } from 'node:net';
import { createSocket } from 'node:dgram';
import { EventEmitter } from 'node:events';
import { encode, reader } from './equipment.mjs';

const HOST = '127.0.0.1';

// ---------- 区间工具（半开区间 [s, e)） ----------
export function mergeRanges(ranges) {
  const sorted = ranges.filter(([s, e]) => s < e).map(([s, e]) => [s, e]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out = [];
  for (const [s, e] of sorted) {
    const last = out[out.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
}

export function subtractRanges([s, e], covered) {
  const out = [];
  let cursor = s;
  for (const [cs, ce] of mergeRanges(covered)) {
    if (ce <= cursor) continue;
    if (cs > cursor) out.push([cursor, Math.min(cs, e)]);
    cursor = Math.max(cursor, ce);
    if (cursor >= e) break;
  }
  if (cursor < e) out.push([cursor, e]);
  return out;
}

export function intersectRanges([s, e], covered) {
  const out = [];
  for (const [cs, ce] of mergeRanges(covered)) {
    const a = Math.max(s, cs);
    const b = Math.min(e, ce);
    if (a < b) out.push([a, b]);
  }
  return out;
}

export function subtractRangeList(bases, covered) {
  return mergeRanges(bases.flatMap((base) => subtractRanges(base, covered)));
}

export function rangeLength(ranges) {
  return ranges.reduce((total, [s, e]) => total + (e - s), 0);
}

// ---------- 声道编号解绕 ----------
// 以已见最大未绕序号为参照，把原始 seq 解到 (ref-mod/2, ref+mod/2] 内：
// 65535 之后到 0 视为回绕顺接，53 之后到 52 视为迟到回填。
export function unwrapSeq(raw, reference, mod) {
  let delta = (((raw - (reference % mod)) % mod) + mod) % mod;
  if (delta > mod / 2) delta -= mod;
  return reference + delta;
}

// ---------- 声道 ----------
// 同一 program/variant 下由同一发射机同一代次送出的语段序列。
// 换了发射机或设备代次（boot）就是另一条声道，同频道号也不拼接。
export class Channel {
  constructor({ program, variant, sender, boot, device, seqMod }) {
    this.program = program;
    this.variant = variant;
    this.sender = sender;
    this.boot = boot;
    this.device = device;
    this.seqMod = seqMod;
    this.segments = new Map(); // 解绕序号 -> 语段
    this.nominal = null; // 直播标称段长（首段时长），用于估计缺口窗口
    this.frozen = false; // 发射机换代后冻结，只作档案，不再接收新段
  }

  get key() {
    return `${this.program}|${this.variant}|${this.sender}#${this.boot}`;
  }

  addSegment({ seq, duration, codec, position, at }, pendingFills = []) {
    const keys = [...this.segments.keys()].sort((a, b) => a - b);
    const unwrapped = keys.length === 0 ? seq : unwrapSeq(seq, keys[keys.length - 1], this.seqMod);
    if (this.segments.has(unwrapped)) return { status: 'duplicate', segment: this.segments.get(unwrapped) };
    if (keys.length === 0) this.nominal = duration;
    let tickStart;
    let estimated = false;
    let status;
    if (keys.length === 0) {
      tickStart = 0;
      status = 'live';
    } else if (unwrapped > keys[keys.length - 1]) {
      const last = this.segments.get(keys[keys.length - 1]);
      const missing = unwrapped - last.unwrapped - 1;
      tickStart = last.tickStart + last.duration + missing * this.nominal;
      estimated = missing > 0; // 缺口窗口按标称段长估计
      status = 'live';
    } else {
      // 迟到的回填段：锚定到缺口估计窗口，属补录；补录与现场解说未必同长
      status = 'fill';
      estimated = true;
      const prevKey = [...keys].reverse().find((k) => k < unwrapped);
      if (prevKey === undefined) {
        const next = this.segments.get(keys[0]);
        tickStart = next.tickStart - (keys[0] - unwrapped) * this.nominal;
      } else {
        const prev = this.segments.get(prevKey);
        tickStart = prev.tickStart + prev.duration + (unwrapped - prevKey - 1) * this.nominal;
      }
    }
    const tickEnd = tickStart + duration;
    // 应重新编码请求到达的在序段同样记为补录
    if (status === 'live' && pendingFills.some((w) => w.start < tickEnd && tickStart < w.end)) status = 'fill';
    const segment = { unwrapped, seq, tickStart, tickEnd, duration, kind: status, estimated, codec, source: { device: this.device, position, at } };
    this.segments.set(unwrapped, segment);
    return { status, segment };
  }

  orderedSegments() {
    return [...this.segments.values()].sort((a, b) => a.unwrapped - b.unwrapped);
  }

  holes() {
    const ordered = this.orderedSegments();
    const out = [];
    for (let i = 0; i + 1 < ordered.length; i += 1) {
      const a = ordered[i];
      const b = ordered[i + 1];
      if (b.unwrapped > a.unwrapped + 1) {
        out.push({ fromSeq: a.unwrapped + 1, toSeq: b.unwrapped - 1, start: a.tickEnd, end: b.tickStart, estimated: true });
      }
    }
    return out;
  }

  coverage() {
    return mergeRanges(this.orderedSegments().map((s) => [s.tickStart, s.tickEnd]));
  }

  // 取覆盖 [start, end) 的连续语段：时标不断档才算播放连续，缺口如实返回
  clipFor(start, end) {
    const hit = this.orderedSegments().filter((s) => s.tickStart < end && start < s.tickEnd);
    if (hit.length === 0) return { ok: false, missing: [[start, end]], segments: [] };
    const missing = [];
    let cursor = start;
    for (const seg of hit) {
      if (seg.tickStart > cursor) missing.push([cursor, Math.min(seg.tickStart, end)]);
      cursor = Math.max(cursor, seg.tickEnd);
      if (cursor >= end) break;
    }
    if (cursor < end) missing.push([cursor, end]);
    if (missing.length > 0) return { ok: false, missing: mergeRanges(missing), segments: hit };
    return { ok: true, segments: hit, range: [hit[0].tickStart, hit[hit.length - 1].tickEnd] };
  }
}

// ---------- 设备链路 ----------
class DeviceLink {
  constructor(service, id, address) {
    this.service = service;
    this.id = id;
    this.wire = address.wire;
    this.port = address.port;
    this.socket = null;
    this.online = false;
    this.detached = false;
    this.knownBoot = null; // 设备当前代次
    this.lastPosition = 0; // 已见最大位置（按设备各自计）
    this.reads = 0;
    this.seen = new Set(); // 去重：device:boot:position
  }

  connect() {
    if (this.detached) return;
    if (this.wire === 'udp') {
      const socket = createSocket('udp4');
      this.socket = socket;
      socket.on('error', () => {});
      socket.on('message', (buffer) => {
        let message;
        try { message = JSON.parse(buffer); } catch { return; }
        this.service.handleDeviceMessage(this, message);
      });
      socket.bind(0, HOST, () => this.hello());
      return;
    }
    const socket = createConnection({ port: this.port, host: HOST });
    this.socket = socket;
    const read = reader(this.wire, (message) => this.service.handleDeviceMessage(this, message));
    socket.on('data', (chunk) => {
      try { read(chunk); } catch { socket.destroy(); }
    });
    socket.on('error', () => {});
    socket.once('connect', () => this.hello());
    socket.once('close', () => {
      this.online = false;
      this.service.handleLinkDown(this);
      if (!this.detached) setTimeout(() => this.connect(), this.service.retryMs);
    });
  }

  hello() {
    this.sendRaw({ op: this.wire === 'udp' ? 'listen' : 'hello', id: `link:${this.id}` });
  }

  sendRaw(value) {
    try {
      const buffer = encode(value, this.wire);
      if (this.wire === 'udp') this.socket.send(buffer, this.port, HOST);
      else this.socket.write(buffer);
    } catch {
      // 链路已断，等重连后按原 id 补发
    }
  }

  close() {
    this.detached = true;
    if (!this.socket) return;
    if (this.wire === 'udp') this.socket.close();
    else this.socket.destroy();
  }
}

// ---------- 服务 ----------
export class GuideService extends EventEmitter {
  constructor({ parameters = {}, capabilities = {}, retryMs = 150 } = {}) {
    super();
    this.parameters = parameters;
    this.capabilities = capabilities; // 设备能力：reencode 表示可请重新编码（新机）
    this.retryMs = retryMs;
    this.seqMod = parameters.audio?.seqMod ?? 65536;
    this.samplesPerTick = (parameters.audio?.freq ?? 16000) / 1000;
    this.clock = 0; // 场景时钟：取所见来件 at 与主机操作 at 的最大值
    this.links = new Map();
    this.programs = new Map();
    this.actions = new Map(); // program -> 动作日志
    this.channels = new Map(); // 声道键 -> Channel
    this.subscribers = new Map();
    this.relays = new Map(); // 频道号 -> 实际锁频观测
    this.commands = new Map(); // id -> 命令台账（回执与观测分列）
    this.knownHoles = new Map();
    this.pendingReencode = new Map(); // 声道键 -> 待补录窗口
    this.unknownIntervals = []; // 回读 gap 标记的不可见区间
    this.staleSegments = [];
    this.suspiciousSegments = [];
    this.strayReceipts = [];
    this.invalid = [];
    this.ledger = []; // 已经对外说过的范围
    this.plans = [];
    this.clips = [];
    this.directed = { total: parameters.slots?.directedUnits ?? 0, assigned: new Map() };
  }

  // ---------- 设备接入 ----------
  // 每场（每次 attach）有独立的场景时钟；台账与计划中的 at 按本场时钟解释
  attach(address, devices) {
    if (this.links.size > 0) throw new Error('先 detach 再 attach');
    this.clock = 0;
    for (const profile of devices) {
      const link = new DeviceLink(this, profile.id, address.devices[profile.id]);
      this.links.set(profile.id, link);
      link.connect();
    }
  }

  detach() {
    for (const link of this.links.values()) link.close();
    this.links.clear();
  }

  updateParameters(parameters) {
    this.parameters = parameters;
    this.seqMod = parameters.audio?.seqMod ?? this.seqMod;
    if (parameters.audio?.freq) this.samplesPerTick = parameters.audio.freq / 1000;
    this.directed.total = parameters.slots?.directedUnits ?? this.directed.total;
  }

  // UDP 设备重上线后需重新 listen；TCP 断链会自动重连
  syncDevice(id) {
    const link = this.links.get(id);
    if (!link) throw new Error(`未知设备 ${id}`);
    link.hello();
  }

  whenOnline(id) {
    const link = this.links.get(id);
    if (link?.online) return Promise.resolve();
    return new Promise((resolve) => {
      const check = (seen) => {
        if (seen === id) {
          this.off('device-online', check);
          resolve();
        }
      };
      this.on('device-online', check);
    });
  }

  whenAllOnline() {
    return Promise.all([...this.links.keys()].map((id) => this.whenOnline(id)));
  }

  handleLinkDown(link) {
    this.emit('device-down', link.id);
  }

  handleDeviceMessage(link, message) {
    if (message.type === 'online') {
      const previousBoot = link.knownBoot;
      this.noteBoot(link, message.boot);
      link.online = true;
      link.retained = message.retained;
      // 回读：按启动周期和位置补漏；代次不符会得到 gap，宁可标未知也不编造
      const request = { op: 'read', id: `read:${link.id}:${++link.reads}`, after: previousBoot == null ? 0 : link.lastPosition };
      if (previousBoot != null) request.boot = previousBoot;
      link.sendRaw(request);
      this.flushCommands(link);
      this.emit('device-online', link.id);
      return;
    }
    if (message.type === 'read') {
      this.noteBoot(link, message.boot);
      if (message.gap) this.unknownIntervals.push({ device: link.id, boot: message.boot, at: this.clock });
      for (const notice of message.notice ?? []) this.ingest(link, notice);
      for (const receipt of message.recent ?? []) this.reconcileReceipt(receipt);
      this.emit('read-back', link.id);
      return;
    }
    if (message.type === 'accepted') {
      this.reconcileReceipt(message);
      return;
    }
    if (message.type === 'invalid') {
      this.invalid.push({ device: link.id, at: this.clock });
      return;
    }
    if (message.kind) this.ingest(link, message);
  }

  noteBoot(link, boot) {
    if (boot == null) return;
    if (link.knownBoot != null && link.knownBoot !== boot) this.handleBootChange(link, link.knownBoot, boot);
    link.knownBoot = boot;
  }

  // 设备换代：旧代次声道冻结成档案；旧代次的重编码请求作废；
  // 其余未观测命令的回执随之失效，按原 id 向新代次补发（设备幂等）。
  // 位置按代次计，换代后重新累计。
  handleBootChange(link, oldBoot, newBoot) {
    link.lastPosition = 0;
    for (const channel of this.channels.values()) {
      if (channel.device === link.id && channel.boot === oldBoot) channel.frozen = true;
    }
    for (const cmd of this.commands.values()) {
      if (cmd.device !== link.id || cmd.observed) continue;
      if (cmd.op === 'reencode') {
        cmd.cancelled = 'transmitter-changed';
      } else if (cmd.receipt && cmd.receipt.boot === oldBoot) {
        cmd.superseded = { boot: oldBoot, at: this.clock };
        cmd.receipt = null;
      }
    }
    this.emit('boot-changed', { device: link.id, oldBoot, newBoot });
  }

  reconcileReceipt(receipt) {
    this.clock = Math.max(this.clock, receipt.at ?? 0);
    const cmd = this.commands.get(receipt.id);
    if (!cmd) {
      this.strayReceipts.push(receipt);
      return;
    }
    if (!cmd.receipt) cmd.receipt = { at: receipt.at, boot: receipt.boot };
    this.emit('receipt', cmd);
  }

  ingest(link, message) {
    const key = `${message.device}:${message.boot}:${message.position}`;
    if (link.seen.has(key)) return;
    link.seen.add(key);
    link.lastPosition = Math.max(link.lastPosition, message.position);
    this.noteBoot(link, message.boot);
    this.clock = Math.max(this.clock, message.at ?? 0);
    switch (message.kind) {
      case 'audio': this.ingestAudio(link, message); break;
      case 'action': this.ingestAction(message); break;
      case 'ear': this.ingestEar(link, message); break;
      case 'relay': this.ingestRelay(message); break;
      default: break;
    }
  }

  ingestAudio(link, message) {
    const body = message.body;
    if (body.boot !== message.boot) {
      // 负载自报代次与设备代次不符：不入覆盖，留档备查
      this.suspiciousSegments.push({ device: message.device, position: message.position, at: message.at, reason: '负载代次与设备代次不符' });
      return;
    }
    const key = `${body.program}|${body.variant}|${body.sender}#${body.boot}`;
    let channel = this.channels.get(key);
    if (!channel) {
      channel = new Channel({ program: body.program, variant: body.variant, sender: body.sender, boot: body.boot, device: message.device, seqMod: this.seqMod });
      this.channels.set(key, channel);
    }
    if (channel.frozen) {
      this.staleSegments.push({ channel: key, position: message.position, at: message.at });
      return;
    }
    const pending = this.pendingReencode.get(key) ?? [];
    const { status, segment } = channel.addSegment(
      { seq: body.seq, duration: body.duration, codec: body.codec, position: message.position, at: message.at },
      pending,
    );
    if (status === 'duplicate') return;
    for (const hole of channel.holes()) {
      const holeId = `${key}:${hole.fromSeq}-${hole.toSeq}`;
      if (!this.knownHoles.has(holeId)) {
        this.knownHoles.set(holeId, { channel: key, ...hole, detectedAt: this.clock, state: 'open' });
        // 只有检测到缺帧，且设备具备重编码能力（新机），才请设备重新编码
        if (this.capabilities[message.device]?.reencode) {
          this.requestReencode(channel, hole.start, hole.end, `seq:${hole.fromSeq}-${hole.toSeq}`);
        }
      }
    }
    for (const hole of this.knownHoles.values()) {
      if (hole.channel === key && hole.state === 'open' && segment.unwrapped >= hole.fromSeq && segment.unwrapped <= hole.toSeq) {
        hole.state = 'filled';
        hole.filledAt = message.at;
      }
    }
    if (segment.kind === 'fill') {
      // 补录实际到达，对应的重编码命令才算被观测；仅仅被收下不算
      for (const window of pending) {
        if (window.start < segment.tickEnd && segment.tickStart < window.end) {
          const cmd = this.commands.get(window.id);
          if (cmd) cmd.observed = true;
        }
      }
    }
    this.emit('segment', { channel, segment });
  }

  ingestAction(message) {
    const body = message.body;
    const list = this.actions.get(body.program) ?? [];
    if (!list.some((a) => a.name === body.name && a.startTick === body.startTick)) {
      list.push({ station: body.station, name: body.name, startTick: body.startTick, endTick: body.endTick, at: message.at, source: { device: message.device, position: message.position } });
      list.sort((a, b) => a.startTick - b.startTick);
      this.actions.set(body.program, list);
    }
  }

  ingestEar(link, message) {
    const body = message.body;
    const sub = this.subscriber(body.subscriber);
    // 只有当前设备代次、且负载自报代次一致的上报才可采信；
    // 旧代次的播放点绕回不能当成新课已听
    const creditable = message.boot === link.knownBoot && body.boot === message.boot;
    const report = {
      at: message.at,
      program: body.program,
      variant: body.variant,
      locked: body.locked === true,
      playedTicks: body.played / this.samplesPerTick,
      bufferTicks: Array.isArray(body.buffer) ? body.buffer.map((v) => v / this.samplesPerTick) : null,
      deviceBoot: message.boot,
      bodyBoot: body.boot,
      creditable,
      source: { device: message.device, position: message.position },
    };
    sub.reports.push(report);
    if (!creditable) sub.stale.push(report);
    this.emit('ear', report);
  }

  ingestRelay(message) {
    const body = message.body;
    const list = this.relays.get(body.channel) ?? [];
    list.push({ mode: body.mode, bank: body.bank, spare: body.spare, at: message.at, source: { device: message.device, position: message.position } });
    this.relays.set(body.channel, list);
    if (body.mode === 'active') {
      for (const cmd of this.commands.values()) {
        if (cmd.op === 'relay-set' && cmd.body.channel === body.channel) cmd.observed = true;
      }
    }
  }

  // ---------- 命令台账 ----------
  enqueueCommand(device, op, body, id) {
    if (!this.links.has(device)) throw new Error(`未知设备 ${device}`);
    const existing = this.commands.get(id);
    if (existing) {
      if (existing.op !== op || JSON.stringify(existing.body) !== JSON.stringify(body)) {
        throw new Error(`命令编号含义冲突: ${id}`);
      }
      return existing; // 同 id 同含义：幂等
    }
    const cmd = {
      id, device, op, body, sends: [], receipt: null, observed: false,
      needsObservation: op !== 'queue-clip', // queue-clip 的内容在交付覆盖内已核实
      superseded: null, cancelled: null,
    };
    this.commands.set(id, cmd);
    this.trySend(cmd);
    return cmd;
  }

  trySend(cmd) {
    if (cmd.cancelled) return;
    const link = this.links.get(cmd.device);
    if (link?.online) {
      link.sendRaw({ op: cmd.op, id: cmd.id, ...cmd.body });
      cmd.sends.push(this.clock);
    }
  }

  flushCommands(link) {
    for (const cmd of this.commands.values()) {
      if (cmd.device === link.id && !cmd.receipt) this.trySend(cmd);
    }
  }

  requestReencode(channel, start, end, ref) {
    const id = `reencode:${channel.key}:${ref}`;
    const cmd = this.enqueueCommand(channel.device, 'reencode', {
      program: channel.program, variant: channel.variant, sender: channel.sender, boot: channel.boot, start, end,
    }, id);
    const list = this.pendingReencode.get(channel.key) ?? [];
    if (!list.some((w) => w.id === id)) {
      list.push({ start, end, id });
      this.pendingReencode.set(channel.key, list);
    }
    return cmd;
  }

  // ---------- 查询 ----------
  subscriber(id) {
    let sub = this.subscribers.get(id);
    if (!sub) {
      sub = { id, reports: [], stale: [] };
      this.subscribers.set(id, sub);
    }
    return sub;
  }

  channelsFor(program, variant = null) {
    return [...this.channels.values()].filter((ch) => ch.program === program && (variant == null || ch.variant === variant));
  }

  currentChannel(program, variant) {
    const live = this.channelsFor(program, variant).filter((ch) => !ch.frozen);
    if (!live.length) return null;
    return live.sort((a, b) => b.boot - a.boot)[0];
  }

  // 该组实际同意听取的语言：以最新一条可采信上报的锁频声道为准
  consentOf(subscriberId, program) {
    const sub = this.subscribers.get(subscriberId);
    const reports = (sub?.reports ?? []).filter((r) => r.creditable && r.program === program);
    const latest = reports[reports.length - 1];
    if (!latest || !latest.locked) return null;
    return { variant: latest.variant, at: latest.at };
  }

  deliveredBefore(program, variant, at) {
    const ranges = [];
    for (const ch of this.channelsFor(program, variant)) {
      for (const seg of ch.orderedSegments()) {
        if (seg.source.at <= at) ranges.push([seg.tickStart, seg.tickEnd]);
      }
    }
    return mergeRanges(ranges);
  }

  // 已听 = 锁频上报的播放点 ∩ 上报时刻实际已交付的覆盖。
  // 收音收到连续包不等于家庭组听到了完整的动作；缓存范围不算已播。
  heardRanges(subscriberId, program, variant) {
    const sub = this.subscribers.get(subscriberId);
    const claims = (sub?.reports ?? []).filter((r) => r.creditable && r.locked && r.program === program && r.variant === variant);
    const heard = [];
    for (const claim of claims) {
      heard.push(...intersectRanges([0, claim.playedTicks], this.deliveredBefore(program, variant, claim.at)));
    }
    const claimed = mergeRanges(claims.map((c) => [0, c.playedTicks]));
    const deliveredEver = mergeRanges(this.channelsFor(program, variant).flatMap((ch) => ch.coverage()));
    return { heard: mergeRanges(heard), claimed, claimedUnverified: subtractRangeList(claimed, deliveredEver) };
  }

  relayObservations(channel) {
    return this.relays.get(channel) ?? [];
  }

  stamp(at) {
    if (at != null) this.clock = Math.max(this.clock, at);
    return this.clock;
  }

  // ---------- 主持人操作 ----------
  // 开新节目
  openProgram(program, at = null) {
    at = this.stamp(at);
    if (!this.programs.has(program)) {
      this.programs.set(program, { id: program, openedAt: at });
      this.ledger.push({ at, kind: 'open-program', program, listenable: false });
    }
    return this.programs.get(program);
  }

  // 派出接收器：配置录放台转发并尽量指派预先确认的定向音频设备。
  // 回执只代表设备收下配置，实际锁频以 relay 观测为准。
  dispatchReceiver({ subscriber, program, variant, channel, at = null }) {
    at = this.stamp(at);
    let unit = this.directed.assigned.get(subscriber) ?? null;
    if (!unit && this.directed.assigned.size < this.directed.total) {
      unit = `dir-${this.directed.assigned.size + 1}`;
      this.directed.assigned.set(subscriber, unit);
    }
    const cmd = this.enqueueCommand('playback', 'relay-set', { program, variant, channel, subscriber }, `relay:${program}:${channel}:${subscriber}`);
    if (this.relayObservations(channel).some((o) => o.mode === 'active')) cmd.observed = true;
    const status = cmd.observed ? 'locked' : cmd.receipt ? 'accepted-not-locked' : 'pending';
    this.ledger.push({ at, kind: 'dispatch', program, variant, channel, subscriber, unit, status, listenable: false });
    return { subscriber, unit, command: cmd.id, status };
  }

  // 频道失效/续听办理：如实反映实际覆盖了哪些先前内容、后面还有哪段能办
  continueListening({ subscriber, program, households = 1, at = null }) {
    at = this.stamp(at);
    const consent = this.consentOf(subscriber, program);
    const variant = consent?.variant ?? null;
    const actions = this.actions.get(program) ?? [];
    const { heard } = variant ? this.heardRanges(subscriber, program, variant) : { heard: [] };
    const policy = this.parameters.policy ?? {};
    const slots = this.parameters.slots ?? {};
    const requests = this.parameters.requests ?? {};
    const steps = [];
    for (const action of actions) {
      const missing = subtractRanges([action.startTick, action.endTick], heard);
      if (missing.length === 0) {
        steps.push({ action: action.name, range: [action.startTick, action.endTick], status: 'heard', listenable: true });
        continue;
      }
      if (!variant) {
        for (const range of missing) steps.push({ action: action.name, range, status: 'no-consent', listenable: false });
        continue;
      }
      const channels = this.channelsFor(program, variant).sort((a, b) => (a.frozen - b.frozen) || (b.boot - a.boot));
      const deliveredAny = mergeRanges(channels.flatMap((ch) => ch.coverage()));
      for (const [s, e] of missing) {
        for (const [cs, ce] of intersectRanges([s, e], deliveredAny)) {
          const channel = channels.find((ch) => ch.clipFor(cs, ce).ok);
          if (channel) {
            const step = { action: action.name, range: [cs, ce], status: 'catch-up', listenable: true, channel: channel.key };
            if (channel.frozen) step.note = '来自已换代发射机的档案';
            steps.push(step);
          } else {
            steps.push({ action: action.name, range: [cs, ce], status: 'unavailable', listenable: false, note: '覆盖横跨多条声道，不能拼接' });
          }
        }
        for (const [gs, ge] of subtractRanges([s, e], deliveredAny)) {
          const current = this.currentChannel(program, variant);
          if (current && this.capabilities[current.device]?.reencode) {
            const cmd = this.requestReencode(current, gs, ge, `tick:${gs}-${ge}`);
            steps.push({ action: action.name, range: [gs, ge], status: 'pending-recording', listenable: false, request: cmd.id, note: '设备收下配置不等于可以听' });
          } else {
            steps.push({ action: action.name, range: [gs, ge], status: 'unavailable', listenable: false });
          }
        }
      }
    }
    const replayRanges = mergeRanges(steps.filter((s) => s.status !== 'heard').map((s) => s.range));
    const replayLen = rangeLength(replayRanges);
    const delay = policy.sameActionMaxDelayMs ?? Infinity;
    const deferred = replayRanges.some(([s, e]) => actions.some((a) => a.startTick < e && s < a.endTick && at - a.endTick > delay));
    const replay = replayLen > 0 ? { start: at, end: at + replayLen, mode: deferred ? '错时回听' : '同步补听' } : null;
    const notes = [];
    const directedTotal = slots.directedUnits ?? 0;
    const backupFree = slots.backupFree ?? 0;
    const windowEnd = slots.windowEnd ?? Infinity;
    const nextStart = requests.nextStart ?? null;
    const nextLatest = requests.nextLatest ?? Infinity;
    let option;
    if (!replay) {
      option = 'settled';
    } else if (households <= directedTotal) {
      // 方案二：定向设备先听独立段，备用发射留给下一场，缺口用错时回听协调
      option = 'directed-units';
      notes.push(`慢速听众 ${households} 户接入预先确认的定向设备（共 ${directedTotal} 台），先听独立段`);
      if (nextStart != null) notes.push(`备用发射机留给 ${nextStart} 进场的下一场`);
      if (replay.end > windowEnd) notes.push(`回放排程到 ${replay.end}，超出备用窗口 ${windowEnd}，定向设备不占用备用档`);
    } else if (backupFree >= 1 && replay.end <= windowEnd) {
      // 方案一：退回直播常规组的独立快译，慢速放备用档
      option = 'backup-transmitter';
      notes.push('定向设备不足，退回直播常规组的独立快译，慢速放备用档');
      if (nextStart != null) notes.push(`下一场只能在 ${nextStart}–${windowEnd} 之间复用同一设备`);
    } else {
      option = 'none';
      notes.push('定向设备与备用窗口都不足以安排回听');
    }
    if (replay && replay.end > nextLatest) notes.push(`回放结束 ${replay.end} 晚于可约末班 ${nextLatest}，需要另行协调`);
    const plan = { subscriber, program, at, households, variant, heard, steps, replay, option, notes };
    this.plans.push(plan);
    this.ledger.push({
      at, kind: 'plan', program, subscriber,
      listenable: steps.filter((s) => s.listenable && s.status !== 'heard').map((s) => s.range),
      pending: steps.filter((s) => !s.listenable).map((s) => s.range),
    });
    return plan;
  }

  // 实际发出可回听的内容：播放连续、语段边界、动作标识、该组同意的语言，缺一不可
  emitClip({ subscriber, program, action, at = null }) {
    at = this.stamp(at);
    const consent = this.consentOf(subscriber, program);
    if (!consent) {
      return { ok: false, reason: 'no-consent', detail: '该组没有锁频上报，无法认定其实际同意听取的语言' };
    }
    const act = (this.actions.get(program) ?? []).find((a) => a.name === action);
    if (!act) return { ok: false, reason: 'unknown-action' };
    const variant = consent.variant;
    const clipId = `clip:${program}:${action}:${variant}:${subscriber}`;
    const existing = this.clips.find((c) => c.id === clipId);
    if (existing) return { ok: true, clip: existing, duplicate: true };
    const candidates = this.channelsFor(program, variant).sort((a, b) => (a.frozen - b.frozen) || (b.boot - a.boot));
    let best = null;
    for (const channel of candidates) {
      const result = channel.clipFor(act.startTick, act.endTick);
      if (result.ok) {
        const clip = {
          id: clipId, program, action, variant, channel: channel.key, range: result.range, at,
          segments: result.segments.map((s) => ({ seq: s.seq, ticks: [s.tickStart, s.tickEnd], kind: s.kind, source: s.source })),
        };
        const cmd = this.enqueueCommand('playback', 'queue-clip', { clipId, program, action, variant, range: result.range, channel: channel.key }, clipId);
        clip.command = cmd.id;
        this.clips.push(clip);
        this.ledger.push({ at, kind: 'clip', program, variant, action, range: result.range, subscriber, listenable: true });
        return { ok: true, clip };
      }
      if (!best || rangeLength(result.missing) < rangeLength(best.result.missing)) best = { channel, result };
    }
    return {
      ok: false, reason: 'gap', variant,
      missing: best?.result.missing ?? [[act.startTick, act.endTick]],
      tried: candidates.map((ch) => ({ key: ch.key, frozen: ch.frozen, coverage: ch.coverage() })),
    };
  }

  // 点播前后查得到来源和缺口
  channelView(channel) {
    return {
      key: channel.key, variant: channel.variant, sender: channel.sender, boot: channel.boot,
      device: channel.device, frozen: channel.frozen, nominal: channel.nominal,
      coverage: channel.coverage(), holes: channel.holes(),
      supplementary: channel.orderedSegments().filter((s) => s.kind === 'fill').map((s) => [s.tickStart, s.tickEnd]),
      pendingFills: this.pendingReencode.get(channel.key) ?? [],
      segments: channel.orderedSegments().map((s) => ({ seq: s.seq, ticks: [s.tickStart, s.tickEnd], kind: s.kind, estimated: s.estimated, source: s.source })),
    };
  }

  query({ program }) {
    const subscribers = {};
    for (const sub of this.subscribers.values()) {
      if (!sub.reports.some((r) => r.program === program)) continue;
      const consent = this.consentOf(sub.id, program);
      const variant = consent?.variant ?? null;
      const heard = variant ? this.heardRanges(sub.id, program, variant) : { heard: [], claimed: [], claimedUnverified: [] };
      const latest = sub.reports.filter((r) => r.creditable && r.program === program).at(-1);
      subscribers[sub.id] = {
        consent: variant,
        heard: heard.heard,
        claimedUnverified: heard.claimedUnverified,
        buffered: latest?.bufferTicks ?? null,
        staleReports: sub.stale.filter((r) => r.program === program).length,
      };
    }
    return {
      program,
      openedAt: this.programs.get(program)?.openedAt ?? null,
      actions: this.actions.get(program) ?? [],
      channels: this.channelsFor(program).map((ch) => this.channelView(ch)),
      holes: [...this.knownHoles.values()].filter((h) => h.channel.startsWith(`${program}|`)),
      subscribers,
      clips: this.clips.filter((c) => c.program === program),
      announced: this.ledger.filter((l) => l.program === program),
    };
  }

  // 辨别：节目真正交付的声道、补录、以及原来已经对外说过的范围
  report() {
    const commands = [...this.commands.values()].map((c) => ({
      id: c.id, device: c.device, op: c.op, sends: c.sends, receipt: c.receipt,
      observed: c.observed, needsObservation: c.needsObservation,
      superseded: c.superseded, cancelled: c.cancelled,
    }));
    return {
      generatedAt: this.clock,
      programs: Object.fromEntries([...this.programs.keys()].map((p) => [p, this.query({ program: p })])),
      plans: this.plans,
      clips: this.clips,
      commands,
      unverified: commands.filter((c) => c.needsObservation && !c.observed && !c.cancelled),
      unknownIntervals: this.unknownIntervals,
      staleSegments: this.staleSegments,
      suspiciousSegments: this.suspiciousSegments,
      announcedExternally: this.ledger,
      directed: { total: this.directed.total, assigned: Object.fromEntries(this.directed.assigned) },
    };
  }
}

export async function waitFor(predicate, { timeout = 4000, step = 5, label = '条件' } = {}) {
  const stop = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() > stop) throw new Error(`等待超时: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, step));
  }
}
