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
    console, Date, JSON, Math, parseFloat, parseInt, isNaN, String, Number, Object, Array, RegExp, Error, Promise, URL, Set,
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

test('Recorrência: buildDateForMonth mantém o dia e faz clamp seguro para fevereiro (31 -> 28)', () => {
  const ctx = carregarContextoCompleto();
  assert.equal(ctx.MatrixApp.buildDateForMonth('2026-12-04', 2027, 1), '2027-01-04');
  assert.equal(ctx.MatrixApp.buildDateForMonth('2026-01-31', 2027, 2), '2027-02-28');
  assert.equal(ctx.MatrixApp.buildDateForMonth('2026-01-31', 2028, 2), '2028-02-29'); // ano bissexto
  assert.equal(ctx.MatrixApp.buildDateForMonth('', 2027, 1), '');
});

test('Recorrência contínua (sem fim): propaga de Dez/2026 até Dez/2027 sem duplicar item existente e preserva pago', () => {
  const state = {
    anos: {
      '2026': {
        Dezembro: {
          fixos: [
            { id: 'fix_unimed_dez', nome: 'Unimed', valor: 867.72, categoria: 'Contas', conta: 'salario_bb', renda: 'salario_usp', titular: 'matheus', dataPrevista: '2026-12-04', pago: true }
          ],
          outros: [],
          receitas: [],
          diarios: [],
          totais: {}
        }
      },
      '2027': {
        Janeiro: {
          fixos: [
            // Já existia clonado sem grupoId e já estava pago!
            { id: 'fix_unimed_jan27', nome: 'Unimed', valor: 800.00, categoria: 'Contas', conta: 'salario_bb', renda: 'salario_usp', titular: 'matheus', pago: true }
          ],
          outros: [],
          receitas: [],
          diarios: [],
          totais: {}
        },
        Fevereiro: { fixos: [], outros: [], receitas: [], diarios: [], totais: {} }
      }
    }
  };

  const ctx = carregarContextoCompleto(state);
  const payload = {
    nome: 'Unimed',
    valor: 867.72,
    categoria: 'Contas',
    conta: 'salario_bb',
    renda: 'salario_usp',
    titular: 'matheus',
    dataPrevista: '2026-12-04',
    pago: true,
    recorrente: true,
    recorrenciaFim: '',
    recorrenciaGrupoId: 'recgrp_unimed_1'
  };

  const res = ctx.MatrixApp.propagarLancamentoRecorrente('2026', 'Dezembro', 'fixo', payload, state.anos['2026'].Dezembro.fixos[0]);
  assert.equal(res.atualizados, 1, 'Janeiro/2027 existente deve ser atualizado em vez de duplicado');
  assert.equal(res.criados, 11, 'Fevereiro..Dezembro/2027 devem ser criados (11 meses)');

  const st = ctx.MatrixDB.getState();
  const janFixos = st.anos['2027'].Janeiro.fixos.filter(f => f.nome === 'Unimed');
  assert.equal(janFixos.length, 1, 'Não pode duplicar Unimed em Janeiro/2027');
  assert.equal(janFixos[0].valor, 867.72);
  assert.equal(janFixos[0].dataPrevista, '2027-01-04');
  assert.equal(janFixos[0].pago, true, 'Deve preservar status pago de Janeiro/2027');
  assert.equal(janFixos[0].recorrenciaGrupoId, 'recgrp_unimed_1');

  const dez27 = st.anos['2027'].Dezembro.fixos.find(f => f.nome === 'Unimed');
  assert.ok(dez27, 'Dezembro/2027 deve conter a recorrência criada');
  assert.equal(dez27.pago, false, 'Meses futuros novos devem nascer como pendentes');
  assert.equal(dez27.dataPrevista, '2027-12-04');
  assert.equal(dez27.recorrente, true);
});

test('Recorrência com data para acabar: propaga até o mês final e limpa meses além do limite ao encurtar', () => {
  const state = {
    anos: {
      '2026': {
        Dezembro: { fixos: [], outros: [], receitas: [], diarios: [], totais: {} }
      },
      '2027': {
        Janeiro: { fixos: [], outros: [], receitas: [], diarios: [], totais: {} },
        Fevereiro: { fixos: [], outros: [], receitas: [], diarios: [], totais: {} },
        Março: { fixos: [], outros: [], receitas: [], diarios: [], totais: {} },
        Abril: { fixos: [], outros: [], receitas: [], diarios: [], totais: {} },
        Maio: { fixos: [], outros: [], receitas: [], diarios: [], totais: {} }
      }
    }
  };

  const ctx = carregarContextoCompleto(state);
  const payload = {
    nome: 'Curso Pós',
    valor: 350,
    categoria: 'Educação',
    conta: 'salario_bb',
    renda: 'salario_usp',
    titular: 'matheus',
    dataPrevista: '2026-12-15',
    pago: false,
    recorrente: true,
    recorrenciaFim: '2027-04',
    recorrenciaGrupoId: 'recgrp_pos_1'
  };

  const res1 = ctx.MatrixApp.propagarLancamentoRecorrente('2026', 'Dezembro', 'fixo', payload);
  assert.equal(res1.criados, 4, 'Deve criar Jan, Fev, Mar e Abr/2027');

  let st = ctx.MatrixDB.getState();
  assert.equal(st.anos['2027'].Abril.fixos.filter(f => f.recorrenciaGrupoId === 'recgrp_pos_1').length, 1);
  assert.equal(st.anos['2027'].Maio.fixos.filter(f => f.recorrenciaGrupoId === 'recgrp_pos_1').length, 0);

  // Agora o usuário encurta a data final para 2027-02
  const payloadEncurtado = { ...payload, recorrenciaFim: '2027-02' };
  const res2 = ctx.MatrixApp.propagarLancamentoRecorrente('2026', 'Dezembro', 'fixo', payloadEncurtado);
  assert.equal(res2.atualizados, 2, 'Jan e Fev/2027 atualizados');
  assert.equal(res2.removidos, 2, 'Mar e Abr/2027 pendentes removidos ao encurtar a data final');

  st = ctx.MatrixDB.getState();
  assert.equal(st.anos['2027'].Fevereiro.fixos.filter(f => f.recorrenciaGrupoId === 'recgrp_pos_1').length, 1);
  assert.equal(st.anos['2027'].Março.fixos.filter(f => f.recorrenciaGrupoId === 'recgrp_pos_1').length, 0);
  assert.equal(st.anos['2027'].Abril.fixos.filter(f => f.recorrenciaGrupoId === 'recgrp_pos_1').length, 0);
  assert.ok(Object.keys(st.deletedItens || {}).length >= 2, 'Itens removidos devem gerar lápides em deletedItens');
});

test('MatrixDB.createYear: omite recorrências expiradas ao clonar e continua recorrências contínuas em ano novo limpo', () => {
  const state = {
    anos: {
      '2027': {
        Janeiro: {
          fixos: [
            { id: 'f_cont', nome: 'Unimed', valor: 867.72, dataPrevista: '2027-01-04', recorrente: true, recorrenciaFim: '', recorrenciaGrupoId: 'g1', pago: true },
            { id: 'f_exp', nome: 'Curso Temporário', valor: 200, dataPrevista: '2027-01-10', recorrente: true, recorrenciaFim: '2027-06', recorrenciaGrupoId: 'g2', pago: true }
          ],
          outros: [],
          receitas: [],
          diarios: [],
          totais: {}
        },
        Dezembro: {
          fixos: [
            { id: 'f_cont_dez', nome: 'Unimed', valor: 867.72, dataPrevista: '2027-12-04', recorrente: true, recorrenciaFim: '', recorrenciaGrupoId: 'g1', pago: false },
            { id: 'f_exp_dez', nome: 'Seguro Anual', valor: 150, dataPrevista: '2027-12-10', recorrente: true, recorrenciaFim: '2027-12', recorrenciaGrupoId: 'g3', pago: false }
          ],
          outros: [],
          receitas: [],
          diarios: [],
          totais: {}
        }
      }
    }
  };

  const ctx = carregarContextoCompleto(state);

  // 1. Clonando 2027 -> 2028
  ctx.MatrixDB.createYear('2028', '2027');
  const stClone = ctx.MatrixDB.getState();
  const jan28 = stClone.anos['2028'].Janeiro.fixos;
  assert.equal(jan28.length, 1, 'Recorrência expirada em 2027-06 não deve ser clonada para Jan/2028');
  assert.equal(jan28[0].nome, 'Unimed');
  assert.equal(jan28[0].dataPrevista, '2028-01-04');
  assert.equal(jan28[0].pago, false);

  // 2. Criando ano limpo 2029 a partir de Dez/2028 (continuidade automática de recorrências ativas)
  ctx.MatrixDB.createYear('2029');
  const stClean = ctx.MatrixDB.getState();
  const jan29 = stClean.anos['2029'].Janeiro.fixos;
  assert.equal(jan29.length, 1, 'Ano limpo 2029 deve herdar automaticamente recorrências contínuas de Dez/2028');
  assert.equal(jan29[0].nome, 'Unimed');
  assert.equal(jan29[0].dataPrevista, '2029-01-04');
});

test('Nuvem e UI: SyncEngine preserva metadados de recorrência e index.html expõe controles sem IDs duplicados', () => {
  const ctx = carregarContextoCompleto();
  const state = {
    versao: '1.0.0',
    anos: {
      '2026': {
        Dezembro: {
          fixos: [
            { id: 'fix_1', nome: 'Unimed', valor: 867.72, recorrente: true, recorrenciaFim: '2027-12', recorrenciaGrupoId: 'recgrp_1', pago: true },
            { id: 'fix_2', nome: 'Avulso', valor: 50, recorrente: false, recorrenciaFim: '', recorrenciaGrupoId: '', pago: false }
          ]
        }
      }
    }
  };

  const compact = ctx.SyncEngine.compactStateForCloud(state, 35000);
  const f1 = compact.anos['2026'].Dezembro.fixos[0];
  const f2 = compact.anos['2026'].Dezembro.fixos[1];
  assert.equal(f1.recorrente, true);
  assert.equal(f1.recorrenciaFim, '2027-12');
  assert.equal(f1.recorrenciaGrupoId, 'recgrp_1');
  assert.equal('recorrente' in f2, false, 'Item não recorrente não deve ocupar espaço no payload da nuvem');

  const html = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf8');
  assert.ok(html.includes('id="modalRecorrenciaBox"'));
  assert.ok(html.includes('id="modalItemRecorrente"'));
  assert.ok(html.includes('id="modalRecorrenciaSemFim"'));
  assert.ok(html.includes('id="modalRecorrenciaComFim"'));
  assert.ok(html.includes('id="modalRecorrenciaFim"'));

  const badgeCont = ctx.MatrixApp.renderRecorrenciaBadge({ recorrente: true, recorrenciaFim: '' });
  const badgeFim = ctx.MatrixApp.renderRecorrenciaBadge({ recorrente: true, recorrenciaFim: '2027-06' });
  assert.ok(badgeCont.includes('🔁 Recorrente'));
  assert.ok(badgeFim.includes('🔁 Até 06/2027'));
});
