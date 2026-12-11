// Общие помощники для тестов: временная база и вымышленный шиномонтаж
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openDb, createStore } = require('../src/db');
const B = require('../src/booking');
const tz = require('../src/tz');

const SEED = JSON.parse(fs.readFileSync(path.join(__dirname, '../config/seed.example.json'), 'utf8'));
const TZ = SEED.schedule.timezone;

function memoryStore(seed = SEED) {
  const store = createStore(openDb(':memory:'));
  B.seedIfEmpty(store, seed);
  return store;
}
// Момент времени по часам шиномонтажа: at('2026-12-10', '10:00')
const at = (date, time) => tz.toEpoch(date, Number(time.slice(0, 2)) * 60 + Number(time.slice(3)), TZ);
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'shin-'));
const silent = { info() {}, warn() {}, error() {} };

module.exports = { SEED, TZ, memoryStore, at, tmpDir, silent };
