import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function criarLocalStorage(inicial = {}) {
  const store = new Map(Object.entries(inicial));
  return {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k)
  };
}

function carregarContextoCompleto(mockState) {
  const storage = criarLocalStorage();
  const sandbox = {
    console, Date, JSON, Math, parseFloat, parseInt, isNaN, String, Number, Object, Array, RegExp, Error, Promise, URL,
    setTimeout: () => 0,
    clearTimeout: () => {},
    localStorage: storage,
    CustomEvent: class CustomEvent {
      constructor(type, opts) { this.type = type; this.detail = opts && opts.detail; }
    },
    document: {
      readyState: 'loading',
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {}
    }
  };
  sandbox.window = sandbox;
  sandbox.addEventListener = () => {};
  sandbox.dispatchEvent = () => true;

  vm.createContext(sandbox);
  for (const arq of ['calendar-engine.js', 'db.js', 'sync-engine.js', 'app.js']) {
    const code = fs.readFileSync(path.join(rootDir, 'js', arq), 'utf8');
    vm.runInContext(code, sandbox, { filename: arq });
  }
  if (mockState) {
    sandbox.MatrixDB.saveState(mockState, 'teste_init', { skipCloudSync: true });
  }
  return sandbox;
}

test('Receitas VA extra: segunda parcela manual de VA em Dezembro não é descartada pela dedupe e soma ao total de VA', () => {
  const state = {
    anos: {
      '2026': {
        Dezembro: {
          receitas: [
            { id: 'rec_va_Dezembro_2026', nome: 'Vale Alimentação (VA - Maracaju 88)', valor: 2050, categoria: 'Benefício (Não Pecúnia)', conta: 'cartao_va', renda: 'va_mercado', naoPecunia: true, pago: true }
          ],
          fixos: [],
          outros: [],
          diarios: [],
          totais: {}
        }
      }
    }
  };

  const ctx = carregarContextoCompleto(state);

  // Adiciona uma 2ª parcela manual de VA (mesmo nome e mesmo valor de R$ 2.050, com data prevista)
  ctx.MatrixDB.addTransaction('2026', 'Dezembro', 'receita', {
    nome: 'Vale Alimentação (VA - Maracaju 88)',
    valor: 2050,
    categoria: 'Benefício (Não Pecúnia)',
    conta: 'cartao_va',
    renda: 'va_mercado',
    naoPecunia: true,
    manual: true,
    dataPrevista: '2026-12-18',
    pago: false
  });

  // Roda a dedupe — não pode remover a parcela manual extra
  const stAtual = ctx.MatrixDB.getState();
  const removidas = ctx.MatrixDB.dedupeReceitasInState(stAtual);
  assert.equal(removidas, 0, 'Parcela extra manual de VA não deve ser descartada pela dedupe');
  assert.equal(stAtual.anos['2026'].Dezembro.receitas.length, 2, 'Dezembro deve manter as 2 parcelas de VA');

  // getBeneficiosCreditoMes deve somar as duas parcelas (2050 + 2050 = 4100)
  const ben = ctx.MatrixApp.getBeneficiosCreditoMes('2026', 'Dezembro');
  assert.equal(ben.vaBase, 2050);
  assert.equal(ben.va, 4100, 'VA total de Dezembro deve somar a parcela base + a parcela extra');
});

test('Nuvem: SyncEngine preserva dataPrevista e manual em receitas, fixos e outros no round-trip', () => {
  const ctx = carregarContextoCompleto();
  const state = {
    versao: '1.0.0',
    anos: {
      '2026': {
        Dezembro: {
          receitas: [
            { id: 'rec_1700000001_aaaa', nome: 'VA Extra Natal', valor: 2050, categoria: 'Benefício (Não Pecúnia)', conta: 'cartao_va', renda: 'va_mercado', naoPecunia: true, manual: true, dataPrevista: '2026-12-18', pago: false }
          ],
          fixos: [
            { id: 'fix_1700000002_bbbb', nome: 'Parcela Casa', valor: 1395.88, dataPrevista: '2026-12-10', pago: false }
          ],
          outros: [
            { id: 'out_1700000003_cccc', nome: 'Presentes Natal', valor: 350, dataPrevista: '2026-12-20', pago: false }
          ]
        }
      }
    }
  };

  const compact = ctx.SyncEngine.compactStateForCloud(state, 35000);
  const dezC = compact.anos['2026'].Dezembro;
  assert.equal(dezC.receitas[0].dataPrevista, '2026-12-18');
  assert.equal(dezC.receitas[0].manual, true);
  assert.equal(dezC.fixos[0].dataPrevista, '2026-12-10');
  assert.equal(dezC.outros[0].dataPrevista, '2026-12-20');

  const expanded = ctx.SyncEngine.expandStateFromCloud(JSON.parse(JSON.stringify(compact)));
  const dezE = expanded.anos['2026'].Dezembro;
  assert.equal(dezE.receitas[0].dataPrevista, '2026-12-18');
  assert.equal(dezE.receitas[0].manual, true);
  assert.equal(dezE.fixos[0].dataPrevista, '2026-12-10');
  assert.equal(dezE.outros[0].dataPrevista, '2026-12-20');
});

test('Interface: campo de data prevista existe no modal de lançamentos e é renderizado nas tabelas', () => {
  const indexHtml = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(rootDir, 'js', 'app.js'), 'utf8');

  assert.ok(indexHtml.includes('id="modalItemData"'), 'index.html deve ter input #modalItemData');
  assert.ok(indexHtml.includes('id="modalItemDataLabel"'), 'index.html deve ter label #modalItemDataLabel');
  assert.ok(appJs.includes('function renderDataPrevistaBadge('), 'app.js deve ter renderDataPrevistaBadge');
  assert.ok(appJs.includes('renderDataPrevistaBadge(r.dataPrevista'), 'Receitas devem exibir dataPrevista');
  assert.ok(appJs.includes('renderDataPrevistaBadge(f.dataPrevista'), 'Fixos/Scarlet devem exibir dataPrevista');
  assert.ok(appJs.includes('renderDataPrevistaBadge(o.dataPrevista'), 'Variáveis devem exibir dataPrevista');
});

test('Receitas Scarlet: renda extra da Scarlet (ex.: Flor, Adidas... R$ 672,01) NÃO soma nos ganhos do Matheus', () => {
  const state = {
    holerites: [],
    anos: {
      '2026': {
        Novembro: {
          receitas: [
            { id: 'rec_sal_Novembro_2026', nome: 'Salário Líquido USP (Banco do Brasil)', valor: 5790.79, categoria: 'Salário / Proventos', conta: 'bb', renda: 'salario_usp', pago: true },
            { id: 'rec_1', nome: 'Outros Ganhos', valor: 4300, categoria: 'Empréstimo', conta: 'salario_bb', renda: 'outros_ganhos', pago: true },
            { id: 'rec_2', nome: '13º Salário', valor: 1396, categoria: 'Outros Ganhos', conta: 'salario_bb', renda: 'salario_usp', pago: true },
            { id: 'rec_3', nome: 'Renda Extra', valor: 600, categoria: 'Renda Extra', conta: 'pix_inter', renda: 'outros_ganhos', pago: true },
            { id: 'rec_4', nome: 'Pgt sheila', valor: 3327.99, categoria: 'Família', titular: 'scarlet', conta: 'scarlet_extra', renda: 'outras_rendas_scarlet', pago: true },
            { id: 'rec_5', nome: 'Flor, Adidas, Bauducco, Padaria e Fumaça', valor: 672.01, categoria: 'Outros Ganhos', titular: 'scarlet', conta: 'scarlet_fisio', renda: 'ganhos_scarlet', pago: true }
          ],
          fixos: [],
          outros: [],
          diarios: [],
          totais: {}
        }
      }
    }
  };

  const ctx = carregarContextoCompleto(state);
  const itemFlor = state.anos['2026'].Novembro.receitas[5];

  assert.equal(ctx.MatrixApp.isReceitaDaScarlet(itemFlor), true);
  assert.equal(ctx.MatrixApp.isOutraRendaDaScarlet(itemFlor), true);
  assert.equal(ctx.MatrixApp.isReceitaExtraMatheus(itemFlor), false);

  // Ganhos do Matheus devem ser estritamente 5790.79 + 4300 + 1396 + 600 = 12086.79 (SEM os 672.01 nem os 3327.99)
  const calcM = ctx.MatrixApp.calcSobraMatheus('2026', 'Novembro');
  assert.equal(Math.round(calcM.ganhosPrevistos * 100) / 100, 12086.79);
  assert.equal(Math.round(calcM.ganhos * 100) / 100, 12086.79);

  // Outras rendas da Scarlet devem somar 3327.99 + 672.01 = 4000.00
  const outrasScarlet = ctx.MatrixApp.getOutrasRendasScarletMes('2026', 'Novembro');
  assert.equal(Math.round(outrasScarlet * 100) / 100, 4000.00);

  // Drilldown de ganhos deve manter tabelas separadas (Matheus vs Scarlet)
  const appJs = fs.readFileSync(path.join(rootDir, 'js', 'app.js'), 'utf8');
  assert.ok(appJs.includes('const receitasPecuniaMatheus = receitasPecunia.filter(r => !isReceitaDaScarlet(r));'));
  assert.ok(appJs.includes('const receitasPecuniaScarlet = receitasPecunia.filter(r => isReceitaDaScarlet(r));'));
});
