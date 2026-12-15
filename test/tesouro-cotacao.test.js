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
});
