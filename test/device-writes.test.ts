import { afterEach, test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  cleanupDevices, coilWrites, createDevice, defaultSettings, edaUnit, mdUnit, readJson, settle, startDevice,
} from './device-harness';

afterEach(cleanupDevices);

function capabilityEvents(device: any): string[] {
  return device.events.filter((event: string) => /Capability|StoreValue/.test(event));
}

test('EDA mode writes turn the other mode coils off', async () => {
  const expected: Record<string, Array<[number, number]>> = {
    0: [[0, 0], [3, 0], [10, 0], [1, 0], [2, 0], [6, 0], [7, 0]],
    1: [[0, 0], [1, 1], [3, 0], [10, 0], [2, 0], [6, 0], [7, 0]],
    2: [[0, 0], [3, 1], [10, 0], [1, 0], [2, 0], [6, 0], [7, 0]],
    3: [[0, 0], [10, 1], [3, 0], [1, 0], [2, 0], [6, 0], [7, 0]],
    4: [[0, 1]],
  };
  for (const [mode, coils] of Object.entries(expected)) {
    const unit = edaUnit();
    const device = await startDevice('eda', unit);
    await device.listeners['edastatus_mode'](mode);
    await settle(device);
    assert.deepEqual(unit.writes, coilWrites(1, 'FC15', coils), `mode ${mode}`);
    assert.equal(device.getCapabilityValue('edastatus_mode'), mode);
    // The unit starts in Home, so choosing Home again changes nothing to report.
    assert.deepEqual(device.triggers, mode === '0' ? [] : [`edastatus_mode_changed {"mode":"${mode}"}`]);
  }
});

test('EDA Home ends a long away set on the panel', async () => {
  const unit = edaUnit({}, { 2: true });
  unit.deriveState = true;
  const device = await startDevice('eda', unit);
  assert.equal(device.getCapabilityValue('edastatus_mode'), '1');
  await device.listeners['edastatus_mode']('0');
  await settle(device);
  await device.pollDevice();
  assert.equal(unit.coils.get(2), false);
  assert.equal(device.getCapabilityValue('edastatus_mode'), '0');
});

test('EDA Away and Boost end overpressure', async () => {
  for (const mode of ['1', '3']) {
    const unit = edaUnit({}, { 3: true });
    unit.deriveState = true;
    const device = await startDevice('eda', unit);
    assert.equal(device.getCapabilityValue('edastatus_mode'), '2');
    await device.listeners['edastatus_mode'](mode);
    await settle(device);
    await device.pollDevice();
    assert.equal(unit.coils.get(3), false);
    assert.equal(device.getCapabilityValue('edastatus_mode'), mode);
    assert.equal(device.getCapabilityValue('overpressure'), false);
  }
});

test('EDA overpressure quick action off only ends overpressure', async () => {
  // Stopped with overpressure still set: the unit stays stopped.
  let unit = edaUnit({}, { 0: true, 3: true });
  unit.deriveState = true;
  let device = await startDevice('eda', unit);
  assert.equal(device.getCapabilityValue('edastatus_mode'), '4');
  assert.equal(device.getCapabilityValue('overpressure'), true);
  await device.listeners['overpressure'](false);
  await settle(device);
  assert.deepEqual(unit.writes, ['FC15 unit 1 coil 3=0']);
  await device.pollDevice();
  assert.equal(device.getCapabilityValue('edastatus_mode'), '4');
  assert.equal(device.getCapabilityValue('overpressure'), false);
  assert.deepEqual(device.triggers, []);

  // Overpressure during away: away stays on, and the poll reports it.
  unit = edaUnit({}, { 1: true, 3: true });
  unit.deriveState = true;
  device = await startDevice('eda', unit);
  assert.equal(device.getCapabilityValue('edastatus_mode'), '2');
  await device.listeners['overpressure'](false);
  await settle(device);
  assert.deepEqual(unit.writes, ['FC15 unit 1 coil 3=0']);
  assert.deepEqual(device.triggers, []);
  await device.pollDevice();
  assert.equal(device.getCapabilityValue('edastatus_mode'), '1');
  assert.deepEqual(device.triggers, ['edastatus_mode_changed {"mode":"1"}']);
});

test('EDA overpressure quick action on starts overpressure like the mode picker', async () => {
  const unit = edaUnit();
  unit.deriveState = true;
  const device = await startDevice('eda', unit);
  await device.listeners['overpressure'](true);
  await settle(device);
  assert.deepEqual(unit.writes, coilWrites(1, 'FC15', [[0, 0], [3, 1], [10, 0], [1, 0], [2, 0], [6, 0], [7, 0]]));
  assert.deepEqual(device.triggers, ['edastatus_mode_changed {"mode":"2"}']);
  await device.pollDevice();
  assert.equal(device.getCapabilityValue('edastatus_mode'), '2');
  assert.deepEqual(device.triggers, ['edastatus_mode_changed {"mode":"2"}']);
});

test('EDA overpressure quick action off reports the mode change right after turning it on', async () => {
  // On and then off again from Homey, well within the echo window of the
  // mode write: the poll after the off write still fires the mode trigger.
  const unit = edaUnit();
  unit.deriveState = true;
  const device = await startDevice('eda', unit);
  await device.listeners['overpressure'](true);
  await settle(device);
  await device.pollDevice();
  device.triggers.length = 0;
  await device.listeners['overpressure'](false);
  await settle(device);
  await device.pollDevice();
  assert.equal(device.getCapabilityValue('edastatus_mode'), '0');
  assert.deepEqual(device.triggers, ['edastatus_mode_changed {"mode":"0"}']);
});

test('EDA heating picker keeps the heating allowed setting in step', async () => {
  const unit = edaUnit();
  unit.deriveState = true;
  const device = await startDevice('eda', unit);
  await device.onSettings({ newSettings: { ...device.settings, heating_allowed: false }, changedKeys: ['heating_allowed'] });
  device.settings.heating_allowed = false;
  await settle(device);
  await device.listeners['heating_allowed']('1');
  await settle(device);
  await device.pollDevice();
  assert.equal(unit.coils.get(54), true);
  assert.equal(device.settings.heating_allowed, true);
});

/** What Homey does with a control: stores the new value and calls the listener. */
async function pick(device: any, capabilityId: string, value: unknown) {
  device.values[capabilityId] = value;
  await device.listeners[capabilityId](value);
  await settle(device);
}

test('EDA controls keep the value written until the unit reports it', async () => {
  const unit = edaUnit();
  const device = await startDevice('eda', unit);
  unit.applyWrites = false;
  await pick(device, 'heating_allowed', '0');
  await pick(device, 'cooling_allowed', '0');
  await pick(device, 'target_temperature.step', 19);
  await pick(device, 'fanspeed_level_set', 0.7);
  const shown = () => ['heating_allowed', 'cooling_allowed', 'target_temperature.step', 'fanspeed_level_set'].map((id) => device.getCapabilityValue(id));
  await device.pollDevice();
  assert.deepEqual(shown(), ['0', '0', 19, 0.7]);
  unit.coils.set(54, false);
  unit.coils.set(52, false);
  unit.hreg.set(135, 190);
  unit.hreg.set(53, 70);
  await device.pollDevice();
  assert.deepEqual(shown(), ['0', '0', 19, 0.7]);
});

test('EDA shows a change made on the panel as soon as the unit has reported the value written', async () => {
  const unit = edaUnit();
  const device = await startDevice('eda', unit);
  await pick(device, 'target_temperature.step', 19);
  await device.pollDevice();
  unit.hreg.set(135, 220);
  await device.pollDevice();
  assert.equal(device.getCapabilityValue('target_temperature.step'), 22);
});

test('EDA controls go back to the unit value when the write is refused', async () => {
  const unit = edaUnit();
  const device = await startDevice('eda', unit);
  for (const target of ['coil 54', 'coil 52', 'hreg 135', 'hreg 53']) unit.failWrites.set(target, ['ModbusException']);
  await pick(device, 'heating_allowed', '0');
  await pick(device, 'cooling_allowed', '0');
  await pick(device, 'target_temperature.step', 19);
  await assert.rejects(pick(device, 'fanspeed_level_set', 0.7), { message: 'writeFailed' });
  await settle(device);
  await device.pollDevice();
  assert.deepEqual(
    ['heating_allowed', 'cooling_allowed', 'target_temperature.step', 'fanspeed_level_set'].map((id) => device.getCapabilityValue(id)),
    ['1', '1', 21, 0.5],
  );
});

test('EDA fan level calls made before the fan type is known keep their order', async () => {
  const unit = edaUnit();
  const device = createDevice('eda', unit, { settings: defaultSettings('eda') });
  await Promise.all([device.setFanLevel(30), device.setFanLevel(40), device.setFanLevel(60)]);
  await settle(device);
  assert.deepEqual(unit.writes.filter((write) => write.includes('hreg 53')), [
    'FC16 unit 1 hreg 53=30', 'FC16 unit 1 hreg 53=40', 'FC16 unit 1 hreg 53=60',
  ]);
});

test('EDA units with AC fans lose the fan level slider once', async () => {
  const unit = edaUnit({}, { 16: false });
  const paired = createDevice('eda', unit, { settings: defaultSettings('eda') });
  await paired.onInit();
  await settle(paired);
  assert.deepEqual(capabilityEvents(paired), [
    'setStoreValue ec_fans=false', 'setCapabilityOptions fanspeed_level {"units":{"en":"","no":""}}', 'removeCapability fanspeed_level_set',
  ]);

  const restarted = createDevice('eda', unit, {
    capabilities: paired.capabilities, store: paired.store, values: paired.values, settings: paired.settings, capabilityOptions: paired.capabilityOptions,
  });
  await restarted.onInit();
  await settle(restarted);
  assert.deepEqual(capabilityEvents(restarted), []);
  assert.equal('fanspeed_level_set' in restarted.listeners, false);
});

test('EDA units with EC fans keep the fan level slider', async () => {
  const unit = edaUnit();
  const device = createDevice('eda', unit, { settings: defaultSettings('eda') });
  await device.onInit();
  await settle(device);
  assert.deepEqual(capabilityEvents(device), ['setStoreValue ec_fans=true']);
  assert.equal(typeof device.listeners['fanspeed_level_set'], 'function');
  assert.equal(device.getCapabilityValue('fanspeed_level_set'), 0.5);

  // Stored as AC, but the unit now reports EC fans: the slider comes back.
  const swapped = createDevice('eda', unit, {
    capabilities: device.capabilities.filter((id: string) => id !== 'fanspeed_level_set'),
    store: { ec_fans: false },
    settings: defaultSettings('eda'),
  });
  await swapped.onInit();
  await settle(swapped);
  assert.ok(swapped.events.includes('addCapability fanspeed_level_set'));
  assert.equal(typeof swapped.listeners['fanspeed_level_set'], 'function');
  assert.equal(swapped.store.ec_fans, true);
});

test('EDA set fan level card is offered only on devices with the slider', () => {
  const card = readJson('app.json').flow.actions.find((action: any) => action.id === 'set-fan-level_eda');
  assert.equal(card.args[0].type, 'device');
  assert.equal(card.args[0].filter, 'driver_id=eda&capabilities=fanspeed_level_set');
});

test('EDA fan level can be set before the first poll', async () => {
  const unit = edaUnit();
  const device = createDevice('eda', unit, { settings: defaultSettings('eda') });
  assert.equal(await device.setFanLevel(40), 40);
  await settle(device);
  assert.deepEqual(unit.writes, ['FC16 unit 1 hreg 53=40']);
  assert.equal(device.store.ec_fans, true);

  const acUnit = edaUnit({}, { 16: false });
  const acDevice = createDevice('eda', acUnit, { settings: defaultSettings('eda') });
  await assert.rejects(acDevice.setFanLevel(40), { message: 'fanLevelUnsupported' });
  assert.deepEqual(acUnit.writes, []);
});

test('EDA fan level on an unreachable unit gives a connection error', async () => {
  const unit = edaUnit();
  unit.reachable = false;
  const device = createDevice('eda', unit, { settings: defaultSettings('eda') });
  await assert.rejects(device.setFanLevel(40), { message: 'noConnection' });

  // A known fan type needs no reading.
  const known = createDevice('eda', unit, { settings: defaultSettings('eda'), store: { ec_fans: false } });
  await assert.rejects(known.setFanLevel(40), { message: 'fanLevelUnsupported' });
});

test('EDA fan level is kept within 20-100% and must be a number', async () => {
  const unit = edaUnit();
  const device = await startDevice('eda', unit);
  for (const [level, written] of [[5, 20], [150, 100], [57.4, 57], [NaN, undefined], [null, undefined], ['', undefined]]) {
    assert.equal(await device.setFanLevel(level), written, `level ${level}`);
  }
  await settle(device);
  assert.deepEqual(unit.writes, ['FC16 unit 1 hreg 53=20', 'FC16 unit 1 hreg 53=100', 'FC16 unit 1 hreg 53=57']);
});

test('EDA status follows every temperature control step', async () => {
  const unit = edaUnit();
  const device = await startDevice('eda', unit);
  const steps: Array<[number, string]> = [[0, '0'], [1, '1'], [2, '2'], [4, '3'], [5, '6'], [6, '7'], [7, '4'], [8, '5'], [9, '8'], [10, '9']];
  const values = readJson('.homeycompose/capabilities/edastatus.json').values.map((value: any) => value.id);
  for (const [step, status] of steps) {
    unit.hreg.set(45, step);
    await device.pollDevice();
    assert.equal(device.getCapabilityValue('edastatus'), status, `HREG 45 = ${step}`);
    assert.ok(values.includes(status));
  }
  unit.hreg.set(45, 3);
  await device.pollDevice();
  assert.equal(device.getCapabilityValue('edastatus'), '9', 'a value the register list does not name keeps the last status');
});

/** Setting id, register or coil and scale of the EDA settings mirrored from the unit. */
const EDA_NUMBER_SETTINGS: Array<[string, number, number]> = [
  ['heating_block_temperature', 196, 10],
  ['cooling_block_temperature', 164, 10],
  ['fireplace_duration_minutes', 56, 1],
  ['filter_interval_days', 538, 1],
];

function composeSetting(driver: string, id: string): any {
  for (const group of readJson(`drivers/${driver}/driver.compose.json`).settings) {
    const setting = group.children.find((child: any) => child.id === id);
    if (setting) return setting;
  }
  return undefined;
}

test('EDA mirrors only unit values within the settings range', async () => {
  for (const [id, register, scale] of EDA_NUMBER_SETTINGS) {
    const { min, max } = composeSetting('eda', id);
    for (const [value, mirrored] of [[min - 1 / scale, false], [max + 1 / scale, false], [min, true], [max, true]]) {
      const unit = edaUnit();
      const device = await startDevice('eda', unit);
      device.settings[id] = (min + max) / 2;
      unit.hreg.set(register, Math.round(Number(value) * scale) & 0xffff);
      await device.pollDevice();
      assert.equal(device.settings[id], mirrored ? value : (min + max) / 2, `${id} = ${value}`);
    }
  }
});

test('EDA mirrored settings wait for their own writes', async (t) => {
  const unit = edaUnit();
  const device = await startDevice('eda', unit);
  const changed = {
    heating_allowed: false, cooling_allowed: false, heating_block_temperature: 18, cooling_block_temperature: 20, fireplace_duration_minutes: 15, filter_interval_days: 90,
  };
  // The writes have not reached the unit when the next poll reads it.
  unit.applyWrites = false;
  await device.onSettings({ oldSettings: { ...device.settings }, newSettings: { ...device.settings, ...changed }, changedKeys: Object.keys(changed) });
  Object.assign(device.settings, changed);
  await device.pollDevice();
  assert.deepEqual(device.events.filter((event: string) => event.startsWith('setSettings')), []);
  for (const [id, value] of Object.entries(changed)) assert.equal(device.settings[id], value, id);

  // A change made on the panel to a setting Homey did not write still shows.
  unit.coils.set(49, false);
  await device.pollDevice();
  assert.deepEqual(device.events.filter((event: string) => event.startsWith('setSettings')), ['setSettings {"service_reminder":false}']);

  // A write that never arrives: after the settle time the unit's value shows again.
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 31 * 1000);
  device.events.length = 0;
  await device.pollDevice();
  const unitValues = {
    heating_allowed: true, cooling_allowed: true, heating_block_temperature: 25, cooling_block_temperature: 16, fireplace_duration_minutes: 10, filter_interval_days: 180,
  };
  for (const [id, value] of Object.entries(unitValues)) assert.equal(device.settings[id], value, id);
});

test('EDA mirrored settings follow writes that arrived', async () => {
  const unit = edaUnit();
  const device = await startDevice('eda', unit);
  const changed = { heating_block_temperature: -5, cooling_block_temperature: 17.5, fireplace_duration_minutes: 15 };
  await device.onSettings({ oldSettings: { ...device.settings }, newSettings: { ...device.settings, ...changed }, changedKeys: Object.keys(changed) });
  Object.assign(device.settings, changed);
  await settle(device);
  assert.deepEqual(unit.writes, ['FC16 unit 1 hreg 56=15', 'FC16 unit 1 hreg 57=15', 'FC16 unit 1 hreg 196=65486', 'FC16 unit 1 hreg 164=175']);
  await device.pollDevice();
  assert.deepEqual(device.events.filter((event: string) => event.startsWith('setSettings')), []);
  assert.equal(device.settings.heating_block_temperature, -5);
});

test('EDA writes skip values outside the settings range', async () => {
  const unit = edaUnit();
  const device = await startDevice('eda', unit);
  // The settings dialog shows why a value is refused.
  const save = (id: string, value: unknown) => device.onSettings({ newSettings: { ...device.settings, [id]: value }, changedKeys: [id] });
  for (const value of [25.5, -5.5, NaN, null, '', 'warm']) {
    await assert.rejects(save('heating_block_temperature', value), { message: 'settings.invalidNumber' });
  }
  for (const value of [4.5, 40.5, 20.25]) {
    await assert.rejects(save('cooling_block_temperature', value), { message: 'settings.invalidNumber' });
  }
  // A setting the driver does not have is an error, not a write that went nowhere.
  await assert.rejects(device.writeUnitSetting('no_such_setting', 1), /No unit setting no_such_setting/);
  const card = (id: string) => device.flowCards.get(id).listener;
  // A tag can give the cards any number; they fail rather than do nothing.
  for (const temperature of [40, -5.5, 'warm']) {
    await assert.rejects(card('set-heating-block-temperature_eda')({ device, temperature }), { message: 'settings.invalidNumber' });
  }
  for (const temperature of [-3, 40.5]) {
    await assert.rejects(card('set-cooling-block-temperature_eda')({ device, temperature }), { message: 'settings.invalidNumber' });
  }
  for (const minutes of [0, 61, 2.5, NaN]) {
    await assert.rejects(card('set-overpressure-duration_eda')({ device, minutes }), { message: 'invalidDuration' });
  }
  await settle(device);
  assert.deepEqual(unit.writes, []);
  assert.deepEqual(device.events, []);

  await card('set-heating-block-temperature_eda')({ device, temperature: 25 });
  await card('set-cooling-block-temperature_eda')({ device, temperature: 5 });
  await card('set-overpressure-duration_eda')({ device, minutes: 60 });
  await card('set-heating-block-temperature_eda')({ device, temperature: -5 });
  await card('set-cooling-block-temperature_eda')({ device, temperature: 40 });
  await settle(device);
  assert.deepEqual(unit.writes, [
    'FC16 unit 1 hreg 196=250', 'FC16 unit 1 hreg 164=50', 'FC16 unit 1 hreg 56=60', 'FC16 unit 1 hreg 57=60',
    'FC16 unit 1 hreg 196=65486', 'FC16 unit 1 hreg 164=400',
  ]);
  assert.deepEqual(device.events, [
    'setSettings {"heating_block_temperature":25}', 'setSettings {"cooling_block_temperature":5}', 'setSettings {"fireplace_duration_minutes":60}',
    'setSettings {"heating_block_temperature":-5}', 'setSettings {"cooling_block_temperature":40}',
  ]);
});

test('EDA unit ID setting falls back to 1', () => {
  const unit = edaUnit();
  for (const [setting, id] of [[undefined, 1], [1, 1], [7, 7], ['3', 3], [0, 1], [256, 1], [2.5, 1], ['x', 1]]) {
    const device = createDevice('eda', unit, { settings: { unit_id: setting } });
    assert.equal(device.modbusOptions.unitId, id, `unit_id ${setting}`);
  }
});

/**
 * What the mode picker and the other controls write on eWind and eAir. Away,
 * fireplace and boost turn their own coil on first and the other mode coils
 * off after it; eAir also ends a long away (coil 2) on Home and Enhanced.
 */
function mdWrites(driver: 'eWind' | 'eAir'): string[] {
  const coil = (address: number, value: number) => `FC5 unit 255 coil ${address}=${value}`;
  const longAway = driver === 'eAir' ? [coil(2, 0)] : [];
  return [
    // Mode 0 (Home) to 5 (Enhanced ventilation)
    coil(0, 0), coil(1, 0), coil(3, 0), coil(10, 0), ...longAway, 'FC6 unit 255 hreg 50=2',
    coil(0, 0), coil(1, 1), coil(3, 0), coil(10, 0),
    coil(0, 0), coil(3, 1), coil(1, 0), coil(10, 0),
    coil(0, 0), coil(10, 1), coil(1, 0), coil(3, 0),
    coil(0, 1),
    coil(0, 0), coil(1, 0), coil(3, 0), coil(10, 0), ...longAway, 'FC6 unit 255 hreg 50=3',
    // Eco mode, heating coil, target temperature
    coil(40, 1), coil(54, 0), 'FC6 unit 255 hreg 135=210',
    // Settings: filter interval, fireplace duration
    'FC6 unit 255 hreg 538=90', 'FC6 unit 255 hreg 56=20', 'FC6 unit 255 hreg 57=20',
    // Reset filter reminder
    'FC6 unit 255 hreg 710=0',
  ];
}

for (const driver of ['eWind', 'eAir'] as const) {
  test(`${driver} writes`, async () => {
    const unit = mdUnit({
      44: 0, 45: 2, 50: 2, 56: 10, 57: 10, 135: 200, 538: 120, 710: 25,
    });
    const device = await startDevice(driver, unit);
    const statusMode = `${driver}status_mode`;
    for (const mode of ['0', '1', '2', '3', '4', '5']) {
      await device.listeners[statusMode](mode);
      await settle(device);
    }
    await device.listeners['ecomode_mode']('1');
    await device.listeners['heating_coil_state']('0');
    await device.listeners['target_temperature.step'](21);
    await device.onSettings({
      newSettings: { ...device.settings, filter_interval_days: 90, fireplace_duration_minutes: 20 },
      changedKeys: ['filter_interval_days', 'fireplace_duration_minutes'],
    });
    await device.flowCards.get(device.driverCards.ids.resetFilterReminder).listener({ device });
    await settle(device);
    assert.deepEqual(unit.writes, mdWrites(driver));
    // Home was the mode already, so the first pick reports nothing.
    assert.deepEqual(device.triggers, ['1', '2', '3', '4', '5'].map((mode) => `${device.driverCards.ids.statusModeChanged} {"mode":"${mode}"}`));
  });

  test(`${driver} status and mirrored settings`, async () => {
    const unit = mdUnit({
      44: 0, 45: 8, 50: 2, 56: 10, 57: 10, 135: 200, 538: 120, 710: 25,
    });
    const device = await startDevice(driver, unit);
    const status = `${driver}status`;
    assert.equal(device.getCapabilityValue(status), '5');
    for (const step of [5, 9, 10]) {
      unit.hreg.set(45, step);
      await device.pollDevice();
      assert.equal(device.getCapabilityValue(status), '5', `HREG 45 = ${step} is not a step on ${driver}`);
    }
    unit.hreg.set(45, 6);
    await device.pollDevice();
    assert.equal(device.getCapabilityValue(status), '6', 'summer night cooling');
    unit.hreg.set(45, 2 | 16384);
    await device.pollDevice();
    assert.equal(device.getCapabilityValue(status), '2', 'the step is bits 0-3; pre-heating (bit 14) leaves it alone');
    // The fireplace duration shown is the default in HREG 57, which the unit
    // runs after a restart; the filter interval is mirrored within 1-365.
    unit.hreg.set(56, 61);
    unit.hreg.set(538, 400);
    await device.pollDevice();
    assert.deepEqual(device.events.filter((event: string) => event.startsWith('setSettings')), []);
    unit.hreg.set(57, 30);
    await device.pollDevice();
    assert.equal(device.settings.fireplace_duration_minutes, 30);
  });
}
