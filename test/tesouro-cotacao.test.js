import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function carregarMarketQuotes(sandboxExtra = {}) {
  const codigo = fs.readFileSync(path.join(rootDir, 'js', 'market-quotes.js'), 'utf8');
  const store = new Map();
  const sandbox = {
    console,
    Date,
    JSON,
    Math,
    parseFloat,
    parseInt,
    isNaN,
    isFinite,
    String,
    Number,
    Object,
    Array,
    RegExp,
    Error,
    Promise,
    Set,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k)
    },
    ...sandboxExtra
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(`${codigo}\n;globalThis.__mod = MarketQuotes;`, ctx, { filename: 'market-quotes.js' });
  return sandbox.__mod;
}

test('Tesouro Renda+ 2055: parser lê taxa (7,15%) e PU (R$ 380,35) sem confundir com investimento mínimo (R$ 3,80)', () => {
  const MQ = carregarMarketQuotes();
  const tabelaTD = [
    '| Tesouro RendA+ Aposentadoria Extra 2050 |  | IPCA + 7,14% | R$5,37 | R$537,65 | 15/12/2069 | Simular | Investir | Saiba mais |',
    '| Tesouro RendA+ Aposentadoria Extra 2055 |  | IPCA + 7,15% | R$3,80 | R$380,35 | 15/12/2074 | Simular | Investir | Saiba mais |',
    '| Tesouro RendA+ Aposentadoria Extra 2060 |  | IPCA + 7,16% | R$2,68 | R$268,81 | 15/12/2079 | Simular | Investir | Saiba mais |'
  ].join('\n');

  const q = MQ.parseTesouroRenda2055FromText(tabelaTD);
  assert.ok(q, 'Deve encontrar e extrair o título Tesouro Renda+ 2055');
  assert.equal(q.taxa, 7.15);
  assert.equal(q.pu, 380.35);
  assert.equal(q.investMin, 3.8);
  assert.equal(q.aoVivo, true);
});

test('Tesouro Renda+ 2055: parser trata PU acima de R$ 1.000,00 com separador de milhar', () => {
  const MQ = carregarMarketQuotes();
  const linhaMil = '| Tesouro RendA+ Aposentadoria Extra 2055 | | IPCA + 6,20% | R$12,34 | R$1.234,56 | 15/12/2074 |';
  const q = MQ.parseTesouroRenda2055FromText(linhaMil);
  assert.ok(q);
  assert.equal(q.taxa, 6.2);
  assert.equal(q.pu, 1234.56);
});

test('Tesouro Renda+ 2055: parser do CSV oficial do Tesouro Transparente escolhe a data base mais recente', () => {
  const MQ = carregarMarketQuotes();
  const csv = [
    'Tipo Titulo;Data Vencimento;Data Base;Taxa Compra Manha;Taxa Venda Manha;PU Compra Manha;PU Venda Manha;PU Base Manha',
    'Tesouro Renda+ Aposentadoria Extra;15/12/2074;11/12/2026;7,15;7,27;380,01;364,93;364,93',
    'Tesouro Renda+ Aposentadoria Extra;15/12/2074;14/12/2026;7,16;7,28;378,89;363,96;363,96',
    'Tesouro Renda+ Aposentadoria Extra;15/12/2069;14/12/2026;7,14;7,26;537,65;520,10;520,10'
  ].join('\n');

  const q = MQ.parseTesouroRenda2055FromCsv(csv);
  assert.ok(q);
  assert.equal(q.dataBase, '14/12/2026');
  assert.equal(q.taxa, 7.16);
  assert.equal(q.pu, 378.89);
});

test('Tesouro Renda+ 2055: buscarTesouroRenda2055 cai para data/quotes.json se r.jina.ai falhar e ignora fallback legado 466,07/6,50', async () => {
  const chamadas = [];
  const MQ = carregarMarketQuotes({
    SyncEngine: { getConfig: () => ({ cloudUrl: 'https://script.google.com/macros/s/FAKE/exec', cloudToken: '' }) },
    fetch: async (url) => {
      chamadas.push(String(url));
      if (String(url).includes('r.jina.ai')) {
        return { ok: false, status: 503, text: async () => '' };
      }
      if (String(url).includes('quotes.json')) {
        return {
          ok: true,
          json: async () => ({
            geradoEm: '2026-12-15T19:42:00Z',
            tesouroRenda2055: { pu: 380.35, taxa: 7.15, fonte: 'Tesouro Direto (GitHub Actions)', aoVivo: true }
          })
        };
      }
      return { ok: true, json: async () => ({ success: true, data: { pu: 466.07, taxa: 6.50 } }) };
    }
  });

  const q = await MQ.buscarTesouroRenda2055(true);
  assert.ok(q);
  assert.equal(q.pu, 380.35);
  assert.equal(q.taxa, 7.15);
  assert.ok(chamadas.some((u) => u.includes('r.jina.ai')), 'Deve tentar consulta ao vivo primeiro');
  assert.ok(chamadas.some((u) => u.includes('quotes.json')), 'Deve cair para quotes.json como plano B');

  // Se r.jina.ai e quotes.json falharem e o Apps Script antigo devolver 466.07/6.50, deve rejeitar (retornar null)
  const MQFallbackLegado = carregarMarketQuotes({
    SyncEngine: { getConfig: () => ({ cloudUrl: 'https://script.google.com/macros/s/FAKE/exec', cloudToken: '' }) },
    fetch: async (url) => {
      if (String(url).includes('script.google.com')) {
        return { ok: true, json: async () => ({ success: true, data: { pu: 466.07, taxa: 6.50 } }) };
      }
      return { ok: false, status: 500, text: async () => '', json: async () => ({}) };
    }
  });
  const qLegado = await MQFallbackLegado.buscarTesouroRenda2055(true);
  assert.equal(qLegado, null, 'Fallback legado 466,07 / 6,50 do Apps Script antigo não deve ser aceito como cotação real');
});

test('HTML: input #sim2055TaxaReal aceita duas casas decimais (step="0.01")', () => {
  const html = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf8');
  assert.match(html, /step="0\.01"\s+id="sim2055TaxaReal"/, '#sim2055TaxaReal precisa de step="0.01" para aceitar 7.15');
  assert.ok(html.includes('id="sim2055PrazoLabel"'), 'Modal deve exibir o prazo restante dinâmico (#sim2055PrazoLabel)');
  assert.ok(html.includes('id="sim2055ResultadoHeader"'), 'Cabeçalho de resultado deve atualizar com o prazo restante (#sim2055ResultadoHeader)');
});

test('Tesouro Renda+ 2055: calcula tempo restante dinâmico até 15/01/2055 e reduz meses conforme o tempo passa', () => {
  const MQ = carregarMarketQuotes();

  const dez2026 = MQ.calcularPrazoTesouro2055(new Date(2026, 11, 15)); // 15/12/2026
  assert.equal(dez2026.mesesAcumulacao, 337);
  assert.equal(dez2026.labelAcumulacao, '28 anos e 1 mês');
  assert.equal(dez2026.labelCurta, '28a 1m');
  assert.equal(dez2026.mesesAteVencimento, 577);

  const jan2027 = MQ.calcularPrazoTesouro2055(new Date(2027, 0, 10)); // 10/01/2027
  assert.equal(jan2027.mesesAcumulacao, 336);
  assert.equal(jan2027.labelAcumulacao, '28 anos');

  const jun2030 = MQ.calcularPrazoTesouro2055(new Date(2030, 5, 16)); // 16/06/2030 (após dia 15)
  assert.equal(jun2030.mesesAcumulacao, 294);
});

test('Tesouro Renda+ 2055: aporte mensal e total de títulos consideram o tempo restante real (menos prazo = aporte maior)', () => {
  const MQ = carregarMarketQuotes();
  const params = { taxaReal: 7.15, saldoAtual: 1318.89, puTitulo: 380.35 };

  const em2026 = MQ.calcularAporteTesouro2055(6519.11, params, new Date(2026, 11, 15));
  const em2031 = MQ.calcularAporteTesouro2055(6519.11, params, new Date(2031, 11, 15));

  assert.equal(em2026.prazo.mesesAcumulacao, 337);
  assert.ok(em2026.aporteMensal > 900 && em2026.aporteMensal < 960, `Esperado ~R$ 927/mês em dez/2026, obtido ${em2026.aporteMensal}`);
  assert.ok(em2031.aporteMensal > em2026.aporteMensal, 'Com 5 anos a menos até 2055, o aporte mensal necessário deve ser maior');
  // Títulos acumulados na conversão considera PU capitalizado até 2055 (~365 títulos, e não ~2.540 dividindo pelo PU de hoje)
  assert.ok(em2026.totalTitulosAcumulados > 330 && em2026.totalTitulosAcumulados < 410, `Esperado ~365 títulos, obtido ${em2026.totalTitulosAcumulados}`);
});

test('Monitor B3: ignora ações zeradas ou liquidadas (mesmo mantendo PM antigo) e não recria CSNA3/MGLU3 fantasmas', () => {
  const MQ = carregarMarketQuotes();
  const carteira = [
    { id: 'acoes_csna', ativo: 'CSNA3 (Cia Siderúrgica Nacional)', quantidade: 0, precoMedio: 5.0, valorAtual: 0 },
    { id: 'acoes_mglu', ativo: 'MGLU3 (Magazine Luiza)', quantidade: 137, precoMedio: 5.82, valorAtual: 0, status: 'Liquidado em Dezembro/2026' },
    { id: 'renda_2055', ativo: 'Tesouro Renda+ 2055', valorAtual: 1318.89 }
  ];

  assert.equal(MQ.posicaoAtiva(carteira[0]), false, 'Ação com quantidade=0 e valorAtual=0 não é ativa');
  assert.equal(MQ.posicaoAtiva(carteira[1]), false, 'Ação liquidada com valorAtual=0 não é ativa');
  assert.deepEqual(MQ.tickersDaCarteira(carteira), [], 'Carteira sem ações ativas deve retornar lista vazia');

  const comAtiva = [...carteira, { id: 'inv_itsa', ativo: 'ITSA4 (Itaúsa)', quantidade: 100, precoMedio: 10.2, valorAtual: 1050 }];
  assert.deepEqual(MQ.tickersDaCarteira(comAtiva), ['ITSA4'], 'Ação ativa nova deve aparecer normalmente');

  const appJs = fs.readFileSync(path.join(rootDir, 'js', 'app.js'), 'utf8');
  const start = appJs.indexOf('function renderStockCards(');
  const end = appJs.indexOf('function renderInvestCharts(', start);
  const fnCode = appJs.slice(start, end);
  assert.ok(!fnCode.includes('acoes_csna') && !fnCode.includes('acoes_mglu'), 'renderStockCards não deve conter fallback fantasma de CSNA3/MGLU3');
  assert.ok(fnCode.includes("monitorBox.style.display = 'none'"), 'Monitor B3 deve ocultar o painel quando não houver ações ativas');
});

test('Tesouro Renda+ 2055: modo por títulos fixos/mês calcula títulos constantes e curva crescente de aporte', () => {
  const MQ = carregarMarketQuotes();
  const calc = MQ.calcularAporteTesouro2055(11479.11, { taxaReal: 7.15, saldoAtual: 1559.44, puTitulo: 380.35 }, new Date(2026, 11, 15));

  // Total ~643.4 títulos, já tem ~4.1, faltam ~639.3 em 337 meses => ~1.90 títulos/mês
  assert.ok(calc.titulosFixosPorMes > 1.85 && calc.titulosFixosPorMes < 1.95, `Esperado ~1,90 título/mês, obtido ${calc.titulosFixosPorMes}`);
  assert.ok(Math.abs((calc.titulosFixosPorMes * calc.prazo.mesesAcumulacao + calc.titulosJaAcumulados) - calc.totalTitulosAcumulados) < 0.01);
  assert.ok(calc.aporteHojePorTitulos < calc.aporteMensal, 'Aporte inicial por títulos fixos deve começar menor que o aporte fixo em R$');
  assert.ok(calc.aporteEm5AnosPorTitulos > calc.aporteHojePorTitulos && calc.aporteEm10AnosPorTitulos > calc.aporteEm5AnosPorTitulos);

  const html = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf8');
  assert.ok(html.includes('id="btnSimModoTitulos"') && html.includes('id="btnSimModoValor"'), 'Simulador deve oferecer alternância entre modo por títulos e por valor fixo');
});
