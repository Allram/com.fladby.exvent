import { afterEach, test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  DriverName, FakeUnit, cleanupDevices, coilWrites, createDevice, defaultSettings, delay, edaUnit, holdTimers, mdUnit, setNow, settle, sockets,
  startDevice, tick,
} from './device-harness';

afterEach(cleanupDevices);

const card = (device: any, id: string) => device.flowCards.get(id).listener;

// ---------------------------------------------------------------- connection

test('a new address is used at once, even while the old one never answers', async () => {
  const old = mdUnit();
  old.silent = true;
  const device = createDevice('eWind', old, { settings: defaultSettings('eWind') });
  device.connectSocket();
  const fresh = mdUnit();
  await device.onSettings({ newSettings: { ...device.settings, address: fresh.address }, changedKeys: ['address'] });
  device.settings.address = fresh.address;
  await settle(device);
  assert.equal(device.getCapabilityValue('measure_temperature.outsideAir'), 12.3);
  await device.changeMode('1');
  assert.ok(fresh.writes.includes('FC5 unit 255 coil 1=1'));
  assert.deepEqual(old.writes, []);
});

test('callers waiting for a connection share one attempt', async () => {
  const unit = mdUnit();
  const device = createDevice('eWind', unit, { settings: defaultSettings('eWind') });
  const before = sockets.length;
  device.connectSocket();
  await Promise.all([device.ensureConnected(), device.ensureConnected()]);
  assert.equal(sockets.length - before, 1);
});

test('a write that waited on a torn-down attempt gets through on the next connection', async () => {
  const unit = mdUnit();
  const device = await startDevice('eWind', unit);
  device.teardownSocket();
  unit.silent = true;
  device.connectSocket();
  const write = device.sendCoilRequest(40, true);
  await tick();
  // A poll that gave up tears the hanging attempt down.
  device.teardownSocket();
  unit.silent = false;
  await write;
  assert.deepEqual(unit.writes, ['FC5 unit 255 coil 40=1']);
});

test('a connection that sends far more than it was asked for is closed', async () => {
  const unit = mdUnit();
  const device = await startDevice('eWind', unit);
  const socket = sockets[sockets.length - 1];
  socket.emit('data', Buffer.alloc(40 * 1024));
  assert.equal(socket.destroyed, false);
  // A good poll starts the count again.
  await device.pollDevice();
  socket.emit('data', Buffer.alloc(40 * 1024));
  assert.equal(socket.destroyed, false);
  socket.emit('data', Buffer.alloc(40 * 1024));
  assert.equal(socket.destroyed, true);
  await device.pollDevice();
  assert.equal(device.isConnected, true);
});

test('a new connection counts from zero before its first poll', async () => {
  const unit = mdUnit();
  const device = await startDevice('eWind', unit);
  sockets[sockets.length - 1].emit('data', Buffer.alloc(70 * 1024));
  await device.ensureConnected();
  const socket = sockets[sockets.length - 1];
  socket.emit('data', Buffer.alloc(1));
  assert.equal(socket.destroyed, false);
});

test('a connection attempt that gets no answer is given up after 10 s', async () => {
  const unit = mdUnit();
  unit.silent = true;
  const device = createDevice('eWind', unit, { settings: defaultSettings('eWind') });
  const runTimers = holdTimers(device.homey);
  const attempt = device.ensureConnected();
  runTimers(10000);
  await assert.rejects(attempt, /Connect timeout/);
});

test('after the unit drops the connection the next poll reconnects', async () => {
  const unit = mdUnit();
  const device = await startDevice('eWind', unit);
  sockets[sockets.length - 1].drop();
  await settle(device);
  unit.hreg.set(6, 99);
  await device.pollDevice();
  assert.equal(device.getCapabilityValue('measure_temperature.outsideAir'), 9.9);
  assert.equal(device.warning, null);
  assert.ok(device.logLines.some((line: string) => line.startsWith('Connection to')));
});

test('the device shows a warning after three failed polls and clears it again', async () => {
  const unit = mdUnit();
  const device = await startDevice('eWind', unit);
  const lastPoll = device.getCapabilityValue('lastPollTime');
  unit.reachable = false;
  sockets[sockets.length - 1].drop();
  await settle(device);
  await device.pollDevice();
  await device.pollDevice();
  assert.equal(device.warning, null);
  await device.pollDevice();
  assert.equal(device.warning, 'noConnectionWarning');
  assert.equal(device.getCapabilityValue('lastPollTime'), lastPoll, 'the time of the last good poll stays');
  unit.reachable = true;
  await device.pollDevice();
  assert.equal(device.warning, null);
});

test('a unit that comes back is read as soon as the connection is up', async () => {
  const unit = mdUnit();
  const device = await startDevice('eWind', unit);
  unit.reachable = false;
  sockets[sockets.length - 1].drop();
  await settle(device);
  for (let poll = 0; poll < 3; poll++) await device.pollDevice();
  // A retry that fails, then one that gets through.
  await assert.rejects(device.ensureConnected());
  unit.reachable = true;
  unit.hreg.set(6, 99);
  await device.ensureConnected();
  await settle(device);
  assert.equal(device.getCapabilityValue('measure_temperature.outsideAir'), 9.9);
  assert.equal(device.warning, null);
});

test('a unit that connects but does not answer is not read again for each connection', async () => {
  const unit = mdUnit();
  const device = await startDevice('eWind', unit);
  unit.mute = true;
  await device.pollDevice();
  assert.equal(device.failedPolls, 1);
  device.connectSocket();
  await settle(device);
  assert.equal(device.isConnected, true);
  assert.equal(device.failedPolls, 1);
});

// -------------------------------------------------------------- write queue

test('a write that times out is sent again', async () => {
  const unit = mdUnit();
  const device = await startDevice('eWind', unit);
  unit.failWrites.set('coil 40', ['Timeout']);
  await device.setEcoMode('1');
  assert.deepEqual(unit.writes, ['FC5 unit 255 coil 40=1']);
  assert.equal(device.getCapabilityValue('ecomode_mode'), '1');
});

test('a refused mode write is not sent again, and the card fails and puts the mode back', async () => {
  const unit = mdUnit();
  const device = await startDevice('eWind', unit);
  unit.failWrites.set('coil 1', ['ModbusException']);
  await assert.rejects(card(device, 'status-mode')({ device, mode: '1' }), { message: 'writeFailed' });
  await settle(device);
  assert.deepEqual(unit.writes, ['FC5 unit 255 coil 0=0'], 'the steps after the failed one are skipped');
  assert.equal(device.getCapabilityValue('eWindstatus_mode'), '0');
  assert.deepEqual(device.triggers, []);
  assert.equal(device.warning, 'writeFailedWarning');
});

test('the warning about a failed write stays through good polls until a write succeeds', async () => {
  const unit = mdUnit();
  const device = await startDevice('eWind', unit);
  unit.failWrites.set('coil 40', ['ModbusException']);
  await assert.rejects(device.setEcoMode('1'), { message: 'writeFailed' });
  await settle(device);
  await device.pollDevice();
  assert.equal(device.warning, 'writeFailedWarning');
  await device.setEcoMode('1');
  await settle(device);
  assert.equal(device.warning, null);
});

test('a good poll removes the warning about a failed write after five minutes', async () => {
  const unit = mdUnit();
  const device = await startDevice('eWind', unit);
  const start = Date.now();
  unit.failWrites.set('coil 40', ['ModbusException']);
  await assert.rejects(device.setEcoMode('1'), { message: 'writeFailed' });
  await settle(device);
  setNow(start + 4 * 60 * 1000);
  await device.pollDevice();
  assert.equal(device.warning, 'writeFailedWarning');
  setNow(start + 6 * 60 * 1000);
  await device.pollDevice();
  assert.equal(device.warning, null);
});

test('a unit that stops answering replaces the warning about a failed write', async () => {
  const unit = mdUnit();
  const device = await startDevice('eWind', unit);
  unit.failWrites.set('coil 40', ['ModbusException']);
  await assert.rejects(device.setEcoMode('1'), { message: 'writeFailed' });
  await settle(device);
  unit.reachable = false;
  sockets[sockets.length - 1].drop();
  await settle(device);
  for (let poll = 0; poll < 3; poll++) await device.pollDevice();
  assert.equal(device.warning, 'noConnectionWarning');
  // A command that fails meanwhile does not hide why.
  await assert.rejects(device.setEcoMode('1'), { message: 'writeFailed' });
  await settle(device);
  assert.equal(device.warning, 'noConnectionWarning');
  unit.reachable = true;
  await device.pollDevice();
  assert.equal(device.warning, null);
});

test('the mode card fails when the unit cannot be reached', async () => {
  const unit = mdUnit();
  const device = await startDevice('eWind', unit);
  unit.reachable = false;
  sockets[sockets.length - 1].drop();
  await settle(device);
  await assert.rejects(card(device, 'status-mode')({ device, mode: '3' }), { message: 'writeFailed' });
  assert.deepEqual(device.triggers, []);
});

test('a card on a removed device fails', async () => {
  const unit = mdUnit();
  const device = await startDevice('eWind', unit);
  device.cleanup();
  await assert.rejects(card(device, 'status-mode')({ device, mode: '3' }), { message: 'noConnection' });
});

test('a mode card stopped halfway by the app stopping fails', async () => {
  const unit = mdUnit();
  const device = await startDevice('eWind', unit);
  device.delay = () => delay(20);
  const run = card(device, 'status-mode')({ device, mode: '1' });
  run.catch(() => {});
  await delay(5);
  device.cleanup();
  await assert.rejects(run, { message: 'writeFailed' });
  assert.deepEqual(unit.writes, ['FC5 unit 255 coil 0=0']);
  assert.deepEqual(device.triggers, []);
});

test('the mode shows as soon as the last write is out, and the next write is still spaced', async () => {
  const unit = mdUnit();
  const device = await startDevice('eWind', unit);
  device.delay = async () => {
    unit.writes.push('pause');
  };
  let shownAfter: string[] = [];
  const set = device.setCapabilityValue.bind(device);
  device.setCapabilityValue = async (id: string, value: unknown) => {
    if (id === 'eWindstatus_mode') shownAfter = [...unit.writes];
    await set(id, value);
  };
  const off = 'FC5 unit 255 coil 0=1';
  const away = coilWrites(255, 'FC5', [[0, 0], [1, 1], [3, 0], [10, 0]]);
  const spaced = away.flatMap((write) => [write, 'pause']).slice(0, -1);

  await device.changeMode('4');
  assert.deepEqual(shownAfter, [off]);
  await settle(device);
  unit.writes.length = 0;
  await device.changeMode('1');
  assert.deepEqual(shownAfter, spaced);
  // Asked for right after, one at a time or together: a pause in between.
  await device.changeMode('4');
  assert.deepEqual(unit.writes, [...spaced, 'pause', off, 'pause']);
  await settle(device);
  unit.writes.length = 0;
  await Promise.all([device.changeMode('1'), device.changeMode('4')]);
  assert.deepEqual(unit.writes, [...spaced, 'pause', off, 'pause']);
});

test('a mode change that fails on its last critical step still spaces the next write', async () => {
  const unit = mdUnit();
  const device = await startDevice('eWind', unit);
  device.delay = async () => {
    unit.writes.push('pause');
  };
  unit.failWrites.set('coil 0', ['ModbusException']);
  const mode = assert.rejects(device.changeMode('4'), { message: 'writeFailed' });
  await Promise.all([mode, device.setEcoMode('1')]);
  await settle(device);
  assert.deepEqual(unit.writes, ['pause', 'FC5 unit 255 coil 40=1']);
});

// -------------------------------------------------------------------- modes

for (const driver of ['eWind', 'eAir'] as const) {
  const statusMode = `${driver}status_mode`;
  const modeChanged = driver === 'eWind' ? 'eWindstatus_mode_changed' : 'eAirstatus_mode_changed2';
  const statusModeCard = driver === 'eWind' ? 'status-mode' : 'status-mode_eAir';

  test(`${driver}: the mode card fires Mode changed once, and not for the mode already set`, async () => {
    const unit = mdUnit();
    const device = await startDevice(driver, unit);
    await card(device, statusModeCard)({ device, mode: '1' });
    assert.deepEqual(device.triggers, [`${modeChanged} {"mode":"1"}`]);
    assert.equal(device.triggerTokens[0].mode, 'Away');
    device.triggers.length = 0;
    await card(device, statusModeCard)({ device, mode: '1' });
    assert.deepEqual(device.triggers, []);
  });

  test(`${driver}: a stop from the panel shows as Off and fires Mode changed`, async () => {
    const unit = mdUnit();
    const device = await startDevice(driver, unit);
    unit.hreg.set(44, 8);
    await device.pollDevice();
    assert.equal(device.getCapabilityValue(statusMode), '4');
    assert.deepEqual(device.triggers, [`${modeChanged} {"mode":"4"}`]);
  });

  test(`${driver}: away, fireplace and boost turn each other off`, async () => {
    for (const [mode, lingering] of [['1', 3], ['2', 1], ['3', 1], ['3', 3]] as const) {
      const unit = mdUnit({}, { [lingering]: true });
      unit.deriveState = true;
      const device = await startDevice(driver, unit);
      await device.listeners[statusMode](mode);
      await settle(device);
      await device.pollDevice();
      assert.equal(unit.coils.get(lingering), false, `mode ${mode} leaves coil ${lingering}`);
      assert.equal(device.getCapabilityValue(statusMode), mode);
    }
  });

  test(`${driver}: a panel change right after a write from Homey fires Mode changed`, async () => {
    const unit = mdUnit();
    const device = await startDevice(driver, unit);
    await card(device, statusModeCard)({ device, mode: '5' });
    await device.pollDevice();
    assert.equal(device.getCapabilityValue(statusMode), '5');
    device.triggers.length = 0;
    unit.hreg.set(44, 1024);
    await device.pollDevice();
    assert.deepEqual(device.triggers, [`${modeChanged} {"mode":"2"}`]);
  });

  test(`${driver}: a reading of the old mode right after a write counts as stale`, async () => {
    const unit = mdUnit();
    const device = await startDevice(driver, unit);
    unit.applyWrites = false;
    await card(device, statusModeCard)({ device, mode: '3' });
    device.triggers.length = 0;
    await device.pollDevice();
    assert.equal(device.getCapabilityValue(statusMode), '3');
    assert.deepEqual(device.triggers, []);
  });
}

test('eAir Home ends a long away set on the panel; eWind leaves coil 2 alone', async () => {
  const eAirUnit = mdUnit({}, { 2: true });
  eAirUnit.deriveState = true;
  const eAir = await startDevice('eAir', eAirUnit);
  assert.equal(eAir.getCapabilityValue('eAirstatus_mode'), '1');
  await eAir.listeners['eAirstatus_mode']('0');
  await settle(eAir);
  await eAir.pollDevice();
  assert.equal(eAirUnit.coils.get(2), false);
  assert.equal(eAir.getCapabilityValue('eAirstatus_mode'), '0');

  const eWindUnit = mdUnit();
  const eWind = await startDevice('eWind', eWindUnit);
  await eWind.listeners['eWindstatus_mode']('0');
  await settle(eWind);
  assert.ok(!eWindUnit.writes.some((write) => write.includes('coil 2=')));
});

test('EDA has no enhanced ventilation: the mode is refused before anything is written', async () => {
  const unit = new FakeUnit({
    44: 0, 45: 2, 50: 50, 53: 50,
  }, { 16: true });
  const device = await startDevice('eda', unit);
  await assert.rejects(device.setStatusModeValue('5'), { message: 'modeNotSupported' });
  assert.deepEqual(unit.writes, []);
});

test('Mode changed with any mode, named ids from before 4.0.1 and the mode token', async () => {
  const unit = mdUnit();
  const eWind = await startDevice('eWind', unit);
  const trigger = card(eWind, 'eWindstatus_mode_changed');
  assert.equal(await trigger({ mode_title: 'any' }, { mode: '3' }), true);
  assert.equal(await trigger({ mode_title: '3' }, { mode: '3' }), true);
  assert.equal(await trigger({ mode_title: '0' }, { mode: '3' }), false);
  // Homey's own run of a *_changed card does not carry the app's state.
  assert.equal(await trigger({ mode_title: 'any' }, {}), false);
  assert.equal(await trigger({ mode_title: 'any' }, undefined), false);
  const condition = card(eWind, 'eWindstatus_mode_is');
  assert.equal(await condition({ device: eWind, mode: 'home' }), true);
  assert.equal(await condition({ device: eWind, mode: '0' }), true);
  const eAir = await startDevice('eAir', mdUnit());
  assert.equal(await card(eAir, 'eAirstatus_mode_changed2')({ mode_title: 'any' }, { mode: '0' }), true);
  assert.equal(await card(eAir, 'eAirstatus_mode_is2')({ device: eAir, mode: 'home' }), true);
});

test('the boost quick action starts and ends boost', async () => {
  const unit = mdUnit();
  const device = await startDevice('eWind', unit);
  await device.listeners['boost'](true);
  await settle(device);
  assert.deepEqual(unit.writes, ['FC5 unit 255 coil 0=0', 'FC5 unit 255 coil 10=1', 'FC5 unit 255 coil 1=0', 'FC5 unit 255 coil 3=0']);
  await device.pollDevice();
  assert.equal(device.getCapabilityValue('boost'), true);
  unit.writes.length = 0;
  await device.listeners['boost'](false);
  await settle(device);
  assert.deepEqual(unit.writes, ['FC5 unit 255 coil 10=0']);
  await device.pollDevice();
  assert.equal(device.getCapabilityValue('eWindstatus_mode'), '0');
  assert.equal(device.getCapabilityValue('boost'), false);
});

/** Collects the values the app shows in a capability from now on. */
function recordShown(device: any, capabilityId: string): unknown[] {
  const shown: unknown[] = [];
  const set = device.setCapabilityValue.bind(device);
  device.setCapabilityValue = async (id: string, value: unknown) => {
    if (id === capabilityId) shown.push(value);
    await set(id, value);
  };
  return shown;
}

/** Presses a quick button as Homey does, and records what the app then shows on it. */
async function press(device: any, capabilityId: string, value: boolean): Promise<unknown[]> {
  const shown = recordShown(device, capabilityId);
  device.values[capabilityId] = value;
  await device.listeners[capabilityId](value);
  return shown;
}

/** A unit whose reported mode follows its coils. */
function derivingUnit(driver: DriverName, coils: Record<number, boolean> = {}): FakeUnit {
  const unit = driver === 'eda' ? edaUnit({}, coils) : mdUnit({}, coils);
  unit.deriveState = true;
  return unit;
}

for (const [driver, button, coil] of [['eWind', 'boost', 10], ['eda', 'overpressure', 3]] as const) {
  test(`${driver}: the ${button} button stays on while the writes are under way and the unit lags`, async () => {
    const unit = derivingUnit(driver);
    const device = await startDevice(driver, unit);
    // The pause after the first write is held, so the poll runs mid-sequence.
    let release!: () => void;
    const pause = new Promise<void>((resolve) => {
      release = resolve;
    });
    device.delay = () => pause;
    unit.applyWrites = false;
    const shown = await press(device, button, true);
    await device.pollDevice();
    release();
    await settle(device);
    await device.pollDevice();
    assert.deepEqual(shown, []);
    unit.coils.set(coil, true);
    await device.pollDevice();
    assert.equal(device.getCapabilityValue(button), true);
  });

  test(`${driver}: the ${button} button stays off while the unit lags`, async () => {
    const unit = derivingUnit(driver, { [coil]: true });
    const device = await startDevice(driver, unit);
    unit.applyWrites = false;
    const shown = await press(device, button, false);
    await settle(device);
    await device.pollDevice();
    assert.deepEqual(shown, []);
    unit.coils.set(coil, false);
    await device.pollDevice();
    // Started again on the panel: that shows at once.
    unit.coils.set(coil, true);
    await device.pollDevice();
    assert.equal(device.getCapabilityValue(button), true);
  });

  test(`${driver}: the ${button} button goes back when the command does not get through`, async () => {
    const unit = derivingUnit(driver, { [coil]: true });
    const device = await startDevice(driver, unit);
    unit.failWrites.set(`coil ${coil}`, ['ModbusException']);
    await press(device, button, false);
    await settle(device);
    await device.pollDevice();
    assert.equal(device.getCapabilityValue(button), true);

    const down = derivingUnit(driver);
    const offline = await startDevice(driver, down);
    down.reachable = false;
    sockets[sockets.length - 1].drop();
    await settle(offline);
    await press(offline, button, true);
    await settle(offline);
    assert.equal(offline.getCapabilityValue(button), false);
  });
}

test('start boost for a number of minutes writes the duration only when it changes', async () => {
  const unit = mdUnit();
  const device = await startDevice('eWind', unit);
  await card(device, 'start-boost')({ device, minutes: 30 });
  assert.deepEqual(unit.writes.slice(0, 2), ['FC6 unit 255 hreg 66=30', 'FC5 unit 255 coil 0=0']);
  assert.equal(device.settings.boost_duration_minutes, 30);
  unit.writes.length = 0;
  await card(device, 'start-boost')({ device, minutes: 30 });
  assert.ok(!unit.writes.some((write: string) => write.includes('hreg 66')));
  await assert.rejects(card(device, 'start-fireplace')({ device, minutes: 61 }), { message: 'invalidDuration' });
});

for (const [mode, name] of [['0', 'home'], ['4', 'off']]) {
  test(`start fireplace with a new duration does not overtake a later change to ${name}`, async () => {
    const unit = mdUnit({ 56: 20, 57: 30 });
    const device = await startDevice('eWind', unit);
    await Promise.all([
      card(device, 'start-fireplace')({ device, minutes: 30 }),
      device.changeMode(mode),
    ]);
    assert.equal(unit.coils.get(mode === '4' ? 0 : 3), mode === '4');
    assert.equal(device.getCapabilityValue(device.statusModeCapability), mode);
    // The duration still goes out before the mode.
    assert.deepEqual(unit.writes.slice(0, 4), ['FC6 unit 255 hreg 56=30', 'FC6 unit 255 hreg 57=30', 'FC5 unit 255 coil 0=0', 'FC5 unit 255 coil 3=1']);
  });
}

test('a start queued after another mode command counts from the mode that command set', async () => {
  const unit = mdUnit({ 56: 20, 57: 30 });
  const device = await startDevice('eWind', unit);
  // Off gets through and the start does not: the unit is off, and shown so.
  unit.failWrites.set('hreg 57', ['ModbusException']);
  const off = device.changeMode('4');
  await assert.rejects(card(device, 'start-fireplace')({ device, minutes: 30 }), { message: 'writeFailed' });
  await off;
  assert.equal(unit.coils.get(3) ?? false, false);
  assert.equal(device.getCapabilityValue(device.statusModeCapability), '4');

  // Each change fires the trigger, also when the last one ends where the first began.
  await device.changeMode('2');
  device.triggers.length = 0;
  await Promise.all([device.changeMode('0'), card(device, 'start-fireplace')({ device, minutes: 40 })]);
  assert.equal(device.triggers.filter((id: string) => id.includes('status_mode_changed')).length, 2);
  assert.equal(device.getCapabilityValue(device.statusModeCapability), '2');
});

test('a boost start is not left with the duration still queued', async () => {
  const unit = mdUnit({ 66: 120 });
  const device = await startDevice('eWind', unit);
  const start = (minutes: number) => card(device, 'start-boost')({ device, minutes });
  // The last duration is the one in the settings, which the first is about to change.
  await Promise.all([start(30), start(120)]);
  assert.equal(unit.hreg.get(66), 120);
  assert.equal(device.settings.boost_duration_minutes, 120);
});

test('a fireplace start is not left with the duration still queued, also after a poll in between', async () => {
  const unit = mdUnit({ 56: 60, 57: 60 });
  const device = await startDevice('eWind', unit);
  const start = (minutes: number) => card(device, 'start-fireplace')({ device, minutes });
  // The poll reads the duration from before the first start.
  const first = start(30);
  device.activeFireplaceMinutes = 60;
  await Promise.all([first, start(60)]);
  assert.deepEqual([unit.hreg.get(56), unit.hreg.get(57)], [60, 60]);
});

const modeChanges = (device: any) => device.triggers.filter((id: string) => id.includes('status_mode_changed')).map((id: string) => JSON.parse(id.slice(id.indexOf('{'))).mode);

/** Chooses a mode in the picker as Homey does, and records what the app then shows in it. */
async function pickMode(device: any, mode: string): Promise<unknown[]> {
  const picker = device.statusModeCapability;
  await device.listeners[picker](mode);
  // Homey shows the choice once the listener is done.
  device.values[picker] = mode;
  return recordShown(device, picker);
}

for (const driver of ['eWind', 'eAir', 'eda'] as const) {
  const statusMode = `${driver}status_mode`;

  test(`${driver}: a mode that is refused halfway does not hide what the unit does`, async () => {
    const unit = derivingUnit(driver);
    const device = await startDevice(driver, unit);
    unit.failWrites.set('coil 3', ['ModbusException']);
    const off = device.changeMode('4');
    await assert.rejects(device.changeMode('2'), { message: 'writeFailed' });
    await off;
    // The stop coil went off before fireplace was refused, so the unit is in Home.
    await device.pollDevice();
    assert.equal(device.getCapabilityValue(statusMode), '0');
    assert.deepEqual(modeChanges(device), ['4', '0']);
  });

  test(`${driver}: a choice in the picker does not count as the mode before it reaches the unit`, async () => {
    const unit = derivingUnit(driver);
    const device = await startDevice(driver, unit);
    // Home again is no change, also with another choice waiting behind it.
    const home = device.changeMode('0');
    await pickMode(device, '1');
    await home;
    await settle(device);
    assert.deepEqual(modeChanges(device), ['1']);

    // The same choice as shown, while a start on its way changes the mode.
    device.triggers.length = 0;
    const fireplace = device.changeMode('2');
    await pickMode(device, '1');
    await fireplace;
    await settle(device);
    assert.deepEqual(modeChanges(device), ['2', '1']);

    // A choice that fails, and the same mode from a card that gets through.
    device.triggers.length = 0;
    unit.failWrites.set('coil 3', ['ModbusException']);
    await pickMode(device, '2');
    await device.changeMode('2');
    assert.deepEqual(modeChanges(device), ['2']);
  });

  test(`${driver}: after two modes in a row, a reading of the one before both is stale too`, async () => {
    const unit = derivingUnit(driver);
    const device = await startDevice(driver, unit);
    unit.applyWrites = false;
    // A step that fails for a mode the unit was not in changes nothing.
    unit.failWrites.set('coil 1', ['ModbusException', 'ModbusException']);
    await Promise.all([device.changeMode('2'), device.changeMode('3')]);
    for (const coil of [null, 3, 10]) {
      unit.coils.set(3, coil === 3);
      unit.coils.set(10, coil === 10);
      await device.pollDevice();
      assert.equal(device.getCapabilityValue(statusMode), '3');
    }
    assert.deepEqual(modeChanges(device), ['2', '3']);
    // Confirmed: from here a change is a real one.
    unit.coils.set(10, false);
    await device.pollDevice();
    assert.deepEqual(modeChanges(device), ['2', '3', '0']);
  });

  test(`${driver}: a refused mode that changed nothing leaves the mode before it in place`, async () => {
    const unit = derivingUnit(driver);
    const device = await startDevice(driver, unit);
    // Boost is on, but the unit still reports Home.
    unit.applyWrites = false;
    await device.changeMode('3');
    unit.failWrites.set('coil 3', ['ModbusException']);
    await assert.rejects(device.changeMode('2'), { message: 'writeFailed' });
    await device.pollDevice();
    assert.equal(device.getCapabilityValue(statusMode), '3');
    assert.deepEqual(modeChanges(device), ['3']);
  });

  test(`${driver}: a mode that could not be turned off is shown again`, async () => {
    const unit = derivingUnit(driver, { 10: true });
    const device = await startDevice(driver, unit);
    assert.equal(device.getCapabilityValue(statusMode), '3');
    unit.failWrites.set('coil 10', ['ModbusException']);
    await device.changeMode('0');
    await device.pollDevice();
    assert.equal(device.getCapabilityValue(statusMode), '3');
  });
}

for (const refused of [false, true]) {
  test(`a choice in the picker stays shown while ${refused ? 'a start before it is refused' : 'the modes before it are written'}`, async () => {
    const unit = derivingUnit('eWind');
    if (refused) unit.failWrites.set('hreg 66', ['ModbusException']);
    const device = await startDevice('eWind', unit);
    const boost = card(device, 'start-boost')({ device, minutes: 30 }).catch(() => {});
    await pickMode(device, '1');
    const shown = await pickMode(device, '4');
    await boost;
    await settle(device);
    await device.pollDevice();
    assert.deepEqual(shown, ['4']);
    assert.deepEqual(modeChanges(device), refused ? ['1', '4'] : ['3', '1', '4']);
  });
}

test('when a choice in the picker fails, the picker shows the mode the unit is in', async () => {
  const unit = mdUnit();
  const device = await startDevice('eWind', unit);
  const boost = card(device, 'start-boost')({ device, minutes: 30 });
  // The start turns coil 1 off, the choice turns it on.
  unit.failWrites.set('coil 1', ['ModbusException', 'ModbusException']);
  await pickMode(device, '1');
  await boost;
  await settle(device);
  assert.equal(device.getCapabilityValue(device.statusModeCapability), '3');

  // Nor does a start that fails after it bring the choice back.
  unit.failWrites.set('coil 0', Array(6).fill('Offline'));
  await pickMode(device, '1');
  await assert.rejects(device.changeMode('2'), { message: 'writeFailed' });
  await settle(device);
  assert.equal(device.getCapabilityValue(device.statusModeCapability), '3');
});

/** Runs a poll that reads the registers now and is done once the writes are. */
async function pollAcross(device: any, writes: Promise<unknown>) {
  const { client } = device;
  const readCoils = client.readCoils.bind(client);
  client.readCoils = async (start: number, length: number) => {
    await writes;
    return readCoils(start, length);
  };
  await device.pollDevice();
}

test('a poll while a mode is written does not show the mode in between', async () => {
  const unit = derivingUnit('eWind', { 3: true });
  const device = await startDevice('eWind', unit);
  device.delay = () => delay(5);
  const enhanced = device.changeMode('5');
  // Fireplace is off and the fan speed level not written yet: the unit is in Home.
  while (unit.coils.get(3)) await tick();
  await device.pollDevice();
  assert.equal(unit.hreg.get(50), 2);
  assert.equal(device.getCapabilityValue(device.statusModeCapability), '2');

  // A poll that reads Home now and is done after the last write.
  await pollAcross(device, enhanced);
  assert.equal(device.getCapabilityValue(device.statusModeCapability), '5');
  assert.deepEqual(modeChanges(device), ['5']);
});

test('eda: a poll from before a mode change does not turn the overpressure button on again', async () => {
  const unit = derivingUnit('eda', { 3: true });
  const device = await startDevice('eda', unit);
  assert.equal(device.getCapabilityValue('overpressure'), true);
  const shown = recordShown(device, 'overpressure');
  device.values['overpressure'] = false;
  await pollAcross(device, device.changeMode('0'));
  assert.deepEqual(shown, []);
});

for (const [driver, button, mode, coil] of [['eWind', 'boost', '3', 10], ['eda', 'overpressure', '2', 3]] as const) {
  test(`${driver}: a temperature written during a poll does not hold back the mode it read`, async () => {
    const unit = derivingUnit(driver);
    const device = await startDevice(driver, unit);
    // Started on the panel; the temperature is written while the poll reads.
    unit.coils.set(coil, true);
    await pollAcross(device, device.setTargetTemperature(17));
    assert.equal(device.getCapabilityValue(device.statusModeCapability), mode);
    assert.equal(device.getCapabilityValue(button), true);
    assert.deepEqual(modeChanges(device), [mode]);
  });

  test(`${driver}: turning ${button} off after another mode was written does not bring the old mode back`, async () => {
    const unit = derivingUnit(driver, { [coil]: true });
    const device = await startDevice(driver, unit);
    assert.equal(device.getCapabilityValue(device.statusModeCapability), mode);
    // The unit acknowledges the writes, but does not report them yet.
    unit.applyWrites = false;
    await device.changeMode('1');
    await device.listeners[button](false);
    await settle(device);
    await device.pollDevice();
    assert.equal(device.getCapabilityValue(device.statusModeCapability), '1');
    assert.deepEqual(modeChanges(device), ['1']);
  });
}

test('modes written without a poll in between do not pile up', async () => {
  const device = await startDevice('eWind', derivingUnit('eWind'));
  for (const value of ['1', '0', '1', '0', '1']) await device.changeMode(value);
  assert.deepEqual([...device.pendingMode.stale].sort(), ['0', '1']);
});

test('start fireplace writes the duration when the one in force differs from the setting', async () => {
  const hreg = (unit: FakeUnit) => unit.writes.filter((write) => write.includes('hreg'));
  const unit = mdUnit({ 56: 10, 57: 60 });
  const device = await startDevice('eWind', unit);
  await card(device, 'start-fireplace')({ device, minutes: 60 });
  assert.deepEqual(unit.writes.slice(0, 3), ['FC6 unit 255 hreg 56=60', 'FC6 unit 255 hreg 57=60', 'FC5 unit 255 coil 0=0']);
  unit.writes.length = 0;
  await device.pollDevice();
  await card(device, 'start-fireplace')({ device, minutes: 60 });
  assert.deepEqual(hreg(unit), []);

  // Only half of a new duration got through: it is written again next time.
  unit.failWrites.set('hreg 57', ['ModbusException']);
  await assert.rejects(card(device, 'start-fireplace')({ device, minutes: 10 }), { message: 'writeFailed' });
  await settle(device);
  unit.writes.length = 0;
  await card(device, 'start-fireplace')({ device, minutes: 60 });
  assert.deepEqual(hreg(unit), ['FC6 unit 255 hreg 56=60', 'FC6 unit 255 hreg 57=60']);
});

test('the mode is logged in Insights', async () => {
  const unit = mdUnit();
  const device = await startDevice('eWind', unit);
  await device.changeMode('1');
  unit.hreg.set(44, 1024);
  device.pendingMode = null;
  await device.pollDevice();
  assert.deepEqual(device.logs.get('modetest').entries, [1, 2]);
});

// ----------------------------------------------------------------- settings

test('a setting that does not reach the unit is refused', async () => {
  const unit = mdUnit();
  const device = await startDevice('eWind', unit);
  unit.failWrites.set('hreg 538', ['ModbusException']);
  await assert.rejects(device.onSettings({
    newSettings: { ...device.settings, filter_interval_days: 90 }, changedKeys: ['filter_interval_days'],
  }), { message: 'settingsWriteFailed' });
});

test('a setting saved while the unit is down is refused without leaving writes behind', async () => {
  const unit = mdUnit();
  const device = await startDevice('eWind', unit);
  unit.reachable = false;
  sockets[sockets.length - 1].drop();
  await settle(device);
  await device.pollDevice();
  const unhandled: unknown[] = [];
  const onUnhandled = (err: unknown) => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);
  try {
    await assert.rejects(device.onSettings({
      newSettings: { ...device.settings, filter_interval_days: 90, boost_duration_minutes: 30 },
      changedKeys: ['filter_interval_days', 'boost_duration_minutes'],
    }), { message: 'settingsWriteFailed' });
    assert.equal(device.writeQueue.length, 0);
    await delay(200);
    assert.deepEqual(unhandled, []);
    unit.reachable = true;
    await device.pollDevice();
    await settle(device);
    assert.deepEqual(unit.writes, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('a new address is saved even when the settings could not be written to it', async () => {
  const unit = mdUnit();
  const device = await startDevice('eWind', unit);
  const gone = mdUnit();
  gone.reachable = false;
  const message = await device.onSettings({
    newSettings: { ...device.settings, address: gone.address, filter_interval_days: 90 }, changedKeys: ['address', 'filter_interval_days'],
  });
  assert.equal(message, 'settingsWriteFailedAddressSaved');
});

test('a new address and a setting in the same save both go to the new unit', async () => {
  const old = mdUnit();
  const device = await startDevice('eWind', old);
  const fresh = mdUnit();
  await device.onSettings({
    newSettings: { ...device.settings, address: fresh.address, filter_interval_days: 90 }, changedKeys: ['address', 'filter_interval_days'],
  });
  assert.deepEqual(fresh.writes, ['FC6 unit 255 hreg 538=90']);
  assert.deepEqual(old.writes, []);
});

test('invalid addresses, ports and numbers are refused with a message', async () => {
  const unit = mdUnit();
  const device = await startDevice('eWind', unit);
  const save = (changed: Record<string, unknown>) => device.onSettings({ newSettings: { ...device.settings, ...changed }, changedKeys: Object.keys(changed) });
  await assert.rejects(save({ address: '192.168.003.059' }), { message: 'settings.invalidAddress' });
  await assert.rejects(save({ port: 0 }), { message: 'settings.invalidPort' });
  await assert.rejects(save({ fireplace_duration_minutes: 2.5 }), { message: 'settings.invalidNumber' });
  await assert.rejects(save({ boost_duration_minutes: 501 }), { message: 'settings.invalidNumber' });
  assert.deepEqual(unit.writes, []);
  const named = mdUnit();
  await save({ address: named.address });
  assert.equal(device.modbusOptions.host, named.address);
});

test('a setting is not mirrored back while its write is on the way', async () => {
  const unit = mdUnit();
  const device = await startDevice('eWind', unit);
  const write = device.sendHoldingRequest(538, 90, { setting: 'filter_interval_days' });
  assert.equal(device.mayMirrorSetting('filter_interval_days', 180), false);
  const seq = device.writeSeq;
  await write;
  assert.equal(device.mayMirrorSetting('filter_interval_days', 90), true);
  assert.equal(device.mayMirrorSetting('filter_interval_days', 180, seq), false, 'a poll that started before the write finished');
});

test('boost duration is mirrored from the unit on eWind', async () => {
  const unit = mdUnit({ 66: 45 });
  const device = await startDevice('eWind', unit);
  assert.equal(device.settings.boost_duration_minutes, 45);
  await device.onSettings({ newSettings: { ...device.settings, boost_duration_minutes: 90 }, changedKeys: ['boost_duration_minutes'] });
  assert.deepEqual(unit.writes, ['FC6 unit 255 hreg 66=90']);
});

// ------------------------------------------------------ alarms and readings

for (const driver of ['eWind', 'eAir', 'eda'] as DriverName[]) {
  test(`${driver}: an A alarm goes off with its text`, async () => {
    const unit = driver === 'eda'
      ? new FakeUnit({
        44: 0, 45: 2, 50: 50, 53: 50,
      }, { 16: true })
      : mdUnit();
    const device = await startDevice(driver, unit);
    unit.coils.set(41, true);
    unit.hreg.set(385, 13);
    unit.hreg.set(386, 2);
    await device.pollDevice();
    const text = driver === 'eda' ? 'Fire risk' : 'External alarm';
    assert.equal(device.getCapabilityValue('alarm_a'), true);
    assert.equal(device.getCapabilityValue('active_alarm'), text);
    const alarmCard = { eWind: 'alarm_a_triggered', eAir: 'alarm_a_triggered2', eda: 'alarm_a_triggered_eda' }[driver];
    assert.deepEqual(device.triggers, [`${alarmCard} {}`]);
    assert.equal(device.triggerTokens[0].alarm, text);
    unit.coils.set(41, false);
    unit.hreg.set(386, 1);
    await device.pollDevice();
    assert.equal(device.getCapabilityValue('active_alarm'), 'noAlarm');
  });
}

test('the filter countdown is empty while the service reminder is off, and its trigger fires on the way down', async () => {
  const unit = mdUnit();
  const device = await startDevice('eWind', unit);
  assert.equal(device.getCapabilityValue('filter_days_remaining'), 117);
  unit.hreg.set(710, 64);
  await device.pollDevice();
  assert.deepEqual(device.triggers, ['filter_days_below {"previous":117,"current":116}']);
  const below = card(device, 'filter_days_below');
  assert.equal(await below({ days: 117 }, { previous: 117, current: 116 }), true);
  assert.equal(await below({ days: 100 }, { previous: 117, current: 116 }), false);
  unit.coils.set(49, false);
  await device.pollDevice();
  assert.equal(device.getCapabilityValue('filter_days_remaining'), null);
});

test('the controller output, the season and the eAir fan speeds are shown', async () => {
  const unit = mdUnit({ 49: 130, 134: 180 });
  const eWind = await startDevice('eWind', unit);
  assert.equal(eWind.getCapabilityValue('heat_recovery_output'), 100);
  assert.equal(eWind.getCapabilityValue('after_heating_output'), 30);
  assert.equal(eWind.getCapabilityValue('season'), 'summer');
  assert.equal(eWind.hasCapability('fan_output.supply'), false);
  const eAir = await startDevice('eAir', mdUnit());
  assert.equal(eAir.getCapabilityValue('fan_output.supply'), 45);
  assert.equal(eAir.getCapabilityValue('fan_output.extract'), 47);
  assert.equal(eAir.getCapabilityValue('season'), 'winter');
});

test('the unit boosting on its own is a condition', async () => {
  const unit = mdUnit({ 44: 128 });
  const device = await startDevice('eWind', unit);
  assert.equal(await card(device, 'unit_boosting_is')({ device }), true);
  assert.equal(device.getCapabilityValue('eWindstatus_mode'), '5');
  unit.hreg.set(44, 0);
  await device.pollDevice();
  assert.equal(await card(device, 'unit_boosting_is')({ device }), false);
});

test('EDA conditions: heating allowed, cooling allowed and the unit boosting on its own', async () => {
  const ids = ['heating_allowed_is_eda', 'cooling_allowed_is_eda', 'unit_boosting_is_eda'];
  const unit = edaUnit();
  const fresh = createDevice('eda', unit, { settings: defaultSettings('eda') });
  const answers = (device: any) => Promise.all(ids.map((id) => card(device, id)({ device })));
  assert.deepEqual(await answers(fresh), [false, false, false], 'nothing read yet');
  const device = await startDevice('eda', unit);
  assert.deepEqual(await answers(device), [true, true, false]);
  unit.coils.set(54, false);
  unit.coils.set(52, false);
  // CO₂ boost. Boost chosen on the panel (512) is not the unit's own.
  unit.hreg.set(44, 128);
  await device.pollDevice();
  assert.deepEqual(await answers(device), [false, false, true]);
  unit.hreg.set(44, 512);
  await device.pollDevice();
  assert.equal(await card(device, 'unit_boosting_is_eda')({ device }), false);
});

test('the reset filter button writes the counter', async () => {
  const unit = mdUnit();
  const device = await startDevice('eWind', unit);
  await device.listeners['button.reset_filter'](true);
  assert.deepEqual(unit.writes, ['FC6 unit 255 hreg 710=0']);
});

test('EDA fan type falls back to the panel level, and AC fans show no percent', async () => {
  const unit = new FakeUnit({
    44: 0, 45: 2, 50: 3, 53: 3,
  }, {});
  unit.unreadable.add('coil 16');
  const device = await startDevice('eda', unit);
  assert.equal(device.store.ec_fans, false);
  assert.deepEqual(device.capabilityOptions.fanspeed_level.units, { en: '', no: '' });
  assert.equal(device.hasCapability('fanspeed_level_set'), false);
});

test('EDA target temperature goes in half degrees', async () => {
  const unit = new FakeUnit({
    44: 0, 45: 2, 50: 50, 53: 50, 135: 210,
  }, { 16: true });
  const device = await startDevice('eda', unit);
  await card(device, 'set-temperature_eda')({ device, temperature: 21.4 });
  assert.deepEqual(unit.writes, ['FC16 unit 1 hreg 135=215']);
  await assert.rejects(card(device, 'set-temperature_eda')({ device, temperature: 31 }), { message: 'invalidTemperature' });
});

test('a refused duration or temperature says which range to choose from', async () => {
  const asked: unknown[][] = [];
  const spy = (device: any) => {
    device.homey.__ = (key: string, tags?: unknown) => {
      asked.push([key, tags]);
      return key;
    };
  };
  const eWind = await startDevice('eWind', mdUnit());
  spy(eWind);
  await assert.rejects(card(eWind, 'start-fireplace')({ device: eWind, minutes: 61 }), { message: 'invalidDuration' });
  const eda = await startDevice('eda', new FakeUnit({
    44: 0, 45: 2, 50: 50, 53: 50, 135: 210,
  }, { 16: true }));
  spy(eda);
  await assert.rejects(card(eda, 'set-temperature_eda')({ device: eda, temperature: 31 }), { message: 'invalidTemperature' });
  assert.deepEqual(asked, [['invalidDuration', { range: '1–60' }], ['invalidTemperature', { range: '10–30' }]]);
});

// ----------------------------------------------------------------- pairing

test('pairing test: reachable, refused, duplicate and not answering', async () => {
  const unit = mdUnit();
  const device = await startDevice('eWind', unit);
  const { driver } = device;
  const other = mdUnit();
  assert.deepEqual(await driver.testConnection({ address: other.address, port: 502 }), { ok: true });
  assert.equal((await driver.testConnection({ address: unit.address, port: 502 })).code, 'duplicate');
  assert.equal((await driver.testConnection({ address: '1.2.3', port: 502 })).code, 'invalid');
  other.reachable = false;
  assert.equal((await driver.testConnection({ address: other.address, port: 502 })).code, 'refused');
  other.reachable = true;
  other.unreadable.add('hreg 44');
  assert.equal((await driver.testConnection({ address: other.address, port: 502 })).code, 'notExvent');
  const silent = mdUnit();
  silent.silent = true;
  const runTimers = holdTimers(device.homey);
  const answer = driver.testConnection({ address: silent.address, port: 502 });
  runTimers(5000);
  assert.equal((await answer).code, 'timeout');
});

test('EDA pairing test tells an MD unit from an EDA unit', async () => {
  const eda = new FakeUnit({
    44: 0, 45: 2, 50: 50, 53: 50, 599: 210,
  }, { 16: true });
  const device = await startDevice('eda', eda);
  const md = new FakeUnit({ 599: 150 });
  assert.equal((await device.driver.testConnection({ address: md.address, port: 502 })).code, 'platform');
  const other = new FakeUnit({ 599: 205 });
  assert.deepEqual(await device.driver.testConnection({ address: other.address, port: 502 }), { ok: true });
});
test('eda: the overpressure button stays off when another mode is picked while the unit lags', async () => {
  const unit = edaUnit({}, { 3: true });
  unit.deriveState = true;
  const device = await startDevice('eda', unit);
  unit.applyWrites = false;
  const shown = await press(device, 'overpressure', false);
  await device.changeMode('0');
  await settle(device);
  await device.pollDevice();
  assert.deepEqual(shown, []);
});

test('eWind shows the unit value on the first poll after a setting write that did not arrive', async () => {
  const unit = mdUnit();
  const device = await startDevice('eWind', unit);
  const before = device.settings.filter_interval_days;
  unit.applyWrites = false;
  await device.onSettings({ oldSettings: { ...device.settings }, newSettings: { ...device.settings, filter_interval_days: 90 }, changedKeys: ['filter_interval_days'] });
  device.settings.filter_interval_days = 90;
  await settle(device);
  await device.pollDevice();
  assert.equal(device.settings.filter_interval_days, before);
});
