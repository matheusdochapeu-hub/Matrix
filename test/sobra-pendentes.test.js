import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function carregarAppComEstado(mockState, fakeNowIso = '2026-12-04T10:00:00-03:00') {
  const RealDate = Date;
  const fixedMs = new RealDate(fakeNowIso).getTime();
  class FakeDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(fixedMs);
      else super(...args);
    }
    static now() { return fixedMs; }
  }

  const sandbox = {
    console,
    Date: FakeDate,
    Math,
    parseInt,
    parseFloat,
    isNaN,
    Number,
    Array,
    Object,
    String,
    Set,
    JSON,
    RegExp,
    setTimeout: () => 0,
    clearTimeout: () => {},
    localStorage: {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {}
    },
    document: {
      readyState: 'loading',
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {}
    },
    window: {
      addEventListener: () => {}
    },
    MatrixDB: {
      getState: () => mockState,
      getMonth: (ano, mes) => (mockState.anos && mockState.anos[String(ano)] && mockState.anos[String(ano)][mes]) || { fixos: [], outros: [], receitas: [], diarios: [], totais: {} },
      isBeneficioNaoPecunia: (r) => !!(r && r.naoPecunia),
      getAllYears: () => Object.keys(mockState.anos || {})
    }
  };

  vm.createContext(sandbox);
  const calCode = fs.readFileSync(path.join(rootDir, 'js', 'calendar-engine.js'), 'utf8');
  vm.runInContext(calCode, sandbox);
  sandbox.CalendarEngine = sandbox.window.CalendarEngine;

  const appCode = fs.readFileSync(path.join(rootDir, 'js', 'app.js'), 'utf8');
  vm.runInContext(appCode, sandbox);
  return sandbox.window.MatrixApp;
}

test('Sobra pra Mim: considera despesas e receitas pendentes cadastradas no app', () => {
  const appCode = fs.readFileSync(path.join(rootDir, 'js', 'app.js'), 'utf8');
  const htmlCode = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf8');

  assert.ok(appCode.includes('sobraMatheus = calcM.sobraPrevista;'), 'Sobra do Matheus deve usar sobraPrevista considerando pendentes.');
  assert.ok(appCode.includes('gastosTotaisMatheus = calcM.totalGastos;'), 'Gastos do Matheus no Card 3 devem contemplar totalGastos (pagos + pendentes).');
  assert.ok(appCode.includes('calcHorizonM.sobraPrevista;'), 'Horizonte mensal deve projetar a sobra com pendentes.');
  assert.ok(appCode.includes('scarletGastosPropriosTotal;'), 'Sobra Scarlet deve contemplar gastos próprios pendentes da Scarlet.');
  assert.ok(htmlCode.includes('id="topMatheusDiariosVal"'), 'Card Sobra pra Mim deve exibir explicitamente a linha de Gastos Diários.');
});

test('Sobra pra Mim (fechamento de mês encerrado): desconta todos os Gastos Diários reais e zera sobra de provisão não gasta', () => {
  const state = {
    holerites: [],
    periodosEncerrados: {},
    anos: {
      '2026': {
        Novembro: {
          receitas: [
            { id: 'r1', nome: 'Salário Líquido USP', valor: 10000, conta: 'bb', renda: 'salario_usp', pago: true }
          ],
          fixos: [
            { id: 'f1', nome: 'Parcela casa', valor: 1400, titular: 'matheus', pago: true },
            // Provisão de Carona era R$ 1.140, mas só gastou R$ 1.110 nos diários (sobraram R$ 30 não gastos)
            { id: 'f2', nome: 'Caronas USP', valor: 1140, categoria: 'Transporte', titular: 'matheus', pago: false }
          ],
          outros: [
            { id: 'o1', nome: 'Mercado Extra', valor: 200, titular: 'matheus', pago: true }
          ],
          diarios: [
            { id: 'd1', nome: 'Carona USP', valor: 1110, categoria: 'Transporte', conta: 'pix_inter', pago: true },
            { id: 'd2', nome: 'Mega Sena', valor: 50, categoria: 'Lazer', conta: 'debito_inter', pago: true },
            { id: 'd3', nome: 'Padaria', valor: 40, categoria: 'Alimentação', conta: 'debito_inter', pago: true }
          ],
          totais: {}
        }
      }
    }
  };

  // Em 04/12/2026 Novembro já está encerrado automaticamente
  const app = carregarAppComEstado(state, '2026-12-04T10:00:00-03:00');
  const res = app.calcSobraMatheus('2026', 'Novembro');

  assert.equal(res.isPeriodClosed, true, 'Novembro/2026 deve ser reconhecido como encerrado em 04/12/2026');
  assert.equal(res.fixos, 1400, 'Provisão residual de R$ 30 de carona não deve ser cobrada após o encerramento do mês');
  assert.equal(res.fixosPendente, 0);
  assert.equal(res.diarios, 1200, 'Todos os gastos diários da conta (1110 + 50 + 40) devem compor calcM.diarios');
  assert.equal(res.diariosPago, 1200);
  assert.equal(res.diariosPendente, 0);
  assert.equal(res.totalGastos, 2800, 'Total gastos fechamento = 1400 fixo + 200 outros + 1200 diários');
  assert.equal(res.sobraPrevista, 7200, 'Sobra fechamento = 10000 - 2800 = 7200');
  assert.equal(res.sobra, 7200, 'Líquido no banco bate exatamente com o fechamento (zero pendente fantasma)');
});

test('Sobra pra Mim (diários pendentes e mês aberto): separa diários pagos/pendentes e evita duplicidade de carona', () => {
  const state = {
    holerites: [],
    periodosEncerrados: {},
    anos: {
      '2026': {
        Dezembro: {
          receitas: [
            { id: 'r1', nome: 'Salário Líquido USP', valor: 6000, conta: 'bb', renda: 'salario_usp', pago: true }
          ],
          fixos: [
            { id: 'f1', nome: 'Caronas USP', valor: 600, categoria: 'Transporte', titular: 'matheus', pago: false }
          ],
          outros: [],
          diarios: [
            { id: 'd1', nome: 'Carona USP', valor: 180, categoria: 'Transporte', conta: 'pix_inter', pago: true },
            { id: 'd2', nome: 'Farmácia', valor: 100, categoria: 'Farmácia & Saúde', conta: 'debito_inter', pago: true },
            { id: 'd3', nome: 'Conta Avulsa', valor: 70, categoria: 'Outros', conta: 'pix_inter', pago: false },
            { id: 'd4', nome: 'Almoço VR', valor: 65, categoria: 'Alimentação', conta: 'cartao_vr', pago: true }
          ],
          totais: {}
        }
      }
    }
  };

  // Em 04/12/2026 Dezembro está ABERTO (vigente)
  const app = carregarAppComEstado(state, '2026-12-04T10:00:00-03:00');
  const res = app.calcSobraMatheus('2026', 'Dezembro');

  assert.equal(res.isPeriodClosed, false);
  // Carona: provisão 600 - consumido 180 = 420 pendente nos fixos
  assert.equal(res.fixosPendente, 420);
  // Diários da conta (exclui VR de 65): 180 + 100 pagos = 280; 70 pendente -> total 350
  assert.equal(res.diariosPago, 280);
  assert.equal(res.diariosPendente, 70);
  assert.equal(res.diarios, 350);
  // Total gastos previstos: 420 (carona restante) + 350 (diários) = 770
  assert.equal(res.totalGastos, 770);
  assert.equal(res.totalGastosPago, 280);
  assert.equal(res.totalGastosPendente, 490);
  assert.equal(res.sobraPrevista, 5230);
  assert.equal(res.sobra, 5720);
});
