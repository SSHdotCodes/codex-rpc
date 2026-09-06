'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const script = path.resolve(__dirname, '../codex-rpc.js');
const source = fs.readFileSync(script, 'utf8');
const secret = 'private-project-do-not-publish';

// Run the real CLI with an isolated home, simulated IPC, and controllable
// timers/process probes. No test can contact Discord or launch a real daemon.
function cli(t, args, config, platform = 'linux', existingPid = 0) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-rpc-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const configPath = path.join(home, '.codex-rpc.json');
  if (config !== undefined) {
    fs.writeFileSync(configPath, typeof config === 'string' ? config : JSON.stringify(config));
  }
  if (existingPid) fs.writeFileSync(path.join(home, '.codex-rpc.pid'), String(existingPid));
  const sessions = path.join(home, '.codex', 'sessions');
  const day = path.join(sessions, '2026', '09', '05');
  fs.mkdirSync(day, { recursive: true });
  let now = Date.now();
  class ClockDate extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  const timestamp = new ClockDate().toISOString();
  const rollout = path.join(day, `rollout-${secret}.jsonl`);
  fs.writeFileSync(rollout, [
    { type: 'session_meta', timestamp, payload: { cwd: `/work/${secret}`, timestamp } },
    { type: 'turn_context', timestamp, payload: { model: 'secret-model' } },
    { type: 'event_msg', timestamp, payload: { type: 'task_started' } },
    { type: 'event_msg', timestamp, payload: { type: 'token_count',
      info: { total_token_usage: { total_tokens: 106000000000 } },
      rate_limits: { primary: { used_percent: 33 } } } },
  ].map(j => JSON.stringify(j)).join('\n') + '\n');

  const reads = [], logs = [], intervals = [], timeouts = [], sockets = [], commands = [];
  const proc = new EventEmitter();
  Object.assign(proc, {
    argv: [process.execPath, script, ...args],
    env: { CODEX_HOME: path.join(home, '.codex'), TMPDIR: home, APPDATA: home },
    execPath: process.execPath, platform, pid: 424242, versions: process.versions,
    getuid: () => 501,
    kill: pid => {
      if (pid === existingPid) { commands.push(['kill', pid]); return; }
      throw new Error('no real process');
    },
    exit: () => { throw new Error('simulated exit'); },
  });
  let running = true;
  const mockedFs = new Proxy(fs, {
    get(target, key) {
      if (['readFileSync', 'readdirSync', 'openSync', 'statSync', 'existsSync'].includes(key)) {
        return (file, ...rest) => {
          reads.push(String(file));
          if (key === 'statSync' && String(file).endsWith('discord-ipc-0')) {
            return { isSocket: () => true };
          }
          return target[key](file, ...rest);
        };
      }
      return target[key];
    },
  });
  const mockedNet = {
    createConnection() {
      const sock = new EventEmitter();
      sock.frames = [];
      sock.write = buf => sock.frames.push(JSON.parse(buf.subarray(8).toString()));
      sockets.push(sock);
      return sock;
    },
  };
  const mockedChild = {
    execFile(command, argv, options, cb) {
      commands.push([command, ...argv]);
      cb(null, running ? '/Applications/Codex.app/Contents/MacOS/Codex\n' : 'other-app\n');
    },
    execFileSync(command, argv) {
      commands.push([command, ...argv]);
      return argv[0] === 'prefix' ? path.join(home, 'npm-global') : '';
    },
    execSync() { throw new Error('unexpected shell execution'); },
    spawn(command, argv) {
      commands.push([command, ...argv]);
      return { pid: 424243, unref() {} };
    },
  };
  const module = { exports: {} };
  const requireMock = name => ({ fs: mockedFs, net: mockedNet,
    os: { homedir: () => home }, child_process: mockedChild }[name] || require(name));
  requireMock.main = module;
  const context = vm.createContext({
    require: requireMock, module, __filename: script, process: proc, Buffer, Date: ClockDate,
    console: { log: (...a) => logs.push(a.join(' ')), error: (...a) => logs.push(a.join(' ')),
      warn: (...a) => logs.push(a.join(' ')) },
    setInterval: (fn, ms) => { intervals.push({ fn, ms }); return intervals.length; },
    clearInterval() {},
    setTimeout: (fn, ms) => { timeouts.push({ fn, ms }); return timeouts.length; },
  });
  try { vm.runInContext(source, context, { filename: script }); }
  catch (err) { if (err.message !== 'simulated exit') throw err; }
  const ready = (sock = sockets.at(-1)) => {
    sock.emit('connect');
    const data = Buffer.from(JSON.stringify({ evt: 'READY' }));
    const frame = Buffer.alloc(data.length + 8);
    frame.writeInt32LE(1, 0);
    frame.writeInt32LE(data.length, 4);
    data.copy(frame, 8);
    sock.emit('data', frame);
    return sock;
  };
  return { context, home, configPath, logs, reads, intervals, timeouts, commands,
    proc, sockets, ready, setRunning: value => { running = value; },
    advance: ms => { now += ms; },
    append: event => fs.appendFileSync(rollout,
      JSON.stringify({ timestamp: new ClockDate().toISOString(), ...event }) + '\n'),
    sessionReads: () => reads.filter(p => p.startsWith(sessions)),
    activities: () => sockets.flatMap(s => s.frames).filter(f => f.cmd === 'SET_ACTIVITY'),
  };
}

function assertPrivate(activity) {
  assert.doesNotMatch(JSON.stringify(activity), /private-project|demo-project|secret-custom-details/);
  assert.match(activity.assets.large_image, /\/(thinking|coding|sleeping)\.gif\?v=2$/);
  assert.equal(activity.assets.small_text, 'Codex CLI');
  assert.match(activity.assets.large_text, /^Codex /);
  assert.notEqual(activity.state, '🔒 Private mode');
  assert.ok(activity.timestamps.start > 0);
}

test('new, legacy, malformed, and non-boolean configurations default to private', t => {
  for (const config of [undefined, {}, '{broken', { showTokens: true, showModel: true },
    ...[null, 0, '', 'false'].map(privateMode => ({ privateMode }))]) {
    const app = cli(t, ['run'], config);
    app.ready();
    const activity = app.activities().at(-1).args.activity;
    assertPrivate(activity);
    assert.equal(activity.state, '🧠 Thinking… · 106B tokens');
    assert.equal(activity.details, 'secret-model');
    assert.equal(activity.assets.large_text, 'Codex is pondering • 33% of 5h limit used');
    assert.ok(app.sessionReads().length > 0, 'live animations and tokens need local session detection');
    assert.doesNotMatch(app.logs.join('\n'), new RegExp(secret));
  }
});

test('every state keeps its animation and metrics while project and custom details are redacted', t => {
  const app = cli(t, ['help']);
  const pairs = JSON.parse(vm.runInContext(`JSON.stringify(Object.keys(STATES).map((state, i) =>
    [true, false].map(privateMode => activityFor({ ...DEFAULTS, privateMode, details: 'secret-custom-details' }, state,
      { cwd: '/work/${secret}', model: 'secret-model', limitPct: 33,
        title: '${secret}', prompt: '${secret}' }, Date.now() + i * 1000, 106000000000))))`, app.context));
  for (const [privateActivity, publicActivity] of pairs) {
    assertPrivate(privateActivity);
    assert.equal(privateActivity.details, 'secret-model');
    assert.equal(publicActivity.details, `secret-custom-details · ${secret} · secret-model`);
    publicActivity.details = 'secret-model';
    publicActivity.assets.large_text = publicActivity.assets.large_text.replace(` • ${secret}`, '');
    assert.deepEqual(privateActivity, publicActivity, 'only subject-related text should change');
  }
});

test('explicit opt-out restores state, project, model, usage, hover, and timer', t => {
  for (const [args, config] of [[['run'], { privateMode: false }], [['run', '--no-private'], {}]]) {
    const app = cli(t, args, config);
    app.ready();
    const activity = app.activities().at(-1).args.activity;
    assert.match(activity.details, new RegExp(`${secret} · secret-model`));
    assert.equal(activity.state, '🧠 Thinking… · 106B tokens');
    assert.match(activity.assets.large_text, /Codex is pondering.*33% of 5h limit used/);
    assert.match(activity.assets.large_image, /thinking\.gif/);
    assert.ok(activity.timestamps.start > 0);
    assert.ok(app.sessionReads().length > 0);
  }
});

test('private flag overrides an opted-out config and the last privacy flag wins', t => {
  for (const args of [['run', '--private'], ['run', '--no-private', '--private']]) {
    const app = cli(t, args, { privateMode: false });
    app.ready();
    assertPrivate(app.activities().at(-1).args.activity);
    assert.equal(JSON.parse(fs.readFileSync(app.configPath)).privateMode, false,
      'foreground flags must not change saved preferences');
  }
  const app = cli(t, ['run', '--private', '--no-private']);
  app.ready();
  assert.match(app.activities().at(-1).args.activity.details, new RegExp(secret));
});

test('default dry run and status report live state and tokens without project details', t => {
  for (const args of [['run', '--dry'], ['status'], ['status', '--follow']]) {
    const app = cli(t, args);
    assert.ok(app.sessionReads().length > 0);
    assert.equal(app.sockets.length, 0);
    assert.match(app.logs.join('\n'), /project details hidden/);
    assert.match(app.logs.join('\n'), /106B/);
    assert.match(app.logs.join('\n'), /thinking/);
    assert.doesNotMatch(app.logs.join('\n'), /private-project/);
  }
  const app = cli(t, ['status', '--no-private']);
  assert.match(app.logs.join('\n'), new RegExp(secret));
});

test('demo and manual states cannot bypass privacy', t => {
  const demo = cli(t, ['demo']);
  demo.ready();
  const cycle = demo.intervals.find(i => i.ms === 12000);
  for (let i = 0; i < 10; i++) cycle.fn();
  for (const frame of demo.activities()) assertPrivate(frame.args.activity);
  const manual = cli(t, ['set', 'success']);
  manual.ready();
  assertPrivate(manual.activities().at(-1).args.activity);
  const publicDemo = cli(t, ['demo', '--no-private']);
  publicDemo.ready();
  assert.match(publicDemo.activities().at(-1).args.activity.details, /demo-project/);
});

test('background privacy flags persist on all supported platforms without losing settings', t => {
  for (const platform of ['linux', 'darwin', 'win32']) {
    for (const flag of ['--private', '--no-private']) {
      const original = { details: 'custom', showTokens: false, privateMode: flag === '--no-private' };
      const app = cli(t, [flag], original, platform);
      assert.deepEqual(JSON.parse(fs.readFileSync(app.configPath)), {
        ...original, privateMode: flag === '--private',
      });
      const loaded = JSON.parse(vm.runInContext('JSON.stringify(loadConfig([]))', app.context));
      assert.equal(loaded.privateMode, flag === '--private', 'daemon/login config must retain the flag');
      assert.ok(fs.existsSync(path.join(app.home, '.codex-rpc', 'codex-rpc.js')));
    }
  }
});

test('updating without a flag preserves an explicit opt-out', t => {
  const app = cli(t, ['start'], { privateMode: false, showTokens: false }, 'darwin');
  assert.deepEqual(JSON.parse(fs.readFileSync(app.configPath)), { privateMode: false, showTokens: false });
});

test('enabling privacy stops the previous detached daemon before launching its replacement', t => {
  for (const platform of ['linux', 'win32']) {
    const app = cli(t, ['--private'], { privateMode: false }, platform, 424240);
    const stop = app.commands.findIndex(c => c[0] === 'kill' && c[1] === 424240);
    const start = app.commands.findIndex(c => c[0] === process.execPath && c[2] === 'run');
    assert.ok(stop >= 0 && start > stop, 'the old daemon must be stopped before spawning');
    assert.equal(JSON.parse(fs.readFileSync(app.configPath)).privateMode, true);
  }
});

test('setup persists privacy and preserves unrelated configuration', t => {
  for (const flag of ['--private', '--no-private']) {
    const app = cli(t, ['setup', flag], { buttons: [], showTokens: false });
    const config = JSON.parse(fs.readFileSync(app.configPath));
    assert.equal(config.privateMode, flag === '--private');
    assert.deepEqual(config.buttons, []);
    assert.equal(config.showTokens, false);
  }
});

test('reconnect restores live activity without project details and shutdown clears it', t => {
  const app = cli(t, ['run']);
  const first = app.ready();
  first.emit('close');
  app.timeouts.find(i => i.ms === 2000).fn();
  app.ready();
  for (const frame of app.activities()) assertPrivate(frame.args.activity);
  app.proc.emit('SIGTERM');
  assert.equal(app.activities().at(-1).args.activity, undefined);
  assert.equal(fs.existsSync(path.join(app.home, '.codex-rpc.pid')), false);
});

test('clearWhenQuit hides idle presence and stays hidden after reconnect in private mode', t => {
  const app = cli(t, ['run'], { clearWhenQuit: true });
  app.ready();
  assertPrivate(app.activities().at(-1).args.activity);
  const probe = app.intervals.find(i => i.ms === 30000);
  const tick = app.intervals.filter(i => i.ms === 5000).at(-1);
  app.setRunning(false);
  app.advance(301000);
  probe.fn();
  tick.fn();
  assert.equal(app.activities().at(-1).args.activity, undefined);
  app.sockets.at(-1).emit('close');
  app.timeouts.find(i => i.ms === 2000).fn();
  app.ready();
  assert.equal(app.activities().at(-1).args.activity, undefined);
  app.setRunning(true);
  probe.fn();
  tick.fn();
  assertPrivate(app.activities().at(-1).args.activity);
});

test('live events change thinking, working, completion, sleeping, and token totals in private mode', t => {
  const app = cli(t, ['run']);
  app.ready();
  const poll = app.intervals.find(i => i.ms === 900);
  const tick = app.intervals.filter(i => i.ms === 5000).at(-1);
  const activity = () => app.activities().at(-1).args.activity;
  assert.equal(activity().state, '🧠 Thinking… · 106B tokens');
  app.advance(1000);
  app.append({ type: 'response_item', payload: { type: 'function_call', name: 'apply_patch',
    call_id: 'edit', arguments: `edit /work/${secret}/file.js` } });
  poll.fn(); tick.fn();
  assert.equal(activity().state, '⌨️ Writing code · 106B tokens');
  assert.match(activity().assets.large_image, /coding\.gif/);
  app.advance(1000);
  app.append({ type: 'event_msg', payload: { type: 'token_count',
    info: { total_token_usage: { total_tokens: 107000000000 } } } });
  poll.fn(); tick.fn();
  assert.equal(activity().state, '⌨️ Writing code · 107B tokens');
  app.advance(1000);
  app.append({ type: 'response_item', payload: { type: 'reasoning', text: secret } });
  poll.fn(); tick.fn();
  assert.match(activity().assets.large_image, /thinking\.gif/);
  app.advance(1000);
  app.append({ type: 'event_msg', payload: { type: 'task_complete' } });
  poll.fn(); tick.fn();
  assert.equal(activity().state, '✅ Task complete! · 107B tokens');
  assert.match(activity().assets.large_image, /sleeping\.gif/);
  app.advance(181000);
  tick.fn();
  assert.equal(activity().state, '😴 Sleeping · 107B tokens');
  for (const frame of app.activities()) assertPrivate(frame.args.activity);
});

test('display preferences still work in private mode', t => {
  const app = cli(t, ['run'], { showTokens: false, showModel: false, smallImage: '',
    details: 'secret-custom-details', assets: { thinking: 'custom-thinking' } });
  app.ready();
  const activity = app.activities().at(-1).args.activity;
  assert.equal(activity.state, '🧠 Thinking…');
  assert.equal(activity.details, undefined);
  assert.equal(activity.assets.small_image, undefined);
  assert.equal(activity.assets.large_image, 'custom-thinking');
  assert.doesNotMatch(JSON.stringify(activity), /private-project|secret-custom-details/);
});
