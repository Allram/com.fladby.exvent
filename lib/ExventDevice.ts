import * as net from 'net';
import * as Modbus from 'jsmodbus';
import Homey from 'homey';
import {
  Measurement, RegisterMap, describeError, readModbus, requestFailure,
} from './modbus';
import {
  EXVENT_COILS, EXVENT_HOLDING_REGISTERS, UNIT_BOOST_BITS, controllerOutputs, exventStatus, exventStatusMode,
} from './exvent';
import {
  ALARM_NAMES, AlarmNames, alarmOn, alarmText,
} from './alarms';
import { DriverCards, withTimeout } from './flowCards';
import {
  inRange, isValidHost, isValidPort, toNumber,
} from './settings';

const POLL_INTERVAL = 60 * 1000;
const CONNECTION_RETRY_MIN = 5000;
const CONNECTION_RETRY_MAX = 30000;
/** How long a connection attempt may take before it is given up. */
const CONNECT_TIMEOUT_MS = 10000;
const WRITE_SPACING_MS = 1000;
/** How many times a write is sent again after a timeout or a lost connection. */
const WRITE_RETRIES = 2;
const MODBUS_TIMEOUT = 5000;
const MODBUS_UNIT_ID = 255;
/**
 * How much may arrive between two good polls. A poll and the writes around it
 * are answered with a few kB; jsmodbus keeps what it cannot parse in memory,
 * without a limit of its own.
 */
const MAX_BYTES_BETWEEN_POLLS = 64 * 1024;
const CONFIRM_POLL_DELAY_MS = 3000;
/** Failed polls in a row before the device shows that the unit does not answer. */
const NO_CONNECTION_WARNING_AFTER = 3;
/** How long good polls leave the warning about a failed write up, so there is time to see it. */
const WRITE_WARNING_MS = 5 * 60 * 1000;
/** How long the settings dialog waits for the writes to the unit. */
const SETTINGS_WRITE_TIMEOUT_MS = 25 * 1000;
/**
 * How long after a mode write a reading of a mode before it counts as stale
 * rather than as a change. The unit needs a poll or two before it reports
 * the new mode, and its own boost flags can linger for a cycle.
 */
const MODE_WRITE_SETTLE_MS = 2 * POLL_INTERVAL;

/** A device setting whose value lives on the unit. */
export interface UnitSetting {
  /** The coil it is written to and read from, by key in the coil map. */
  coil?: string;
  /** The holding registers it is written to, by key; the first is the one read. */
  registers?: string[];
  /** Holding register addresses, for a setting written to registers the poll does not read. */
  addresses?: number[];
  /**
   * Register value per unit of the setting, e.g. 10 for tenths of a degree;
   * 1 when left out. Only values the register can hold exactly are valid.
   */
  scale?: number;
  /** The min and max, as in driver.compose.json. Values outside are neither written nor mirrored. */
  range?: [number, number];
  /** Whether the poll copies the unit's value into the setting; settings that need more than a plain copy leave it out. */
  mirror?: boolean;
}

/**
 * Readings shown as they are in a capability, or divided by 10 for tenths of
 * a degree. A capability the device does not have is left alone.
 */
const DIRECT_READINGS: Array<[key: string, capabilityId: string, divisor?: number]> = [
  ['air_outside', 'measure_temperature.outsideAir', 10],
  ['air_extract', 'measure_temperature.extractAir', 10],
  ['air_supply', 'measure_temperature.step', 10],
  ['air_supply_HRC', 'measure_temperature.supplyAirHRC', 10],
  ['air_exhaust', 'measure_temperature.exhaustAir', 10],
  ['air_humidity', 'measure_humidity.extractAir'],
  ['air_supply_eff', 'efficiency.supplyEff'],
  ['air_extract_eff', 'efficiency.extractEff'],
  ['fan_speed_level', 'fanspeed_level'],
  ['supply_fan_speed', 'fan_output.supply'],
  ['extract_fan_speed', 'fan_output.extract'],
];

interface WriteSequence {
  aborted: boolean;
  /** Chosen in the mode picker, which shows the mode at once. */
  picked?: boolean;
}

interface WriteOptions {
  /** What is written, for the log, e.g. 'coil 10=1'. */
  label: string;
  sequence?: WriteSequence;
  /** A step the sequence cannot do without, such as the stop coil or the mode's own coil. */
  critical?: boolean;
  /** The device setting the write belongs to, so the poll does not mirror it back meanwhile. */
  setting?: string;
  /** The value of that setting the unit should report back once it has the write. */
  settingValue?: number | boolean;
  /** A step that writes nothing to the unit, so it needs no pause before it. */
  local?: boolean;
}

interface QueuedWrite extends WriteOptions {
  op: () => Promise<unknown>;
  attempts: number;
  resolve: () => void;
  reject: (err: Error) => void;
}

/** A mode written from Homey that the unit has not confirmed yet; the mode is knownMode. */
interface PendingMode {
  /** The modes the unit may still report: the one before, and those before it that were not confirmed either. */
  stale: unknown[];
  until: number;
}

/** One step of a mode sequence: a coil or holding register write. */
type ModeStep = { coil: number; value: boolean; critical?: boolean } | { hreg: number; value: number; critical?: boolean };

/**
 * Shared implementation for all drivers. eWind and eAir only provide
 * capability names, flow card ids and register maps; EDA also overrides
 * the write function codes, mode coils and status decoding through the
 * protected hooks. Connection, polling and the write queue are shared.
 */
export abstract class ExventModbusDevice extends Homey.Device {
    /** e.g. 'eWindstatus' */
    protected abstract readonly statusCapability: string;
    /** e.g. 'eWindstatus_mode' */
    abstract readonly statusModeCapability: string;
    /** The writable capability that allows or blocks heating (coil 54). */
    readonly heatingCoilCapability: string = 'heating_coil_state';
    protected abstract readonly driverCards: DriverCards;

    /**
     * Whether writes use "write multiple coils/registers" (function codes 15
     * and 16) instead of "write single" (5 and 6). Some gateways acknowledge
     * a single write without passing it on to the unit.
     */
    protected readonly useMultipleWrites: boolean = false;

    /**
     * The Modbus unit ID to address, given the device's unit_id setting.
     * Called without it at startup; drivers with the setting read it then.
     */
    protected modbusUnitId(setting?: unknown): number {
      return MODBUS_UNIT_ID;
    }

    /** Whether the unit has the Enhanced ventilation mode (panel fan speed level 3 in HREG 50). */
    protected readonly enhancedVentilation: boolean = true;

    /** The target temperatures the unit accepts, in °C, and the step they are rounded to. */
    protected readonly setpointRange: [number, number] = [15, 22];
    protected readonly setpointStep: number = 1;

    /**
     * Holding registers the overpressure duration setting is written to. On
     * eWind and eAir HREG 56 is the active duration, but the unit overwrites
     * it at startup with the default in HREG 57, so both are written. EDA
     * units run overpressure for the minutes in HREG 56 too.
     */
    protected readonly overpressureDurationRegisters: number[] = [56, 57];

    /** The range of the boost duration setting (HREG 66), on drivers that have it. */
    protected readonly boostDurationRange: [number, number] = [1, 500];

    /**
     * How long a value just written to a setting wins over a different value
     * read back from the unit. 0 where the unit has the write once it is
     * acknowledged.
     */
    protected readonly settingSettleMs: number = 0;

    /**
     * Mode coils of which only one may be on, and the coil of each mode
     * (null for Home and Enhanced ventilation, which have none). A mode
     * starts the unit, turns its own coil on and then all the others off;
     * Off only sets the stop coil.
     */
    protected readonly exclusiveModeCoils: number[] = [1, 3, 10];
    protected readonly modeCoils: Record<string, number | null> = {
      0: null, 1: 1, 2: 3, 3: 10, 5: null,
    };

    /** The long away coil, turned off by Home and Enhanced ventilation, on units that have one. */
    protected readonly longAwayCoil: number | null = null;

    /** The names of the alarm types in HREG 385. */
    protected readonly alarmNames: AlarmNames = ALARM_NAMES;

    registers: RegisterMap = { ...EXVENT_HOLDING_REGISTERS };
    coilRegisters: RegisterMap = { ...EXVENT_COILS };

    socket: net.Socket | null = null;
    client: any = null;

    modbusOptions = {
      host: String(this.getSetting('address') ?? '').trim(),
      port: this.getSetting('port'),
      unitId: this.modbusUnitId(),
    };

    /** Whether the unit is boosting the fans on its own (HREG 44 bits 64, 128 and 256). */
    unitBoosting: boolean | undefined;

    /**
     * The fireplace duration in force (HREG 56) at the last poll; the setting
     * shows the default (HREG 57) on units that report it.
     */
    private activeFireplaceMinutes?: number;

    private intervalId: any = null;
    private connectionRetryId: any = null;
    private confirmPollTimeout: any = null;
    private pollingInProgress: boolean = false;
    private pollAgain: boolean = false;
    private isActive: boolean = true;
    private isConnected: boolean = false;
    private connectingPromise: Promise<void> | null = null;
    private connectAttempt: { reject: (err: Error) => void; timer: any } | null = null;
    private socketHandlers: Array<[string, (...args: any[]) => void]> = [];
    private connectionRetryDelay: number = CONNECTION_RETRY_MIN;
    /** A connection attempt has failed since the last connection. */
    private pollOnConnect: boolean = false;
    private writeQueue: QueuedWrite[] = [];
    private drainingWriteQueue: boolean = false;
    private failedPolls: number = 0;
    /** Received from the unit since the last good poll or the last connection. */
    private bytesReceived: number = 0;
    private warning: 'noConnectionWarning' | 'writeFailedWarning' | null = null;
    private warningAt: number = 0;
    /** Mode sequences queued or on their way to the unit. */
    private modeWritesPending: number = 0;
    private pendingMode: PendingMode | null = null;
    /** The mode last written to or read from the unit; the capability may already show one just picked. */
    private knownMode: unknown;
    /** A quick action just turned off, whose mode the unit may still report for a while. */
    private quickOff: { mode: string; until: number } | null = null;
    /**
     * Per setting: how many writes are queued or on their way, and the value
     * of the last one the unit should report back, and when it was queued.
     */
    private readonly settingWrites = new Map<string, { pending: number; value?: number | boolean; at?: number }>();
    /** Counts finished setting and mode writes, so a poll that started before one does not put back what it read. */
    private writeSeq: number = 0;
    /** writeSeq when the last mode write finished. */
    private modeWriteSeq: number = 0;
    private settingsSaving: boolean = false;

    /** unitSettings() and its coils, built on first use. */
    private settingTableCache?: Record<string, UnitSetting>;
    private settingByCoil?: Map<number, string>;
    /** The formatter of lastPollTime and the language and time zone it was made for. */
    private pollTimeFormatter: { key: string; format: Intl.DateTimeFormat } | null = null;
    /** The last text logged per topic by logOnce. */
    private readonly loggedOnce = new Map<string, string>();
    private modeLog: any = null;

    // ---------------------------------------------------------------- lifecycle

    async onInit() {
      this.isActive = true;
      await this.syncCapabilities();
      this.knownMode = this.getCapabilityValue(this.statusModeCapability);
      this.registerCapabilityListeners();
      this.connectSocket();
      this.modeLog = await this.openModeLog();
      this.intervalId = this.homey.setInterval(() => {
        if (this.isActive) this.pollDevice().catch(this.error);
      }, POLL_INTERVAL);
      // Not awaited: a unit that does not answer must not hold up the start.
      this.pollDevice().catch(this.error);
    }

    async onAdded() {
      this.homey.setTimeout(() => {
        if (this.isActive) this.pollDevice().catch(this.error);
      }, 10000);
    }

    async onUninit() {
      this.cleanup();
    }

    async onDeleted() {
      this.cleanup();
      if (this.modeLog) await this.homey.insights.deleteLog(this.modeLog).catch(this.error);
      this.modeLog = null;
    }

    /** Stops polling and reconnecting and closes the socket. Safe to call more than once. */
    cleanup() {
      this.isActive = false;
      if (this.intervalId) {
        this.homey.clearInterval(this.intervalId);
        this.intervalId = null;
      }
      if (this.confirmPollTimeout) {
        this.homey.clearTimeout(this.confirmPollTimeout);
        this.confirmPollTimeout = null;
      }
      this.clearRetryConnection();
      for (const item of this.writeQueue.splice(0)) item.reject(new Error('Device removed'));
      this.teardownSocket();
    }

    delay(ms: number) {
      return new Promise((resolve) => {
        this.homey.setTimeout(resolve, ms);
      });
    }

    /**
     * Guard against acting on stale/deleted devices; Homey returns 404 when a
     * flow or capability change targets a missing device entry.
     */
    isUsable(): boolean {
      return this.isActive && this.getAvailable();
    }

    // --------------------------------------------------------------- connection

    private attachSocketListeners(socket: net.Socket) {
      socket.setKeepAlive(true, 30 * 1000);
      socket.setTimeout(0);
      // Only this socket's own events count; a socket that has been replaced
      // may still report its end after the new one is up.
      const onGone = (err?: any) => {
        if (!this.isActive || socket !== this.socket) return;
        const wasConnected = this.isConnected;
        this.teardownSocket();
        if (wasConnected) this.log(`Connection to ${this.modbusOptions.host} lost${err ? `: ${describeError(err)}` : ''}`);
        this.retryConnection();
      };
      const onConnect = () => {
        if (!this.isActive || socket !== this.socket) return;
        this.isConnected = true;
        this.bytesReceived = 0;
        this.connectionRetryDelay = CONNECTION_RETRY_MIN;
        this.clearRetryConnection();
        this.log(`Connected to ${this.modbusOptions.host}:${this.modbusOptions.port}`);
        // Read the unit now rather than at the next minute. Only after a failed
        // attempt: a unit that accepts connections but does not answer reads
        // would otherwise be connected to and read in a loop.
        if (this.pollOnConnect && !this.pollingInProgress) this.pollDevice().catch(this.error);
        this.pollOnConnect = false;
      };
      const onData = (data: Buffer) => {
        this.bytesReceived += data.length;
        if (this.bytesReceived > MAX_BYTES_BETWEEN_POLLS) onGone(new Error('More data than the unit was asked for'));
      };
      this.socketHandlers = [['end', () => onGone()], ['error', onGone], ['close', () => onGone()], ['connect', onConnect], ['data', onData]];
      for (const [event, handler] of this.socketHandlers) socket.on(event, handler);
    }

    /**
     * Starts a connection attempt unless one is under way. The attempt ends
     * with the connect event, an error, a close, or CONNECT_TIMEOUT_MS.
     */
    connectSocket() {
      // A live connection is kept: callers that want a new one (a changed
      // address) tear the old one down first.
      if (!this.isActive || this.connectingPromise || this.isConnected) return;
      this.teardownSocket();
      const socket = new net.Socket();
      this.socket = socket;

      // The attempt's own listeners go first, so a failed attempt rejects
      // with its own error before the socket listeners tear it down.
      const promise = new Promise<void>((resolve, reject) => {
        const timer = this.homey.setTimeout(() => socket.destroy(new Error('Connect timeout')), CONNECT_TIMEOUT_MS);
        const done = (err?: Error) => {
          this.homey.clearTimeout(timer);
          if (err) reject(err);
          else resolve();
        };
        this.connectAttempt = { reject: done, timer };
        socket.once('connect', () => done());
        socket.once('error', (err: Error) => done(err));
        socket.once('close', () => done(new Error('Socket closed')));
        socket.connect({ host: this.modbusOptions.host, port: this.modbusOptions.port });
      });
      this.attachSocketListeners(socket);
      this.client = new Modbus.client.TCP(socket, this.modbusOptions.unitId, MODBUS_TIMEOUT);
      const settled = promise.finally(() => {
        // A newer attempt may have replaced this one; leave its state alone.
        if (this.connectingPromise === settled) {
          this.connectingPromise = null;
          this.connectAttempt = null;
        }
      });
      // Callers awaiting via ensureConnected() see the rejection; this also
      // prevents an unhandled rejection when nobody is waiting.
      settled.catch(() => {
        this.pollOnConnect = true;
      });
      this.connectingPromise = settled;
    }

    retryConnection() {
      if (!this.isActive) return; // Do not retry if device has been deleted
      if (this.connectionRetryId || this.connectingPromise) return;
      this.connectionRetryId = this.homey.setTimeout(() => {
        this.connectionRetryId = null;
        if (!this.isActive) return;
        this.connectSocket();
        this.connectionRetryDelay = Math.min(CONNECTION_RETRY_MAX, this.connectionRetryDelay * 2);
      }, this.connectionRetryDelay);
    }

    clearRetryConnection() {
      if (this.connectionRetryId) {
        this.homey.clearTimeout(this.connectionRetryId);
        this.connectionRetryId = null;
      }
    }

    /**
     * Closes the socket. Only this app's own listeners are removed, so
     * jsmodbus still sees the close and rejects its pending requests at once
     * instead of letting each of them time out. An attempt still under way
     * is rejected, so nothing waits on it forever.
     */
    teardownSocket() {
      const { socket } = this;
      const attempt = this.connectAttempt;
      this.socket = null;
      this.client = null;
      this.isConnected = false;
      this.connectingPromise = null;
      this.connectAttempt = null;
      if (socket) {
        for (const [event, handler] of this.socketHandlers) socket.off(event, handler);
        this.socketHandlers = [];
        // A late error from the closed socket must not become an unhandled event.
        socket.on('error', () => {});
        socket.destroy();
      }
      if (attempt) attempt.reject(new Error('Socket torn down'));
    }

    ensureConnected(): Promise<void> {
      if (this.isConnected) return Promise.resolve();
      if (!this.connectingPromise) this.connectSocket();
      return this.connectingPromise ?? Promise.reject(new Error(this.homey.__('noConnection')));
    }

    // ------------------------------------------------------------------ polling

    /**
     * Reads the unit. A poll asked for while one is running (such as the
     * confirmation poll after a write) runs again as soon as it is done.
     */
    async pollDevice() {
      if (!this.isActive) return;
      if (this.pollingInProgress) {
        this.pollAgain = true;
        return;
      }
      this.pollingInProgress = true;
      try {
        do {
          this.pollAgain = false;
          await this.pollOnce();
        } while (this.pollAgain && this.isActive);
      } finally {
        this.pollingInProgress = false;
      }
    }

    private async pollOnce() {
      try {
        await this.ensureConnected();
      } catch (err) {
        await this.pollFailed(err);
        return;
      }
      const { client } = this;
      const seq = this.writeSeq;
      let result: Record<string, Measurement>;
      try {
        const holding = await readModbus(client, this.registers, 'holding');
        const coils = await readModbus(client, this.coilRegisters, 'coil');
        result = { ...holding, ...coils };
      } catch (err) {
        // Only the connection this poll used is torn down: a newer one may
        // already have replaced it while the poll was timing out.
        if (this.client === client) {
          this.teardownSocket();
          this.retryConnection();
        }
        await this.pollFailed(err);
        return;
      }
      if (!this.isActive) return;
      await this.pollSucceeded();
      try {
        await this.processResult(result, seq);
      } catch (err) {
        this.error('Could not process the values read from the unit:', err);
      }
      try {
        await this.setCapabilityValue(
          'lastPollTime',
          this.pollTimeFormat().format(new Date()),
        );
      } catch {
        // Ignore errors if device is deleted
      }
    }

    private async pollFailed(err: unknown) {
      if (!this.isActive) return;
      this.failedPolls++;
      if (this.failedPolls === 1) this.log(`Poll failed: ${describeError(err)}`);
      if (this.failedPolls >= NO_CONNECTION_WARNING_AFTER) await this.showWarning('noConnectionWarning');
    }

    private async pollSucceeded() {
      if (this.failedPolls > 0) this.log(`Unit answers again after ${this.failedPolls} failed poll(s)`);
      this.failedPolls = 0;
      this.bytesReceived = 0;
      // A poll that works says nothing about a command that did not arrive.
      if (this.warning === 'noConnectionWarning' || (this.warning && Date.now() - this.warningAt >= WRITE_WARNING_MS)) {
        await this.clearWarning();
      }
    }

    /** No connection explains a failed write, so it is not replaced by one. */
    private async showWarning(key: 'noConnectionWarning' | 'writeFailedWarning') {
      if (!this.isActive || (this.warning === 'noConnectionWarning' && key === 'writeFailedWarning')) return;
      this.warningAt = Date.now();
      if (this.warning === key) return;
      this.warning = key;
      await this.setWarning(this.homey.__(key)).catch(this.error);
    }

    private async clearWarning() {
      this.warning = null;
      await this.unsetWarning().catch(this.error);
    }

    /**
     * Re-read the device shortly after commands have been sent, so Homey
     * reflects the unit's actual state without waiting for the next
     * 60-second poll.
     */
    private scheduleConfirmationPoll() {
      if (!this.isActive) return;
      if (this.confirmPollTimeout) this.homey.clearTimeout(this.confirmPollTimeout);
      this.confirmPollTimeout = this.homey.setTimeout(() => {
        this.confirmPollTimeout = null;
        if (this.isActive) this.pollDevice().catch(this.error);
      }, CONFIRM_POLL_DELAY_MS);
    }

    // -------------------------------------------------------------- write queue

    /**
     * Writes are serialized through a FIFO queue with a pause between each
     * command, so concurrent flows/capability changes cannot cancel each
     * other's writes and the Modbus module is never flooded. The promise
     * settles when the write has been sent or has finally failed.
     */
    protected enqueueWrite(op: () => Promise<unknown>, options: WriteOptions): Promise<void> {
      if (!this.isActive) return Promise.reject(new Error('Device removed'));
      let resolve!: () => void;
      let reject!: (err: Error) => void;
      const promise = new Promise<void>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      // Callers that do not wait for the write must not cause an unhandled rejection.
      promise.catch(() => {});
      const write = options.setting ? this.settingWrites.get(options.setting) ?? { pending: 0 } : undefined;
      if (write) {
        write.pending++;
        if (options.settingValue !== undefined) Object.assign(write, { value: options.settingValue, at: Date.now() });
        this.settingWrites.set(options.setting as string, write);
      }
      const settle = () => {
        if (!write) return;
        write.pending--;
        this.writeSeq++;
      };
      // A value the unit never got is not held against what it reports.
      const forget = () => {
        if (write && write.pending === 0 && write.value === options.settingValue) Object.assign(write, { value: undefined, at: undefined });
      };
      this.writeQueue.push({
        ...options,
        op,
        attempts: 0,
        resolve: () => {
          settle();
          resolve();
        },
        reject: (err) => {
          settle();
          forget();
          reject(err);
        },
      });
      this.drainWriteQueue().catch(this.error);
      return promise;
    }

    private async drainWriteQueue() {
      if (this.drainingWriteQueue) return;
      this.drainingWriteQueue = true;
      let didWrite = false;
      let failed = false;
      try {
        while (this.isActive && this.writeQueue.length > 0) {
          const item = this.writeQueue[0];
          if (item.sequence && item.sequence.aborted) {
            this.writeQueue.shift();
            item.reject(new Error(this.homey.__('writeFailed')));
            continue;
          }
          let client: any = null;
          try {
            await this.ensureConnected();
            client = this.client;
            await item.op();
            this.writeQueue.shift();
            item.resolve();
            if (!item.local) didWrite = true;
          } catch (err) {
            item.attempts++;
            const failure = requestFailure(err);
            if (failure === 'exception' || item.attempts > WRITE_RETRIES) {
              this.writeQueue.shift();
              failed = true;
              if (item.sequence && item.critical) item.sequence.aborted = true;
              this.error(`Write ${item.label} failed${failure === 'exception' ? '' : ` after ${item.attempts} attempts`}: ${describeError(err)}`);
              item.reject(new Error(this.homey.__('writeFailed')));
            } else {
              // An answer that came too late or a dead connection leaves the
              // transaction stream out of step: start over on a new connection.
              // An out-of-sync write most likely reached the unit already; all
              // writes are absolute values, so sending it again is harmless.
              if ((failure === 'timeout' || failure === 'outOfSync') && client && this.client === client) this.teardownSocket();
              this.log(`Write ${item.label} ${failure === 'outOfSync' ? 'unconfirmed' : 'failed'} (${describeError(err)}), trying again`);
            }
          }
          // The pause a local step skips is taken after it instead, so the
          // next write to the unit is spaced from the last one.
          const next = this.writeQueue[0];
          if (next ? !next.local || next.sequence?.aborted : item.local) await this.delay(WRITE_SPACING_MS);
        }
      } finally {
        this.drainingWriteQueue = false;
        if (failed) await this.showWarning('writeFailedWarning');
        else if (didWrite && this.warning === 'writeFailedWarning') await this.clearWarning();
        if (didWrite || failed) this.scheduleConfirmationPoll();
      }
    }

    /**
     * The address of a register or coil in this driver's map, so writes go to
     * the address the poll reads. Throws on a driver without it.
     */
    protected address(map: RegisterMap, key: string): number {
      const entry = map[key];
      if (!entry) throw new Error(`No ${key} register on this unit`);
      return entry[0];
    }

    sendHoldingRequest(register: number, value: number, options: Partial<WriteOptions> = {}): Promise<void> {
      return this.enqueueWrite(() => (this.useMultipleWrites
        ? this.client.writeMultipleRegisters(register, [value & 0xffff])
        : this.client.writeSingleRegister(register, value)), { label: `hreg ${register}=${value}`, ...options });
    }

    sendCoilRequest(register: number, value: boolean, options: Partial<WriteOptions> = {}): Promise<void> {
      const setting = options.setting ?? this.settingOfCoil(register);
      if (setting && !options.setting) options = { ...options, setting, settingValue: value };
      return this.enqueueWrite(() => (this.useMultipleWrites
        ? this.client.writeMultipleCoils(register, [value])
        : this.client.writeSingleCoil(register, value)), { label: `coil ${register}=${value ? 1 : 0}`, ...options });
    }

    // -------------------------------------------------------------------- modes

    /**
     * The writes that put the unit in a mode. The stop coil and the mode's
     * own coil are critical: if one of them does not get through, the rest is
     * skipped and the unit stays in the mode it had. The mode's coil goes on
     * before the others go off, so a running unit does not pass through Home
     * between two modes.
     */
    protected modeSteps(value: string): ModeStep[] {
      if (value === '4') return [{ coil: 0, value: true, critical: true }];
      if (!(value in this.modeCoils)) return [];
      const off = (coil: number): ModeStep => ({ coil, value: false });
      const modeCoil = this.modeCoils[value];
      const steps: ModeStep[] = [
        { coil: 0, value: false, critical: true },
        ...(modeCoil !== null ? [{ coil: modeCoil, value: true, critical: true }] : []),
        ...this.exclusiveModeCoils.filter((coil) => coil !== modeCoil).map(off),
      ];
      if (modeCoil === null) {
        if (this.longAwayCoil !== null) steps.push(off(this.longAwayCoil));
        // Enhanced ventilation is Home at panel fan speed level 3 ("Home-mode
        // with high fan speeds", HREG 50); Home returns it to level 2, which
        // is harmless when already there.
        if (this.enhancedVentilation) steps.push({ hreg: this.address(this.registers, 'fan_speed_level'), value: value === '5' ? 3 : 2, critical: true });
      }
      return steps;
    }

    /**
     * Writes the coil sequence of a status mode. Resolves once every write
     * has gone out and the capability shows the mode, with whether that
     * was a change; rejects when a critical step failed, after putting the
     * capability back to the mode before the sequence. While a choice in the
     * picker waits behind this one, the capability keeps showing that.
     * While the sequence is under way the poll leaves the mode alone, and
     * for a while afterwards a reading of a mode before it counts as stale.
     */
    async setStatusModeValue(value: string, sequence: WriteSequence = { aborted: false }): Promise<boolean> {
      if (value === '5' && !this.enhancedVentilation) throw new Error(this.homey.__('modeNotSupported'));
      const steps = this.modeSteps(value);
      if (steps.length === 0) throw new Error(this.homey.__('modeNotSupported'));
      if (this.quickOff?.mode === value) this.quickOff = null;
      this.modeWritesPending++;
      try {
        const writes = steps.map((step) => ('coil' in step
          ? this.sendCoilRequest(step.coil, step.value, { sequence, critical: step.critical })
          : this.sendHoldingRequest(step.hreg, step.value, { sequence, critical: step.critical })));
        writes.push(this.enqueueWrite(async () => {
          if (this.isActive && !this.pickedAfter(sequence)) await this.setCapabilityValue(this.statusModeCapability, value);
          await this.recordMode(value);
        }, { label: `mode ${value}`, sequence, local: true }));
        const results = await Promise.allSettled(writes);
        // Still the mode before the sequence: those ahead are done, and the poll leaves it alone meanwhile.
        const prior = this.knownMode;
        // The app stopping drops the queue without marking the sequence.
        if (!this.isActive && results.some((result) => result.status === 'rejected')) throw new Error(this.homey.__('writeFailed'));
        if (sequence.aborted) {
          // The steps that got through changed the mode, so the next reading counts.
          // The first one alone only starts the unit: no change if it was running.
          const done = results.filter((result) => result.status === 'fulfilled').length;
          if (done > 1 || (done === 1 && prior === '4')) this.pendingMode = null;
          if (this.isActive && !this.pickedAfter(sequence) && this.getCapabilityValue(this.statusModeCapability) !== prior && typeof prior === 'string') {
            await this.setCapabilityValue(this.statusModeCapability, prior).catch(this.error);
          }
          throw new Error(this.homey.__('writeFailed'));
        }
        // The unit may still be in a mode whose coil could not be turned off, so a reading of it counts.
        const stuck = new Set(steps.flatMap((step, i) => ('coil' in step && results[i].status === 'rejected' ? [step.coil] : [])));
        if (stuck.size > 0) this.log(`Mode ${value} is set, but a step turning another mode off failed`);
        const unconfirmed = this.pendingMode && Date.now() < this.pendingMode.until ? this.pendingMode.stale : [];
        const stale = [...new Set([...unconfirmed, prior])].filter((mode) => !stuck.has(this.modeCoils[String(mode)] as number));
        this.pendingMode = { stale, until: Date.now() + MODE_WRITE_SETTLE_MS };
        this.knownMode = value;
        return prior !== value;
      } finally {
        this.modeWritesPending--;
        this.writeSeq++;
        this.modeWriteSeq = this.writeSeq;
      }
    }

    /** Whether a mode chosen in the picker waits behind this one; the picker shows it already. */
    private pickedAfter(sequence: WriteSequence): boolean {
      return this.writeQueue.some(({ sequence: later }) => later !== sequence && later?.picked);
    }

    /**
     * Changes the mode from Homey, as the Set mode card and the mode picker
     * do, and fires the mode trigger once the unit has been told, so flows
     * see the change whoever made it.
     */
    async changeMode(value: string, sequence: WriteSequence = { aborted: false }) {
      if (await this.setStatusModeValue(value, sequence)) await this.fireModeChanged(this.driverCards.ids.statusModeChanged, value, this.statusModeCapability);
    }

    /**
     * After a mode is turned off: once every write queued so far has gone
     * out, a mode write of that mode is no longer pending, so the poll after
     * that shows the mode the unit went back to. A later write of another
     * mode stays pending, as the unit may still report the one before it.
     */
    protected endModeWriteSettleAfterQueue(mode: string) {
      this.enqueueWrite(async () => {
        if (this.knownMode === mode) this.pendingMode = null;
      }, { label: 'end of mode write', local: true }).catch(this.error);
    }

    /**
     * Starts boost ('3') or fireplace mode ('2') for a number of minutes. The
     * duration is a setting stored on the unit, so it is written only when
     * it differs from what the unit has, before the mode itself. For the
     * fireplace the unit may have one duration in the setting and another in
     * force, and both must match. The duration and the mode are queued
     * together, so a command given meanwhile comes after both, and a duration
     * that fails stops the mode.
     */
    async startModeFor(mode: '2' | '3', minutes: unknown) {
      const setting = mode === '3' ? 'boost_duration_minutes' : 'fireplace_duration_minutes';
      const wanted = this.wholeDuration(setting, minutes);
      const sequence: WriteSequence = { aborted: false };
      // While a write of the duration is queued, neither of them tells what the unit will have.
      const changed = this.settingWrites.get(setting)?.pending || this.getSetting(setting) !== wanted || (mode === '2' && this.activeFireplaceMinutes !== wanted);
      await Promise.all([
        changed ? this.setUnitSetting(setting, wanted, { sequence, critical: true }) : undefined,
        this.changeMode(mode, sequence),
      ]);
    }

    /** The minutes if they are a whole number in the setting's range; else throws the duration message. */
    protected wholeDuration(setting: string, minutes: unknown): number {
      const range = this.unitSetting(setting).range as [number, number];
      const value = inRange(minutes, range);
      if (value === undefined || !Number.isInteger(value)) throw new Error(this.homey.__('invalidDuration', { range: `${range[0]}–${range[1]}` }));
      return value;
    }

    // -------------------------------------------------------- simple commands

    async setEcoMode(value: string) {
      await this.sendCoilRequest(this.address(this.coilRegisters, 'eco_mode'), value === '1');
      await this.setIfChanged('ecomode_mode', value === '1' ? '1' : '0');
    }

    async setHeatingCoil(value: string) {
      await this.sendCoilRequest(this.address(this.coilRegisters, 'heating_coil'), value === '1');
      await this.setIfChanged(this.heatingCoilCapability, value === '1' ? '1' : '0');
    }

    /** Writes the target temperature, rounded to the unit's step and kept within its range. */
    async setTargetTemperature(value: unknown) {
      const number = toNumber(value);
      const temperature = number === undefined ? undefined : Math.round(number / this.setpointStep) * this.setpointStep;
      if (temperature === undefined || inRange(temperature, this.setpointRange) === undefined) {
        throw new Error(this.homey.__('invalidTemperature', { range: this.setpointRange.join('–') }));
      }
      await this.writeSetpoint(temperature);
      await this.setIfChanged('target_temperature.step', temperature);
    }

    private writeSetpoint(temperature: number) {
      const raw = Math.round(temperature * 10);
      return this.sendHoldingRequest(
        this.address(this.registers, 'temperature_setpoint'),
        raw,
        { setting: 'target_temperature.step', settingValue: raw / 10 },
      );
    }

    /** HREG 710 counts days since the service reminder was acknowledged; 0 restarts the filter countdown. */
    async resetFilterReminder() {
      await this.sendHoldingRequest(this.address(this.registers, 'days_since_service_ack'), 0);
    }

    // ------------------------------------------------------------ capabilities

    /** Capabilities every device of this driver should have: the shared ones and the model's own. */
    protected capabilityIds(): string[] {
      return [
        'efficiency.supplyEff',
        'efficiency.extractEff',
        'measure_temperature.outsideAir',
        'measure_temperature.step',
        'measure_temperature.exhaustAir',
        'measure_temperature.extractAir',
        'measure_temperature.supplyAirHRC',
        'heater_mode',
        this.heatingCoilCapability,
        'heat_exchanger_mode',
        'target_temperature.step',
        'alarm_a',
        'alarm_b.desc',
        'active_alarm',
        'measure_humidity.extractAir',
        'fanspeed_level',
        this.statusCapability,
        this.statusModeCapability,
        'lastPollTime',
        ...this.modelCapabilityIds(),
      ];
    }

    /** The capabilities of MD units (eWind and eAir): the registers EDA does not have. */
    protected modelCapabilityIds(): string[] {
      return [
        'ecomode_mode',
        'filter_days_remaining',
        'boost',
        'heat_recovery_output',
        'after_heating_output',
        'season',
        'button.reset_filter',
      ];
    }

    private async syncCapabilities() {
      for (const capability of this.capabilityIds()) {
        if (!this.hasCapability(capability)) {
          await this.addCapability(capability).catch(this.error);
        }
      }
    }

    registerCapabilityListeners() {
      // The picker is not held up by the writes; the mode trigger fires once
      // they have gone out, and a failure puts the picker back.
      this.listen(this.statusModeCapability, (value) => {
        this.changeMode(value, { aborted: false, picked: true }).catch((err) => this.error(`Mode ${value}:`, describeError(err)));
      });

      this.listen('target_temperature.step', (value) => {
        this.writeSetpoint(Number(value)).catch(this.error);
      });

      // The enum capabilities hold '1' and '0'.
      if (this.hasCapability('ecomode_mode')) {
        this.listen('ecomode_mode', (value) => {
          this.setEcoMode(value).catch(this.error);
        });
      }
      this.listen(this.heatingCoilCapability, (value) => {
        this.setHeatingCoil(value).catch(this.error);
      });

      if (this.hasCapability('boost')) this.listenQuickAction('boost', '3');

      if (this.hasCapability('button.reset_filter')) {
        this.registerCapabilityListener('button.reset_filter', async () => {
          if (!this.isUsable()) throw new Error(this.homey.__('noConnection'));
          await this.resetFilterReminder();
        });
      }
    }

    /**
     * Formats lastPollTime as Date.toLocaleString does, in the Homey's
     * language and time zone. Made once, and again when either changes.
     */
    private pollTimeFormat(): Intl.DateTimeFormat {
      const language = this.homey.i18n.getLanguage();
      const timeZone = this.homey.clock.getTimezone();
      const key = `${language}|${timeZone}`;
      if (this.pollTimeFormatter?.key !== key) {
        this.pollTimeFormatter = {
          key,
          format: new Intl.DateTimeFormat(language, {
            timeZone, hour12: false, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
          }),
        };
      }
      return this.pollTimeFormatter.format;
    }

    /** Logs the text unless it is what was last logged for the topic, so a poll does not repeat it every minute. */
    protected logOnce(topic: string, text: string) {
      if (this.loggedOnce.get(topic) === text) return;
      this.loggedOnce.set(topic, text);
      this.log(text);
    }

    /** Registers a capability listener that does nothing while the device cannot be reached. */
    protected listen(capabilityId: string, handler: (value: any) => unknown) {
      this.registerCapabilityListener(capabilityId, async (value) => {
        if (!this.isUsable()) return;
        await handler(value);
      });
    }

    /**
     * A quick action for a mode, such as boost: on starts the mode like the
     * mode picker; off only turns the mode's coil off, so a stopped unit
     * stays stopped and away stays on. The poll then reports the mode the
     * unit went back to and fires the mode trigger if it changed.
     */
    protected listenQuickAction(capabilityId: string, mode: string) {
      this.listen(capabilityId, (value) => {
        if (value) {
          this.changeMode(mode).catch(async (err) => {
            this.error(`${capabilityId}:`, describeError(err));
            await this.setIfChanged(capabilityId, this.getCapabilityValue(this.statusModeCapability) === mode);
          });
        } else {
          this.quickOff = { mode, until: Date.now() + MODE_WRITE_SETTLE_MS };
          this.sendCoilRequest(this.modeCoils[mode] as number, false).catch((err) => {
            this.quickOff = null;
            this.error(err);
          });
          this.endModeWriteSettleAfterQueue(mode);
        }
      });
    }

    /**
     * Whether a reading may be shown on a quick action button. Not while mode
     * writes are under way, nor while the unit may still report what it did
     * before the last write: off right after on, or on right after off.
     */
    protected mayShowQuickAction(mode: string, on: boolean): boolean {
      if (this.modeWritesPending > 0) return false;
      const pending = this.pendingMode;
      if (!on && pending && this.knownMode === mode && Date.now() < pending.until) return false;
      if (this.quickOff?.mode !== mode) return true;
      if (on) return Date.now() >= this.quickOff.until;
      this.quickOff = null;
      return true;
    }

    /**
     * Sets a capability and returns its previous value when it had one and
     * the new value differs, so the caller can fire a trigger for the change.
     */
    protected async change(capabilityId: string, value: unknown): Promise<unknown> {
      const previous = this.getCapabilityValue(capabilityId);
      await this.setIfChanged(capabilityId, value);
      return previous !== null && previous !== undefined && previous !== value ? previous : undefined;
    }

    /**
     * Fires one of the *_changed trigger cards. The new value is passed as
     * trigger state so the card's dropdown argument can be compared against
     * it, and its name as the mode token.
     */
    protected async fireModeChanged(cardId: string, mode: string, capabilityId: string) {
      await this.fireTrigger(cardId, { mode: this.valueTitle(capabilityId, mode) }, { mode });
    }

    /** Fires a device trigger card; a failure is logged, not thrown. */
    protected async fireTrigger(cardId: string, tokens?: object, state?: object) {
      await this.homey.flow.getDeviceTriggerCard(cardId).trigger(this, tokens, state).catch(this.error);
    }

    /** The title of an enum capability value in the Homey's language, e.g. 'Hjemme'. */
    private valueTitle(capabilityId: string, value: string): string {
      const definition = this.homey.manifest?.capabilities?.[capabilityId];
      const entry = definition?.values?.find((item: any) => item.id === value);
      const title = entry?.title;
      if (!title) return value;
      if (typeof title === 'string') return title;
      return title[this.homey.i18n.getLanguage()] ?? title.en ?? value;
    }

    protected async setIfChanged(capabilityId: string, value: any) {
      try {
        if (!this.hasCapability(capabilityId)) return;
        const current = this.getCapabilityValue(capabilityId);
        if (current === value) return;
        await this.setCapabilityValue(capabilityId, value);
      } catch {
        // Ignore capability errors (e.g., device deleted)
      }
    }

    // ------------------------------------------------------------ mode insights

    /** A number log of the mode, since Insights does not log enum capabilities. */
    private async openModeLog(): Promise<any> {
      const data = this.getData();
      const id = `mode${String(data && data.id ? data.id : '').toLowerCase().replace(/[^a-z0-9]/g, '')}`;
      if (id === 'mode' || !this.homey.insights) return null;
      try {
        return await this.homey.insights.getLog(id);
      } catch {
        try {
          return await this.homey.insights.createLog(id, {
            title: `${this.getName()}: ${this.homey.__('modeLogTitle')}`,
            type: 'number',
            decimals: 0,
          });
        } catch (err) {
          this.error('Could not create the mode log:', err);
          return null;
        }
      }
    }

    private async recordMode(value: string) {
      if (this.modeLog) await this.modeLog.createEntry(Number(value)).catch(this.error);
    }

    // ----------------------------------------------------------------- settings

    async onSettings({ newSettings, changedKeys }: { oldSettings?: Record<string, any>; newSettings: Record<string, any>; changedKeys: string[] }): Promise<string | void> {
      const connectionChanged = ['address', 'port', 'unit_id'].some((key) => changedKeys.includes(key));
      this.validateSettings(newSettings, changedKeys);
      // Refused before anything is queued, so nothing reaches the unit later.
      if (!connectionChanged && !this.isConnected && this.failedPolls > 0 && changedKeys.some((id) => id in this.settingTable)) {
        throw new Error(this.homey.__('settingsWriteFailed'));
      }

      this.settingsSaving = true;
      try {
        // A new address goes first, so the writes below reach the new unit.
        if (connectionChanged) {
          this.modbusOptions.host = String(newSettings.address).trim();
          this.modbusOptions.port = Number(newSettings.port);
          this.modbusOptions.unitId = this.modbusUnitId(newSettings.unit_id);
          this.clearRetryConnection();
          this.teardownSocket();
          this.connectionRetryDelay = CONNECTION_RETRY_MIN;
          this.failedPolls = 0;
          this.connectSocket();
        }

        const writes = this.unitSettingWrites(newSettings, changedKeys);
        if (writes.length > 0) {
          try {
            await withTimeout(Promise.all(writes), SETTINGS_WRITE_TIMEOUT_MS, () => new Error(this.homey.__('settingsWriteFailed')));
          } catch {
            // A new address is saved even when the unit's settings could not
            // be written; the poll then shows what the unit has.
            if (connectionChanged) return this.homey.__('settingsWriteFailedAddressSaved');
            throw new Error(this.homey.__('settingsWriteFailed'));
          }
        }
      } finally {
        this.settingsSaving = false;
      }
      if (connectionChanged) this.pollDevice().catch(this.error);
      return undefined;
    }

    /** Throws a message naming the first changed setting that is not valid. */
    protected validateSettings(settings: Record<string, any>, changedKeys: string[]) {
      if (changedKeys.includes('address') && !isValidHost(settings.address)) {
        throw new Error(this.homey.__('settings.invalidAddress'));
      }
      if (changedKeys.includes('port') && !isValidPort(settings.port)) {
        throw new Error(this.homey.__('settings.invalidPort'));
      }
      for (const [id, { range, scale = 1 }] of Object.entries(this.settingTable)) {
        if (!range || !changedKeys.includes(id)) continue;
        const value = inRange(settings[id], range);
        // 2.5 days, or 21.25 °C in tenths, would be rounded on the way to the unit.
        if (value === undefined || Math.abs(value * scale - Math.round(value * scale)) > 1e-9) {
          throw new Error(this.homey.__('settings.invalidNumber', { range: `${range[0]}–${range[1]}` }));
        }
      }
    }

    /**
     * The device settings stored on the unit. The settings dialog and the
     * flow cards write them; the poll mirrors those marked so, so changes
     * made on the unit's panel show up.
     */
    protected unitSettings(): Record<string, UnitSetting> {
      return {
        // HREG 538: days after a reset before the filter change reminder is
        // raised. The confirmation poll refreshes the countdown.
        filter_interval_days: { registers: ['service_interval_days'], range: [1, 365] },
        fireplace_duration_minutes: { addresses: this.overpressureDurationRegisters, range: [1, 60] },
        boost_duration_minutes: {
          registers: ['boost_duration'], range: this.boostDurationRange, mirror: true,
        },
      };
    }

    /** unitSettings(), built once: the table does not change after the device is set up. */
    private get settingTable(): Record<string, UnitSetting> {
      this.settingTableCache ??= this.unitSettings();
      return this.settingTableCache;
    }

    /** The unit setting by id; throws on an id the driver does not have. */
    protected unitSetting(id: string): UnitSetting {
      const setting = this.settingTable[id];
      if (!setting) throw new Error(`No unit setting ${id} on this unit`);
      return setting;
    }

    /** Queues the writes of the changed settings that live on the unit, in the order of unitSettings. */
    protected unitSettingWrites(settings: Record<string, any>, changedKeys: string[]): Array<Promise<unknown>> {
      return Object.keys(this.settingTable)
        .filter((id) => changedKeys.includes(id))
        .map((id) => this.writeUnitSetting(id, settings[id]));
    }

    /**
     * Writes a unit setting. A number outside the setting's range is not
     * written. Resolves with the value the unit will report back once the
     * write has gone out, or undefined when nothing was written.
     */
    async writeUnitSetting(id: string, value: unknown, options: Partial<WriteOptions> = {}): Promise<number | boolean | undefined> {
      const setting = this.unitSetting(id);
      if (setting.coil) {
        const on = Boolean(value);
        await this.sendCoilRequest(this.address(this.coilRegisters, setting.coil), on, { ...options, setting: id, settingValue: on });
        return on;
      }
      const number = setting.range ? inRange(value, setting.range) : toNumber(value);
      if (number === undefined) return undefined;
      const scale = setting.scale ?? 1;
      const raw = Math.round(number * scale);
      const addresses = setting.addresses ?? (setting.registers ?? []).map((key) => this.address(this.registers, key));
      if (addresses.length === 0) throw new Error(`Unit setting ${id} has no coil or registers`);
      await Promise.all(addresses.map((register) => this.sendHoldingRequest(register, raw, { ...options, setting: id, settingValue: raw / scale })));
      return raw / scale;
    }

    /**
     * Writes a unit setting and shows the new value in the device settings.
     * Throws on a value that cannot be written, so a flow card fails.
     */
    async setUnitSetting(id: string, value: unknown, options: Partial<WriteOptions> = {}) {
      // Unknown until the next poll, also when only some of the writes get through.
      if (id === 'fireplace_duration_minutes') this.activeFireplaceMinutes = undefined;
      const written = await this.writeUnitSetting(id, value, options);
      if (written === undefined) {
        throw new Error(this.homey.__('settings.invalidNumber', { range: this.unitSetting(id).range?.join('–') }));
      }
      await this.setSettings({ [id]: written }).catch(this.error);
    }

    /** The unit setting written to a coil, so writes from pickers and cards are tied to it too. */
    private settingOfCoil(register: number): string | undefined {
      if (!this.settingByCoil) {
        this.settingByCoil = new Map();
        for (const [id, { coil }] of Object.entries(this.settingTable)) {
          const entry = coil ? this.coilRegisters[coil] : undefined;
          if (entry) this.settingByCoil.set(entry[0], id);
        }
      }
      return this.settingByCoil.get(register);
    }

    /** Whether a setting or mode write has finished since the poll started reading. */
    protected writtenSince(pollSeq?: number): boolean {
      return pollSeq !== undefined && pollSeq !== this.writeSeq;
    }

    /** As writtenSince, for what only a mode write changes: a setting written often must not hold the mode back. */
    protected modeWrittenSince(pollSeq?: number): boolean {
      return pollSeq !== undefined && pollSeq < this.modeWriteSeq;
    }

    /**
     * Whether the poll may copy a value read from the unit into a device
     * setting. Not when the value is outside the setting's range, while the
     * settings dialog is saving, while a write of the setting is queued, when
     * a setting write finished after the poll started reading (the unit's
     * value may be from before the write), or while a value just written has
     * not come back from the unit yet. Capabilities written from Homey are
     * held the same way, by their capability id.
     */
    protected mayMirrorSetting(id: string, value: number | boolean, pollSeq?: number): boolean {
      const range = this.settingTable[id]?.range;
      if (range && inRange(value, range) === undefined) return false;
      const write = this.settingWrites.get(id);
      if (this.settingsSaving || (write?.pending ?? 0) > 0) return false;
      if (this.writtenSince(pollSeq)) return false;
      // Once the unit has reported the value written, a later change is a real one.
      if (write && write.value === value) write.at = undefined;
      return write?.at === undefined || Date.now() - write.at >= this.settingSettleMs;
    }

    protected async mirrorSetting(id: string, value: number | boolean, pollSeq?: number) {
      if (this.isActive && this.getSetting(id) !== value && this.mayMirrorSetting(id, value, pollSeq)) {
        await this.setSettings({ [id]: value }).catch(this.error);
      }
    }

    // --------------------------------------------------------------- decoding

    /** The status capability value for a HREG 45 reading, or undefined when it has none. */
    protected statusFromRegister(value: string): string | undefined {
      return exventStatus(Number(value));
    }

    /**
     * The status mode capability value for a HREG 44 reading, or undefined
     * when the reading has no mode. `result` holds the rest of the same poll.
     */
    protected statusModeFromRegister(value: string, result: Record<string, Measurement>): string | undefined {
      const state = Number(value);
      if (!Number.isFinite(state)) return undefined;
      const level = this.reading(result, 'fan_speed_level');
      return exventStatusMode(state, level === undefined ? undefined : Number(level));
    }

    /**
     * Applies a mode read from the unit. Our own writes are left alone while
     * they are under way, also by a poll that was reading when they ended:
     * it may have seen the unit between two modes. After a write, the mode
     * written confirms it, a reading of a mode before it counts as stale
     * until MODE_WRITE_SETTLE_MS is up, and any other mode is a real change.
     * Changes the unit makes on its own (panel, its own CO2/RH boost, the
     * boost timer running out) fire the mode trigger here, since no
     * capability listener sees them.
     */
    private async applyModeReading(mapped: string, pollSeq?: number) {
      if (this.modeWritesPending > 0 || this.modeWrittenSince(pollSeq)) return;
      const pending = this.pendingMode;
      if (pending && Date.now() < pending.until) {
        if (mapped === this.knownMode) {
          this.pendingMode = null;
          await this.setIfChanged(this.statusModeCapability, mapped);
          return;
        }
        if (pending.stale.includes(mapped)) return;
      }
      this.pendingMode = null;
      this.knownMode = mapped;
      const previous = this.getCapabilityValue(this.statusModeCapability);
      await this.setIfChanged(this.statusModeCapability, mapped);
      if (typeof previous === 'string' && previous !== mapped) {
        await this.recordMode(mapped);
        await this.fireModeChanged(this.driverCards.ids.statusModeChanged, mapped, this.statusModeCapability);
      }
    }

    /** The value of a reading, or undefined when the register did not answer. */
    protected reading(result: Record<string, Measurement>, key: string): string | undefined {
      const measurement = result[key];
      return measurement && measurement.value !== 'xxx' ? measurement.value : undefined;
    }

    async processResult(result: Record<string, Measurement>, pollSeq?: number) {
      const number = (key: string) => {
        const value = this.reading(result, key);
        return value === undefined ? undefined : Number(value);
      };

      for (const [key, capabilityId, divisor] of DIRECT_READINGS) {
        const value = number(key);
        if (value !== undefined) await this.setIfChanged(capabilityId, value / (divisor ?? 1));
      }

      const setpoint = number('temperature_setpoint');
      if (setpoint !== undefined) {
        const temperature = setpoint / 10;
        if (inRange(temperature, this.setpointRange) !== undefined) {
          if (this.mayMirrorSetting('target_temperature.step', temperature, pollSeq)) {
            await this.setIfChanged('target_temperature.step', temperature);
          }
        } else {
          // The capability cannot hold it, so the previous value stays shown.
          this.logOnce('setpoint', `Target temperature ${temperature} °C is outside ${this.setpointRange.join('–')} °C and is not shown`);
        }
      }

      const output = number('controller_output');
      if (output !== undefined) {
        const outputs = controllerOutputs(output);
        await this.setIfChanged('heat_recovery_output', outputs.heatRecovery);
        await this.setIfChanged('after_heating_output', outputs.afterHeating);
      }

      const average = number('outdoor_24h_average');
      const threshold = number('summer_winter_threshold');
      if (average !== undefined && threshold !== undefined) {
        await this.setIfChanged('season', average > threshold ? 'summer' : 'winter');
      }

      const status = this.reading(result, 'status');
      if (status !== undefined) {
        const mapped = this.statusFromRegister(status);
        if (mapped !== undefined) await this.setIfChanged(this.statusCapability, mapped);
      }

      const statusMode = this.reading(result, 'status_mode');
      if (statusMode !== undefined) {
        const mapped = this.statusModeFromRegister(statusMode, result);
        this.unitBoosting = (Number(statusMode) & UNIT_BOOST_BITS) !== 0;
        if (mapped !== undefined) {
          await this.applyModeReading(mapped, pollSeq);
          const boost = this.getCapabilityValue(this.statusModeCapability) === '3';
          if (this.mayShowQuickAction('3', boost)) await this.setIfChanged('boost', boost);
        }
      }

      const eco = this.reading(result, 'eco_mode');
      if (eco === '0' || eco === '1') await this.setIfChanged('ecomode_mode', eco);

      await this.applyOnOff(result, 'heater_status', 'heater_mode', this.driverCards.ids.heaterChanged);
      await this.applyOnOff(result, 'heat_exchanger_state', 'heat_exchanger_mode', this.driverCards.ids.heatExchangerChanged);

      const heatingCoil = this.reading(result, 'heating_coil');
      if (heatingCoil === '0' || heatingCoil === '1') {
        const setting = this.settingOfCoil(this.address(this.coilRegisters, 'heating_coil'));
        if (!setting || this.mayMirrorSetting(setting, heatingCoil === '1', pollSeq)) {
          await this.setIfChanged(this.heatingCoilCapability, heatingCoil);
        }
      }

      await this.applyAlarms(result);

      // Mirror the unit's fireplace/overpressure duration in the device
      // settings. On units that report the default (HREG 57), that is the
      // duration kept after a power cut, so it is the one shown. setSettings
      // does not re-trigger onSettings, so this cannot loop.
      const active = number('fireplace_duration');
      this.activeFireplaceMinutes = active;
      const standard = number('fireplace_duration_default');
      if (active !== undefined && standard !== undefined && active !== standard) {
        this.logOnce('fireplaceDuration', `Fireplace duration is ${active} min now but ${standard} min after a restart of the unit (HREG 56/57)`);
      }
      const duration = standard ?? active;
      if (duration !== undefined) {
        await this.mirrorSetting('fireplace_duration_minutes', duration, pollSeq);
      }

      // setSettings does not trigger onSettings, so mirroring cannot loop.
      for (const [id, setting] of Object.entries(this.settingTable)) {
        const key = setting.coil ?? setting.registers?.[0];
        if (!setting.mirror || !key) continue;
        const raw = this.reading(result, key);
        if (raw === undefined) continue;
        const value = setting.coil ? raw === '1' : Number(raw) / (setting.scale ?? 1);
        if (typeof value === 'boolean' || Number.isFinite(value)) await this.mirrorSetting(id, value, pollSeq);
      }

      await this.applyFilterCountdown(result, pollSeq);
    }

    /** An on/off reading with a *_changed trigger fired on every change after the first reading. */
    private async applyOnOff(result: Record<string, Measurement>, key: string, capabilityId: string, cardId: string) {
      const value = this.reading(result, key);
      if (value !== '0' && value !== '1') return;
      if (await this.change(capabilityId, value) !== undefined) await this.fireModeChanged(cardId, value, capabilityId);
    }

    /**
     * The A and B alarms (coils 41 and 42) with a trigger when one goes off,
     * and the newest alarm in the log (HREG 385/386) as text while it is on.
     */
    private async applyAlarms(result: Record<string, Measurement>) {
      const type = this.reading(result, 'alarm_type');
      const state = this.reading(result, 'alarm_state');
      const language = this.homey.i18n.getLanguage();
      const logText = type !== undefined && state !== undefined && alarmOn(Number(state)) && Number(type) > 0
        ? alarmText(Number(type), language, this.alarmNames) : undefined;

      const alarms = [
        {
          key: 'alarm_a', capabilityId: 'alarm_a', cardId: this.driverCards.ids.alarmATriggered, label: 'alarmA',
        },
        {
          key: 'alarm_b_desc', capabilityId: 'alarm_b.desc', cardId: this.driverCards.ids.alarmBTriggered, label: 'alarmB',
        },
      ];
      for (const {
        key, capabilityId, cardId, label,
      } of alarms) {
        const value = this.reading(result, key);
        if (value !== '0' && value !== '1') continue;
        const on = value === '1';
        const wasOn = this.getCapabilityValue(capabilityId) === true;
        await this.setIfChanged(capabilityId, on);
        if (on && !wasOn) await this.fireTrigger(cardId, { alarm: logText ?? this.homey.__(label) });
      }
      if (alarms.some(({ key }) => this.reading(result, key) !== undefined)) {
        const firstOn = alarms.find(({ key }) => this.reading(result, key) === '1');
        await this.setIfChanged('active_alarm', logText ?? this.homey.__(firstOn ? firstOn.label : 'noAlarm'));
      }
    }

    /**
     * Days until the service reminder: configured interval (HREG 538) minus
     * days since the last acknowledgement (HREG 710), on units that have the
     * counter, while the reminder is on (coil 49).
     */
    private async applyFilterCountdown(result: Record<string, Measurement>, pollSeq?: number) {
      const intervalValue = this.reading(result, 'service_interval_days');
      if (intervalValue === undefined) return;
      const interval = Number(intervalValue);
      const counter = this.reading(result, 'days_since_service_ack');
      const reminder = this.reading(result, 'service_reminder');
      if (counter !== undefined) {
        const previous = this.getCapabilityValue('filter_days_remaining');
        const remaining = reminder === '0' ? null : Math.max(0, interval - Number(counter));
        await this.setIfChanged('filter_days_remaining', remaining);
        if (this.driverCards.ids.filterDaysBelow && typeof previous === 'number' && typeof remaining === 'number' && remaining < previous) {
          await this.fireTrigger(this.driverCards.ids.filterDaysBelow, { days: remaining }, { previous, current: remaining });
        }
      }
      // Mirror the unit's actual interval in the device settings. On units
      // with the counter this waits for a poll that read both registers.
      const hasCounter = 'days_since_service_ack' in this.registers;
      if (counter !== undefined || !hasCounter) {
        await this.mirrorSetting('filter_interval_days', interval, pollSeq);
      }
    }
}
