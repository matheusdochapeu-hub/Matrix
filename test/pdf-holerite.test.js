import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function carregarPdfReader(extraWindow = {}) {
  const codigo = fs.readFileSync(path.join(rootDir, 'js', 'pdf-reader.js'), 'utf8');
  const sandbox = {
    console,
    Date,
    Math,
    parseFloat,
    parseInt,
    String,
    Number,
    Object,
    Array,
    RegExp,
    Error,
    Promise,
    URL,
    window: { location: { href: 'https://matheusdochapeu-hub.github.io/Matrix/' }, ...extraWindow }
  };
  vm.createContext(sandbox);
  vm.runInContext(`${codigo}\n;globalThis.__mod = PdfHoleriteReader;`, sandbox, { filename: 'pdf-reader.js' });
  return { reader: sandbox.__mod, window: sandbox.window };
}

test('PDF.js: biblioteca local e worker existem e são carregados antes de pdf-reader.js', () => {
  assert.ok(fs.existsSync(path.join(rootDir, 'js', 'vendor', 'pdf.min.js')), 'js/vendor/pdf.min.js deve existir');
  assert.ok(fs.existsSync(path.join(rootDir, 'js', 'vendor', 'pdf.worker.min.js')), 'js/vendor/pdf.worker.min.js deve existir');

  const html = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf8');
  const idxVendor = html.indexOf('js/vendor/pdf.min.js');
  const idxReader = html.indexOf('js/pdf-reader.js');
  assert.ok(idxVendor >= 0, 'index.html deve carregar js/vendor/pdf.min.js');
  assert.ok(idxVendor < idxReader, 'js/vendor/pdf.min.js deve ser carregado antes de js/pdf-reader.js');
});

test('Holerite USP: extrai competência, rubricas, FGTS e líquido corretamente', () => {
  const { reader } = carregarPdfReader();
  const textoMarteweb = `
    UNIVERSIDADE DE SÃO PAULO - Marteweb
    Demonstrativo de Pagamento de Novembro/2026
    220 Vencimento 30,00 6.264,04
    709 Auxílio-Saúde USP 759,01
    339 Vale Refeição 89,70
    197 Sindicato Trabalhadores da USP 62,64
    113 INSS 712,18
    108 Imposto de Renda 370,34
    Total de Vantagens: 7.023,05
    Total de Descontos: 1.234,86
    Líquido: 5.788,19
    F.G.T.S.: 501,12
  `;
  const parsed = reader.parseUspText(textoMarteweb);
  assert.equal(parsed.mesNome, 'Novembro');
  assert.equal(parsed.ano, 2026);
  assert.equal(parsed.vencimentoBruto, 6264.04);
  assert.equal(parsed.auxilioSaude, 759.01);
  assert.equal(parsed.descontoVr, 89.7);
  assert.equal(parsed.sindicato, 62.64);
  assert.equal(parsed.inss, 712.18);
  assert.equal(parsed.irrf, 370.34);
  assert.equal(parsed.fgts, 501.12);
  assert.equal(parsed.liquido, 5788.19);
});

test('Holerite USP: extractTextFromPdfData configura workerSrc e cai para disableWorker se worker falhar', async () => {
  const chamadas = [];
  const fakePdfLib = {
    GlobalWorkerOptions: { workerSrc: '' },
    getDocument(opts) {
      chamadas.push(opts);
      if (!opts.disableWorker) {
        return { promise: Promise.reject(new Error('worker blocked')) };
      }
      return {
        promise: Promise.resolve({
          numPages: 1,
          getPage: async () => ({
            getTextContent: async () => ({
              items: [{ str: 'UNIVERSIDADE DE SÃO PAULO' }, { str: 'Demonstrativo de Pagamento de Dezembro/2026' }, { str: 'Líquido: 5.788,19' }]
            })
          })
        })
      };
    }
  };

  const { reader } = carregarPdfReader({ pdfjsLib: fakePdfLib });
  const buf = new Uint8Array([37, 80, 68, 70]).buffer;
  const txt = await reader.extractTextFromPdfData(buf);
  assert.ok(fakePdfLib.GlobalWorkerOptions.workerSrc.includes('pdf.worker.min.js'));
  assert.equal(chamadas.length, 2, 'deve tentar com worker e fazer fallback para disableWorker: true');
  assert.equal(chamadas[1].disableWorker, true);
  assert.match(txt, /Dezembro\/2026/);
});

test('Holerite app.js: salvarHoleriteManual declara isMpsp e protege 13º Salário', () => {
  const appSrc = fs.readFileSync(path.join(rootDir, 'js', 'app.js'), 'utf8');
  const start = appSrc.indexOf('function salvarHoleriteManual()');
  assert.ok(start > 0, 'salvarHoleriteManual deve existir em js/app.js');
  const snippet = appSrc.slice(start, start + 3500);
  assert.match(snippet, /const\s+isMpsp\s*=/, 'isMpsp deve estar declarado em salvarHoleriteManual');
  assert.match(snippet, /13\[ºo°\]\?\|d\[ée\]cimo/i, 'busca de salário deve ignorar 13º Salário');
});
