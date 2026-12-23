/**
 * Robot fault catalog — code/source → human-readable label.
 *
 * Two tables, like the apps: Go2 (Unitree Go app) and Explorer robots (G1, R1, H2, As2 — Unitree Explorer
 * 2.3.0 `getG1CodeText`, strings `g1_*` / `H2_900_*`). They disagree on several sources: on Go2, source 200 is
 * the cooling fans; on the Explorer robots it is MainBoardState.state[0] (200_1 = "Command Timeout").
 * Wire format is `[ts, source, code]` triples; lookups use the code's lowercase, unpadded hex representation.
 *
 * Per-motor sources are synthesized at lookup time:
 *   - sources 301–399  → "Motor N" where N = source − 300
 *   - sources 3000–3999 → "Motor N" where N = source mod 100
 * Both ranges share source 300's code-bit catalog (same overcurrent /
 * encoder / overheat semantics, attributed to a specific joint).
 *
 * Codes are single fault bits (1, 2, 4, 8, 16, 32, …) — each fault arrives
 * as its own entry, not as a packed bitmask.
 */

import type { RobotFamily } from '../api/unitree-cloud';

export type ErrorRecord = {
  timestamp: number;   // unix seconds
  source: number;      // 100, 200, 300, 400, 500, 600, 700
  code: number;        // single bit value (1, 2, 4, 8, 16, 32, …)
};

export type DecodedError = ErrorRecord & {
  sourceLabel: string;
  codeLabel: string;
  key: string;         // "<source>:<code>" — stable id for dedup
};

const SOURCE_LABELS: Record<number, string> = {
  100: 'Communication firmware error',
  200: 'Communication firmware error',
  300: 'Motor malfunction',
  400: 'Radar malfunction',
  500: 'UWB malfunction',
  600: 'Motion Control',
  700: 'BMS error',
  // G1-only
  800: 'Chassis error',
  900: 'Power distribution switch anomaly',
  1000: 'Emergency Stop',
};

// Keyed by `<source>_<hexCode>` (lowercase, unpadded — e.g. "300_100" = bit 8).
// Wheel-specific overrides (300_40, 300_80) appear only on the wheeled variant
// in the APK; we include them in the same table since they don't conflict
// with non-wheeled entries.
const CODE_LABELS: Record<string, string> = {
  // 100 — Communication firmware
  '100_1':   'DDS message timeout',
  '100_2':   'Distribution switch abnormal',
  '100_10':  'Battery communication error',
  '100_20':  'Abnormal mote control communication',
  '100_40':  'MCU communication error',
  '100_80':  'Motor communication error',
  // 200 — Cooling fans
  '200_1':   'Rear left fan jammed',
  '200_2':   'Rear right fan jammed',
  '200_4':   'Front fan jammed',
  // 300 — Motor
  '300_1':   'Overcurrent',
  '300_2':   'Overvoltage',
  '300_4':   'Driver overheating',
  '300_8':   'Generatrix undervoltage',
  '300_10':  'Winding overheating',
  '300_20':  'Encoder abnormal',
  '300_40':  'Calibration data abnormality',     // wheeled variant
  '300_80':  'Abnormal reset',                    // wheeled variant
  '300_100': 'Motor communication interruption',
  // G1-only motor warnings (graceful-degradation thresholds)
  '300_1000':     'Command anomaly',
  '300_10000':    'Status anomaly',
  '300_1000000':  'Motor humidity anomaly',
  '300_2000000':  'Encoder remote',
  '300_4000000':  'MOS almost overheat',
  '300_8000000':  'Encoder close',
  '300_10000000': 'Winding almost overheat',
  // 400 — Radar / LiDAR
  '400_1':   'Motor rotate speed abnormal',
  '400_2':   'PointCloud data abnormal',
  '400_4':   'Serial port data abnormal',
  '400_10':  'Abnormal dirt index',
  // 500 — UWB
  '500_1':   'UWB serial port open abnormal',
  '500_2':   'Robot dog information retrieval abnormal',
  // 600 — Motion control / thermal
  '600_4':   'Overheating software protection',
  '600_8':   'Low battery software protection',
  // 700 — BMS (no per-bit strings shipped in the APK; fallback only)
};

/** Explorer robots: source labels that differ from the Go2 ones. */
const EXPLORER_SOURCE_LABELS: Record<number, string> = {
  1000: 'Emergency Braking Service',
};

/** Explorer robots (Unitree Explorer 2.3.0 getG1CodeText). Used instead of CODE_LABELS for sources 100, 200, 201,
 *  700, 800, 900 and 1000; motor sources (300, 301-399, 3000-3999) keep the shared table. */
const EXPLORER_CODE_LABELS: Record<string, string> = {
  // 100 — battery management chip flags (the app shows the chip's own abbreviations)
  '100_1': 'OVC', '100_2': 'UVC', '100_4': 'DeadC', '100_8': 'OVP', '100_10': 'UVP', '100_20': 'COC',
  '100_40': 'DOC', '100_80': 'CSC', '100_100': 'DSC', '100_200': 'Tchip', '100_400': 'BatOT', '100_800': 'BatUT',
  '100_1000': 'TPCB', '100_2000': 'OW', '100_4000': 'MSMT', '100_8000': 'FET_Drv',
  '100_10000': 'ChipSystemError', '100_20000': 'ChipSenseError',
  // 200 — main board state (MainBoardState.state[0] bits)
  '200_1':        'Command Timeout',
  '200_2':        'Data Timeout',
  '200_4':        'IMU Data Timeout',
  '200_8':        'Motor Data Timeout',
  '200_10':       'Battery Data Timeout',
  '200_20':       'Remote control Data Timeout',
  '200_40':       'Battery Type Error',
  '200_80':       'Soft Start Error',
  '200_100':      'Motor Status Error',
  '200_200':      'Low Overcurrent Limit Protection',
  '200_400':      'Under Voltage Protection',
  '200_800':      'High Overcurrent Limit Protection',
  '200_1000':     'Emergency Stop Triggered',
  '200_2000':     'SN Error',
  '200_4000':     'Upper Model Error',
  '200_8000':     'Lower Model Error',
  '200_10000':    'USB Error',
  '200_20000':    'Joint Overlimit Error',
  '200_40000':    'Crotch IMU Data Timeout',
  '200_80000':    'Battery Undervoltage Protection Error',
  '200_100000':   'Motor Undervoltage Protection Error',
  '200_200000':   'Machine type error',               // app: error_underlying_machinesect_flag
  '200_400000':   'Special move start error',         // app: error_eJSpecialmove_start_flag
  '200_800000':   'BMS Data Timeout',                 // app: timeout_bms_data_flag_2
  '200_1000000':  'Autocharging',
  '200_2000000':  'Startup Parameters Error',
  '200_4000000':  'Emergency Stop',
  '200_8000000':  'Limb 1 Overcurrent',
  '200_10000000': 'Limb 2 Overcurrent',
  '200_20000000': 'Limb 3 Overcurrent',
  '200_40000000': 'Limb 4 Overcurrent',
  '200_80000000': 'Button 3 Pressed',
  // 201 — soft start
  '201_1': 'High initial voltage diff',
  '201_2': '25s pre-soft-start timeout',
  // 700 — BMS
  '700_1': 'Battery Pack Voltage Anomaly',
  // 800 — chassis
  '800_1':  'Chassis Motor Alarm',
  '800_2':  'Chassis Sensor Bumper Triggered',
  '800_4':  'Chassis Emergency Stop',
  '800_8':  'Chassis Brake',
  '800_10': 'Chassis Motor Communication Error',
  '800_20': 'Chassis Lidar Abnormal',
  // 900 — power distribution switch (H2; the app ships these in Chinese only, translated here)
  '900_1': 'Neck undervoltage', '900_2': 'Left arm undervoltage', '900_4': 'Right arm undervoltage',
  '900_8': 'Left leg undervoltage', '900_10': 'Right leg undervoltage', '900_20': 'Neck overcurrent',
  '900_40': 'Total current over threshold', '900_80': 'Left arm overcurrent', '900_100': 'Right arm overcurrent',
  '900_200': 'Left leg overcurrent', '900_400': 'Right leg overcurrent', '900_800': 'Neck short circuit',
  '900_1000': 'Total current far over threshold', '900_2000': 'Left arm short circuit',
  '900_4000': 'Right arm short circuit', '900_8000': 'Left leg short circuit', '900_10000': 'Right leg short circuit',
  '900_20000': 'PC 1/2 overcurrent', '900_40000': 'PC 3/4 overcurrent', '900_80000': 'User 24 V overcurrent',
  '900_100000': 'Face 24 V overcurrent', '900_200000': 'User 12 V overcurrent',
  '900_400000': 'Main board low temperature', '900_800000': 'Main board overtemperature',
  '900_1000000': 'Neck ADC fault', '900_2000000': 'Left arm ADC fault', '900_4000000': 'Right arm ADC fault',
  '900_8000000': 'Left leg ADC fault', '900_10000000': 'Right leg ADC fault',
  '900_20000000': 'Expansion IO communication error',
  // 1000 — emergency braking service
  '1000_1': 'Emergency Stop Triggered',
  '1000_2': 'CPU overheating',
};
const EXPLORER_SOURCES = new Set([100, 200, 201, 700, 800, 900, 1000]);

/** Explorer robots use the G1 tables; only Go2 (or no family) uses the Go2 ones. */
function isExplorer(family?: RobotFamily): boolean {
  return family !== undefined && family !== 'Go2';
}

/** Lowercase, unpadded hex — matches the APK string-resource key style. */
export function codeToHex(code: number): string {
  return code.toString(16);
}

export function lookupSource(source: number, family?: RobotFamily): string {
  const exact = (isExplorer(family) && EXPLORER_SOURCE_LABELS[source]) || SOURCE_LABELS[source];
  if (exact) return exact;
  if (source >= 301 && source <= 399) return `Motor ${source - 300}`;
  if (source >= 3000 && source <= 3999) return `Motor ${source % 100}`;
  return `Source ${source}`;
}

export function lookupCode(source: number, code: number, family?: RobotFamily): string {
  if (isExplorer(family) && EXPLORER_SOURCES.has(source)) {
    return EXPLORER_CODE_LABELS[`${source}_${codeToHex(code)}`] ?? `Code 0x${codeToHex(code)}`;
  }
  const direct = CODE_LABELS[`${source}_${codeToHex(code)}`];
  if (direct) return direct;
  // Per-motor sources (301–399, 3000–3999) share source 300's bit catalog.
  if ((source >= 301 && source <= 399) || (source >= 3000 && source <= 3999)) {
    const motor = CODE_LABELS[`300_${codeToHex(code)}`];
    if (motor) return motor;
  }
  return `Code 0x${codeToHex(code)}`;
}

export function decodeError(record: ErrorRecord, family?: RobotFamily): DecodedError {
  return {
    ...record,
    sourceLabel: lookupSource(record.source, family),
    codeLabel: lookupCode(record.source, record.code, family),
    key: `${record.source}:${record.code}`,
  };
}

export function errorKey(source: number, code: number): string {
  return `${source}:${code}`;
}
