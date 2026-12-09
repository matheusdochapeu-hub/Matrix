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
    removeItem: (k) => store.delete(k),
    _store: store
  };
}

function carregarModulo(arquivo, exportName, sandboxExtra = {}) {
  const codigo = fs.readFileSync(path.join(rootDir, 'js', arquivo), 'utf8');
  const sandbox = {
    console,
    Date,
    JSON,
    Math,
    parseFloat,
    parseInt,
    isNaN,
    String,
    Number,
    Object,
    Array,
    RegExp,
    Error,
    Promise,
    setTimeout,
    clearTimeout,
    localStorage: criarLocalStorage(),
    ...sandboxExtra
  };
  const contexto = vm.createContext(sandbox);
  vm.runInContext(`${codigo}\n;globalThis.__mod = ${exportName};`, contexto, { filename: arquivo });
  return sandbox.__mod;
}

const SAT_FISIO_REAL = {
  origem: 'Atendimentos',
  atualizadoEm: '2026-12-09T18:00:00.000Z',
  ganhosPorMes: {
    '2026-09': { realizado: 3700, aReceber: 0, previsto: 0, sessoes: 40, total: 3700, ganhoPossivel: 3700 },
    '2026-10': { realizado: 1140, aReceber: 0, previsto: 0, sessoes: 13, total: 1140, ganhoPossivel: 1140 },
    '2026-11': { realizado: 3690, aReceber: 720, previsto: 0, sessoes: 49, total: 4410, ganhoPossivel: 4410 },
    '2026-12': { realizado: 0, aReceber: 1605, previsto: 4045, sessoes: 18, total: 1605, ganhoPossivel: 5650 },
    '2027-01': { realizado: 0, aReceber: 0, previsto: 100, sessoes: 0, total: 0, ganhoPossivel: 100 }
  },
  capacidadeMensalRecorrente: 5080,
  projecaoMensalRecorrente: 5080,
  pacientesAtivos: 8
};

const REF_DATE = new Date('2026-12-09T15:00:00-03:00');

test('Fisio M+1: competências encerradas usam faturamento real (Dez/2026 recebe Nov/2026 = R$ 4.410)', () => {
  const SC = carregarModulo('satellite-connectors.js', 'SatelliteConnectors');

  const out = SC.resolveFisioCaixaMes(SAT_FISIO_REAL, '2026', 'Outubro', REF_DATE);
  const nov = SC.resolveFisioCaixaMes(SAT_FISIO_REAL, '2026', 'Novembro', REF_DATE);
  const dez = SC.resolveFisioCaixaMes(SAT_FISIO_REAL, '2026', 'Dezembro', REF_DATE);

  assert.equal(out.valor, 3700);
  assert.equal(out.isProjecao, false);
  assert.equal(nov.valor, 1140);
  assert.equal(dez.valor, 4410, 'Dezembro/2026 deve refletir os R$ 4.410 faturados em Novembro/2026');
  assert.equal(dez.fonte, 'real_fechado');
});

test('Fisio M+1: mês em andamento (Dez/2026 -> Caixa Jan/2027) soma realizado + previsto agendado', () => {
  const SC = carregarModulo('satellite-connectors.js', 'SatelliteConnectors');

  const jan27 = SC.resolveFisioCaixaMes(SAT_FISIO_REAL, '2027', 'Janeiro', REF_DATE);
  assert.equal(jan27.valor, 5650, 'Jan/2027 deve somar R$ 1.605 realizados + R$ 4.045 agendados de Dez/2026');
  assert.equal(jan27.fonte, 'real_mais_previsto');
  assert.equal(jan27.isProjecao, true);
});

test('Fisio M+1: meses futuros (Fev/2027 a Dez/2027) usam projeção recorrente quando agenda futura está vazia ou esparsa, e agenda real quando populada', () => {
  const SC = carregarModulo('satellite-connectors.js', 'SatelliteConnectors');

  // 2027-01 tem apenas 1 agendamento avulso (R$ 100 < 50% de R$ 5.080): usa projeção recorrente
  const fev27 = SC.resolveFisioCaixaMes(SAT_FISIO_REAL, '2027', 'Fevereiro', REF_DATE);
  assert.equal(fev27.valor, 5080);
  assert.equal(fev27.fonte, 'projecao_recorrente');

  // 2027-02 não existe em ganhosPorMes: usa projeção recorrente dos pacientes ativos
  const mar27 = SC.resolveFisioCaixaMes(SAT_FISIO_REAL, '2027', 'Março', REF_DATE);
  assert.equal(mar27.valor, 5080);
  assert.equal(mar27.fonte, 'projecao_recorrente');

  // Quando a Scarlet agenda o mês futuro de fato (>= 50% da carteira), usa a agenda exata
  const satComAgenda = JSON.parse(JSON.stringify(SAT_FISIO_REAL));
  satComAgenda.ganhosPorMes['2027-02'] = { realizado: 0, aReceber: 0, previsto: 4600, sessoes: 0, total: 0, ganhoPossivel: 4600 };
  const mar27Agenda = SC.resolveFisioCaixaMes(satComAgenda, '2027', 'Março', REF_DATE);
  assert.equal(mar27Agenda.valor, 4600);
  assert.equal(mar27Agenda.fonte, 'agenda_futura');
});

test('Fisio legado: ganhosManual = 995 (sem flag explícita) é detectado como obsoleto; override explícito é preservado', () => {
  const SC = carregarModulo('satellite-connectors.js', 'SatelliteConnectors');

  assert.equal(
    SC.isLegacyStaleFisioManual('2026', 'Dezembro', { ganhosManual: 995 }, SAT_FISIO_REAL, REF_DATE),
    true,
    '995 congelado pelo antigo modal Editar Saldos deve ser descartado automaticamente'
  );
  assert.equal(
    SC.isLegacyStaleFisioManual('2026', 'Dezembro', { ganhosManual: 4800, ganhosManualExplicito: true }, SAT_FISIO_REAL, REF_DATE),
    false,
    'Override manual explicitamente alterado pelo usuário deve ser preservado'
  );
});

test('Fisio parser: suporta frequências semanais de 1x até 7x/sem na capacidade recorrente', () => {
  const SC = carregarModulo('satellite-connectors.js', 'SatelliteConnectors');
  const out = SC.processFisioData({
    pacientes: [
      { ID: 'p1', Nome: 'Pac A', ValorPadrao: 100, FrequenciaSemanal: '5x/sem', Arquivado: 'Não' },
      { ID: 'p2', Nome: 'Pac B', ValorPadrao: 90, FrequenciaSemanal: '2x/sem', Arquivado: 'Não' },
      { ID: 'p3', Nome: 'Pac Arq', ValorPadrao: 200, FrequenciaSemanal: '3x/sem', Arquivado: 'Sim' }
    ],
    atendimentos: [],
    agendamentos: []
  });

  // (100 * 5 * 4) + (90 * 2 * 4) = 2000 + 720 = 2720
  assert.equal(out.capacidadeMensalRecorrente, 2720);
  assert.equal(out.projecaoMensalRecorrente, 2720);
  assert.equal(out.pacientesAtivos, 2);
});

test('Simulador E Se: reflete ganhos atualizados da Scarlet em Dez/2026 e projeção nos meses de 2027', () => {
  const SC = carregarModulo('satellite-connectors.js', 'SatelliteConnectors');
  const Sim = carregarModulo('scenario-simulator.js', 'ScenarioSimulator', {
    SatelliteConnectors: SC,
    window: {}
  });

  const state = {
    perfil: { salarioBase: 5788.19, auxilioSaude: 0 },
    simulacoesAtivas: [],
    satellites: { fisioflow: SAT_FISIO_REAL },
    anos: {
      '2026': {
        Outubro: { fixos: [], outros: [], receitas: [], diarios: [], scarlet: {} },
        Novembro: { fixos: [], outros: [], receitas: [], diarios: [], scarlet: {} },
        Dezembro: { fixos: [], outros: [], receitas: [], diarios: [], scarlet: { ganhosManual: 995 } }
      },
      '2027': {
        Janeiro: { fixos: [], outros: [], receitas: [], diarios: [], scarlet: {} },
        Fevereiro: { fixos: [], outros: [], receitas: [], diarios: [], scarlet: {} }
      }
    }
  };

  const res = Sim.runSimulation(state, [], 5);
  const dez26 = res.timeline.find((r) => r.year === 2026 && r.monthIndex === 12);
  const jan27 = res.timeline.find((r) => r.year === 2027 && r.monthIndex === 1);
  const fev27 = res.timeline.find((r) => r.year === 2027 && r.monthIndex === 2);

  assert.equal(dez26.contas.scarlet.ganhos, 4410, 'Simulador em Dez/2026 deve usar R$ 4.410 (ignorando 995 legado)');
  assert.equal(jan27.contas.scarlet.ganhos, 5650, 'Simulador em Jan/2027 deve usar R$ 5.650 (realizado + previsto Dez/26)');
  assert.equal(fev27.contas.scarlet.ganhos, 5080, 'Simulador em Fev/2027 deve usar R$ 5.080 (projeção recorrente)');
});

test('Nuvem: compactStateForCloud preserva selo semente em fisioflow', () => {
  const SyncEngine = carregarModulo('sync-engine.js', 'SyncEngine', {
    document: { getElementById: () => null },
    navigator: {}
  });
  const compact = SyncEngine.compactStateForCloud({
    anos: {},
    satellites: {
      fisioflow: { ...SAT_FISIO_REAL, semente: true }
    }
  }, 35000);
  assert.equal(compact.satellites.fisioflow.semente, true);
});
