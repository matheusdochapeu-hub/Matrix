import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function carregarCalendarEngine() {
  const sandbox = {
    console, Date, Math, parseInt, parseFloat, isNaN, Array, Object, String, Set, window: {}
  };
  vm.createContext(sandbox);
  const code = fs.readFileSync(path.join(rootDir, 'js', 'calendar-engine.js'), 'utf8');
  vm.runInContext(code, sandbox);
  return sandbox.window.CalendarEngine;
}

function carregarSyncEngine() {
  const storage = {};
  const sandbox = {
    console, Date, Math, parseInt, parseFloat, isNaN, Array, Object, String, Set, JSON, URL,
    setTimeout, clearTimeout,
    localStorage: {
      getItem: (k) => (Object.prototype.hasOwnProperty.call(storage, k) ? storage[k] : null),
      setItem: (k, v) => { storage[k] = String(v); },
      removeItem: (k) => { delete storage[k]; }
    },
    window: {
      addEventListener: () => {}
    }
  };
  vm.createContext(sandbox);
  const code = fs.readFileSync(path.join(rootDir, 'js', 'sync-engine.js'), 'utf8');
  vm.runInContext(code, sandbox);
  return sandbox.window.SyncEngine;
}

test('Período Salarial: antes do 4º dia útil (03/12/2026) ainda vigora Novembro/2026', () => {
  const CE = carregarCalendarEngine();
  const ref = new Date(2026, 11, 3, 10, 0, 0); // 03/12/2026 (3º dia útil)
  const active = CE.getActiveSalaryPeriod(ref, {});

  assert.equal(active.year, '2026');
  assert.equal(active.monthName, 'Novembro');
  assert.equal(active.key, '2026-11');
  assert.equal(active.nextPayday.dateStr, '2026-12-04');
});

test('Período Salarial: no 4º dia útil (04/12/2026) Novembro encerra automaticamente e vigora Dezembro/2026', () => {
  const CE = carregarCalendarEngine();
  const ref = new Date(2026, 11, 4, 9, 45, 0); // 04/12/2026 (4º dia útil de Dezembro)
  const active = CE.getActiveSalaryPeriod(ref, {});

  assert.equal(active.year, '2026');
  assert.equal(active.monthName, 'Dezembro');
  assert.equal(active.key, '2026-12');
  assert.equal(active.payday.dateStr, '2026-12-04');
  assert.equal(active.nextPayday.dateStr, '2027-01-07');

  const novStatus = CE.getPeriodStatus(2026, 11, ref, {});
  const dezStatus = CE.getPeriodStatus(2026, 12, ref, {});
  const janStatus = CE.getPeriodStatus(2027, 1, ref, {});

  assert.equal(novStatus.status, 'closed_auto');
  assert.equal(novStatus.isClosed, true);
  assert.equal(dezStatus.status, 'active');
  assert.equal(dezStatus.isActive, true);
  assert.equal(janStatus.status, 'future');
});

test('Período Salarial: virada de ano respeita o 4º dia útil de Janeiro/2027 (07/01/2027)', () => {
  const CE = carregarCalendarEngine();

  // 02/01/2027: salário de Janeiro ainda não caiu -> continua Dezembro/2026
  const jan02 = new Date(2027, 0, 2, 12, 0, 0);
  const actBefore = CE.getActiveSalaryPeriod(jan02, {});
  assert.equal(actBefore.year, '2026');
  assert.equal(actBefore.monthName, 'Dezembro');

  // 06/01/2027 (3º dia útil): ainda Dezembro/2026
  const jan06 = new Date(2027, 0, 6, 18, 0, 0);
  const actDayBefore = CE.getActiveSalaryPeriod(jan06, {});
  assert.equal(actDayBefore.year, '2026');
  assert.equal(actDayBefore.monthName, 'Dezembro');

  // 07/01/2027 (4º dia útil): salário caiu -> Dezembro encerra automaticamente e vira Janeiro/2027
  const jan07 = new Date(2027, 0, 7, 8, 0, 0);
  const actOnPayday = CE.getActiveSalaryPeriod(jan07, {});
  assert.equal(actOnPayday.year, '2027');
  assert.equal(actOnPayday.monthName, 'Janeiro');
});

test('Período Salarial: encerramento manual antecipa a virada e permite reabertura', () => {
  const CE = carregarCalendarEngine();
  const ref = new Date(2026, 11, 30, 10, 0, 0); // 30/12/2026 (ainda em Dezembro/2026)

  // Encerrar Dezembro/2026 manualmente antes de 07/01/2027
  const closed = { '2026-12': '2026-12-30' };
  const active = CE.getActiveSalaryPeriod(ref, closed);

  assert.equal(active.year, '2027');
  assert.equal(active.monthName, 'Janeiro');
  assert.equal(active.isManuallyAdvanced, true);

  const dezStatus = CE.getPeriodStatus(2026, 12, ref, closed);
  assert.equal(dezStatus.status, 'closed_manual');
  assert.equal(dezStatus.isClosed, true);

  // Reabrir (remover de closed) volta a Dezembro/2026
  const reopened = CE.getActiveSalaryPeriod(ref, {});
  assert.equal(reopened.year, '2026');
  assert.equal(reopened.monthName, 'Dezembro');
});

test('Nuvem: SyncEngine preserva periodosEncerrados no round-trip compact/expand', () => {
  const SE = carregarSyncEngine();
  const state = {
    versao: '1.0.0',
    anos: { '2026': { Dezembro: { fixos: [], outros: [], receitas: [], diarios: [] } } },
    periodosEncerrados: { '2026-12': '2026-12-30' }
  };

  const compact = SE.compactStateForCloud(state, 35000);
  assert.deepEqual(compact.periodosEncerrados, { '2026-12': '2026-12-30' });

  const expanded = SE.expandStateFromCloud(JSON.parse(JSON.stringify(compact)));
  assert.deepEqual(expanded.periodosEncerrados, { '2026-12': '2026-12-30' });
});

test('Interface: botão Encerrar Mês e integração com período salarial existem no HTML e app.js', () => {
  const indexHtml = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(rootDir, 'js', 'app.js'), 'utf8');

  assert.ok(indexHtml.includes('id="btnClosePeriod"'), 'index.html deve conter #btnClosePeriod');
  assert.ok(indexHtml.includes('MatrixApp.toggleEncerrarPeriodoAtual()'), 'index.html deve acionar toggleEncerrarPeriodoAtual');
  assert.ok(indexHtml.includes('id="topPeriodCycleSubtitle"'), 'index.html deve conter #topPeriodCycleSubtitle');

  assert.ok(appJs.includes('CalendarEngine.getActiveSalaryPeriod'), 'app.js deve usar CalendarEngine.getActiveSalaryPeriod');
  assert.ok(appJs.includes('function toggleEncerrarPeriodoAtual()'), 'app.js deve implementar toggleEncerrarPeriodoAtual');
  assert.ok(appJs.includes('function updatePeriodStatusUI()'), 'app.js deve implementar updatePeriodStatusUI');
});
