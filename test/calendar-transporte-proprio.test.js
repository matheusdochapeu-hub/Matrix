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

test('Calendário: "Transporte próprio" desconta carona sem descontar VR ou salário', () => {
  const CE = carregarCalendarEngine();
  assert.ok(CE, 'CalendarEngine deve ser carregado');

  // 1. Cálculo base de Novembro/2026 sem overrides
  const baseCommute = CE.calculateCommuteAndVR(2026, 11, { overrides: {} });
  const baseVRDays = baseCommute.vrWorkingDaysCount;
  const baseVRTotal = baseCommute.totalVR;
  const baseCaronaDays = baseCommute.commuteWorkingDaysCount;
  const baseCaronaTotal = baseCommute.totalCaronas;

  assert.ok(baseVRDays > 0, 'Deve ter dias úteis em Novembro/2026');
  assert.ok(baseCaronaDays > 0, 'Deve ter dias de carona no ciclo');

  // 2. Definir um dia útil normal como "transporte_proprio" (ex: 2026-11-26)
  const customConfig = {
    overrides: {
      '2026-11-26': {
        tipo: 'transporte_proprio',
        motivo: 'Fui com veículo próprio'
      }
    }
  };

  const info = CE.getMonthDaysInfo(2026, 11, customConfig);
  const day26 = info.days.find(d => d.dateStr === '2026-11-26');

  assert.ok(day26, 'Dia 26 deve existir no calendário');
  assert.equal(day26.statusTipo, 'transporte_proprio', 'statusTipo deve ser transporte_proprio');
  assert.equal(day26.isWorkDay, true, 'isWorkDay deve ser true (trabalhado normalmente, sem desconto de salário/VR)');
  assert.equal(day26.geraCarona, false, 'geraCarona deve ser false (não gera custo de carona)');

  // 3. Recalcular com o dia de transporte próprio
  const newCommute = CE.calculateCommuteAndVR(2026, 11, customConfig);

  // VR NÃO pode ser descontado (trabalhou normalmente)
  assert.equal(newCommute.vrWorkingDaysCount, baseVRDays, 'Dias de VR devem permanecer os mesmos');
  assert.equal(newCommute.totalVR, baseVRTotal, 'Total de VR não deve ser descontado');

  // Carona DEVE ser descontada (1 dia a menos de carona = R$ 60 a menos)
  assert.equal(newCommute.commuteWorkingDaysCount, baseCaronaDays - 1, 'Dias de carona devem diminuir em 1');
  assert.equal(newCommute.totalCaronas, baseCaronaTotal - 60, 'Total de caronas deve diminuir em R$ 60,00');
});

test('Interface e Modal: opção Transporte Próprio está presente no HTML e mapeada no app', () => {
  const indexHtml = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(rootDir, 'js', 'app.js'), 'utf8');

  // Verifica que o radio com value="transporte_proprio" está no index.html
  assert.ok(indexHtml.includes('value="transporte_proprio"'), 'index.html deve conter input radio com value="transporte_proprio"');
  assert.ok(indexHtml.includes('Transporte Próprio'), 'index.html deve exibir o rótulo Transporte Próprio');

  // Verifica mapeamento no app.js
  assert.ok(appJs.includes("statusTipo === 'transporte_proprio'"), 'app.js deve reconhecer statusTipo transporte_proprio');
  assert.ok(appJs.includes("tipo === 'transporte_proprio'"), 'app.js deve salvar tipo transporte_proprio');
});
