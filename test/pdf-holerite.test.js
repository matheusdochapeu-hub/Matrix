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
    isFinite,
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

test('Holerite USP (layout tabular Marteweb): cabeçalhos numa linha e valores na linha seguinte reconhecem líquido exato', () => {
  const { reader } = carregarPdfReader();
  const pdfItems = [
    { str: 'UNIVERSIDADE DE SÃO PAULO - Marteweb', transform: [1, 0, 0, 1, 40, 760], width: 220 },
    { str: 'Demonstrativo de Pagamento de Dezembro/2026', transform: [1, 0, 0, 1, 40, 740], width: 220 },
    { str: '220 Vencimento', transform: [1, 0, 0, 1, 40, 680], width: 120 },
    { str: '6.264,04', transform: [1, 0, 0, 1, 350, 680], width: 50 },
    { str: '709 Auxílio-Saúde USP', transform: [1, 0, 0, 1, 40, 660], width: 140 },
    { str: '759,01', transform: [1, 0, 0, 1, 350, 660], width: 50 },
    // Cabeçalhos do rodapé tabular
    { str: 'Base FGTS', transform: [1, 0, 0, 1, 40, 200], width: 60 },
    { str: 'FGTS do Mês', transform: [1, 0, 0, 1, 130, 200], width: 70 },
    { str: 'Total de Vantagens', transform: [1, 0, 0, 1, 240, 200], width: 90 },
    { str: 'Total de Descontos', transform: [1, 0, 0, 1, 360, 200], width: 90 },
    { str: 'Valor Líquido', transform: [1, 0, 0, 1, 480, 200], width: 70 },
    // Valores na linha imediatamente abaixo
    { str: '6.264,04', transform: [1, 0, 0, 1, 40, 184], width: 55 },
    { str: '501,12', transform: [1, 0, 0, 1, 135, 184], width: 45 },
    { str: '7.023,05', transform: [1, 0, 0, 1, 250, 184], width: 55 },
    { str: '1.232,26', transform: [1, 0, 0, 1, 370, 184], width: 55 },
    { str: '5.790,79', transform: [1, 0, 0, 1, 485, 184], width: 55 }
  ];

  const lines = reader.buildStructuredLines(pdfItems);
  const fullText = lines.map(l => l.text).join('\n');
  const parsed = reader.parseUspText(fullText, lines);

  assert.equal(parsed.mesNome, 'Dezembro');
  assert.equal(parsed.ano, 2026);
  assert.equal(parsed.fgts, 501.12, 'deve capturar FGTS do Mês e não Base FGTS');
  assert.equal(parsed.totalVantagens, 7023.05);
  assert.equal(parsed.totalDescontos, 1232.26);
  assert.equal(parsed.liquido, 5790.79, 'deve reconhecer 5.790,79 na coluna Valor Líquido e não 7.023,05');

  // Mesmo sem structuredLines (texto plano), a validação matemática do trio deve acertar 5.790,79
  const parsedFlat = reader.parseUspText(fullText);
  assert.equal(parsedFlat.liquido, 5790.79);
});

test('Holerite USP: fallback aritmético calcula líquido pelas rubricas se o rótulo Líquido falhar', () => {
  const { reader } = carregarPdfReader();
  const textoSemRotuloLiq = `
    UNIVERSIDADE DE SÃO PAULO
    Referência: 12/2026
    220 Vencimento 6.264,04
    709 Auxílio-Saúde USP 759,01
    339 Vale Refeição 11,05
    197 Sindicato Trabalhadores da USP 62,64
    113 INSS 678,46
    108 Imposto de Renda 480,11
  `;
  const parsed = reader.parseUspText(textoSemRotuloLiq);
  assert.equal(parsed.mesNome, 'Dezembro');
  assert.equal(parsed.liquido, 5790.79);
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
              items: [
                { str: 'UNIVERSIDADE DE SÃO PAULO', transform: [1, 0, 0, 1, 20, 700], width: 150 },
                { str: 'Demonstrativo de Pagamento de Dezembro/2026', transform: [1, 0, 0, 1, 20, 680], width: 180 },
                { str: 'Líquido: 5.790,79', transform: [1, 0, 0, 1, 20, 200], width: 100 }
              ]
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

test('Holerite app.js: salvarHoleriteManual e Receitas & Ganhos mantêm vínculo dinâmico com holerite', () => {
  const appSrc = fs.readFileSync(path.join(rootDir, 'js', 'app.js'), 'utf8');
  assert.match(appSrc, /function\s+getHoleriteMes\s*\(/, 'getHoleriteMes deve existir');
  assert.match(appSrc, /function\s+syncReceitaSalarioComHolerite\s*\(/, 'syncReceitaSalarioComHolerite deve existir');

  const start = appSrc.indexOf('function salvarHoleriteManual()');
  assert.ok(start > 0, 'salvarHoleriteManual deve existir em js/app.js');
  const snippet = appSrc.slice(start, start + 3800);
  assert.match(snippet, /const\s+isMpsp\s*=/, 'isMpsp deve estar declarado em salvarHoleriteManual');
  assert.match(snippet, /isReceitaSalarioMatheus\(r\)/, 'busca de salário deve usar isReceitaSalarioMatheus (protegendo 13º)');
  assert.match(snippet, /holeriteVinculado\s*=\s*true/, 'salário atualizado pelo holerite deve marcar vínculo');
});
