/**
 * MATRIX FINANCE - PDF HOLERITE PARSER & MANUAL ENTRY ENGINE
 * Processamento client-side de demonstrativos da USP (Marteweb) e MPSP
 * com extração inteligente de rubricas, conferência e lançamento no fluxo de caixa.
 */

const PdfHoleriteReader = (function () {
  const MONTHS = [
    'Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho',
    'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'
  ];

  function normalizeMonthName(raw) {
    if (!raw) return '';
    const clean = String(raw)
      .trim()
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');
    const found = MONTHS.find(m =>
      m.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '') === clean
    );
    return found || (raw.charAt(0).toUpperCase() + raw.slice(1).toLowerCase());
  }

  function toFloat(valStr) {
    if (!valStr) return 0;
    return parseFloat(String(valStr).replace(/\./g, '').replace(',', '.').trim()) || 0;
  }

  // Extrai o valor monetário PT-BR (ex: 6.264,04) mesmo quando há coluna de referência/dias antes
  function extractRubricaValue(text, regex) {
    const m = text.match(regex);
    if (!m) return 0;
    const raw = m[2] || m[1];
    return toFloat(raw);
  }

  // Regex e extratores para formato USP Marteweb
  function parseUspText(fullText) {
    const text = String(fullText || '').replace(/\s+/g, ' ');
    const now = new Date();
    const result = {
      tipo: 'USP',
      orgao: 'Universidade de São Paulo (USP)',
      competencia: '',
      ano: now.getFullYear(),
      mesNome: '',
      vencimentoBruto: 0,
      auxilioSaude: 0,
      descontoVr: 0,
      sindicato: 0,
      inss: 0,
      irrf: 0,
      fgts: 0,
      totalVantagens: 0,
      totalDescontos: 0,
      liquido: 0,
      itens: []
    };

    // Competência ex: "Demonstrativo de Pagamento de Novembro/2026" ou "Referência: 11/2026"
    const compMatch = text.match(/Demonstrativo\s+de\s+Pagamento\s+(?:de\s+)?([A-Za-zÀ-ÿ]+)\s*\/\s*(\d{4})/i)
      || text.match(/(?:Compet[êe]ncia|Refer[êe]ncia|M[êe]s\s*\/\s*Ano|Folha)\s*[:\-]?\s*([A-Za-zÀ-ÿ]+)\s*\/\s*(\d{4})/i);
    if (compMatch) {
      result.mesNome = normalizeMonthName(compMatch[1]);
      result.ano = parseInt(compMatch[2], 10);
      result.competencia = `${result.ano}-${result.mesNome}`;
    } else {
      const numCompMatch = text.match(/(?:Compet[êe]ncia|Refer[êe]ncia|M[êe]s\s*\/\s*Ano|Pagamento)\s*[:\-]?\s*(\d{2})\s*\/\s*(20\d{2})/i);
      if (numCompMatch) {
        const mIdx = parseInt(numCompMatch[1], 10) - 1;
        if (mIdx >= 0 && mIdx < 12) {
          result.mesNome = MONTHS[mIdx];
          result.ano = parseInt(numCompMatch[2], 10);
          result.competencia = `${result.ano}-${result.mesNome}`;
        }
      }
    }

    // 220 Vencimento (aceita opcionalmente coluna de quantidade/dias antes do valor)
    const vencVal = extractRubricaValue(text, /\b220\s+Vencimento\b(?:\s+\d{1,3}(?:[,\.]\d{1,2})?)?\s+([\d\.]+,\d{2})/i);
    if (vencVal > 0) {
      result.vencimentoBruto = vencVal;
      result.itens.push({ cod: '220', desc: 'Vencimento', tipo: 'Vencimento', valor: result.vencimentoBruto });
    }

    // 709 Auxílio-Saúde USP
    const auxSaudeVal = extractRubricaValue(text, /\b709\s+Aux[íi]lio[\s\-]+Sa[úu]de(?:\s+USP)?\b(?:\s+\d{1,3}(?:[,\.]\d{1,2})?)?\s+([\d\.]+,\d{2})/i);
    if (auxSaudeVal > 0) {
      result.auxilioSaude = auxSaudeVal;
      result.itens.push({ cod: '709', desc: 'Auxílio-Saúde USP', tipo: 'Vencimento', valor: result.auxilioSaude });
    }

    // 339 Vale Refeição
    const vrVal = extractRubricaValue(text, /\b339\s+Vale\s+Refei[çc][ãa]o\b(?:\s+\d{1,3}(?:[,\.]\d{1,2})?)?\s+([\d\.]+,\d{2})/i);
    if (vrVal > 0) {
      result.descontoVr = vrVal;
      result.itens.push({ cod: '339', desc: 'Vale Refeição (Desconto)', tipo: 'Desconto', valor: result.descontoVr });
    }

    // 197 Sindicato Trabalhadores da USP
    const sindVal = extractRubricaValue(text, /\b197\s+Sindicato[^\d]*?(?:\d{1,3}(?:[,\.]\d{1,2})?\s+)?([\d\.]+,\d{2})/i);
    if (sindVal > 0) {
      result.sindicato = sindVal;
      result.itens.push({ cod: '197', desc: 'Sindicato Sintusp', tipo: 'Desconto', valor: result.sindicato });
    }

    // 113 INSS
    const inssVal = extractRubricaValue(text, /\b113\s+Inss\b(?:\s+\d{1,3}(?:[,\.]\d{1,2})?)?\s+([\d\.]+,\d{2})/i);
    if (inssVal > 0) {
      result.inss = inssVal;
      result.itens.push({ cod: '113', desc: 'INSS', tipo: 'Desconto', valor: result.inss });
    }

    // 108 Imposto de Renda
    const irVal = extractRubricaValue(text, /\b108\s+Imposto\s+de\s+Renda\b(?:\s+\d{1,3}(?:[,\.]\d{1,2})?)?\s+([\d\.]+,\d{2})/i);
    if (irVal > 0) {
      result.irrf = irVal;
      result.itens.push({ cod: '108', desc: 'Imposto de Renda (IRRF)', tipo: 'Desconto', valor: result.irrf });
    }

    // F.G.T.S. (valor depositado)
    const fgtsMatch = text.match(/F\.?G\.?T\.?S\.?(?:\s+do\s+M[êe]s|\s+Depositado)?\s*[:\sR\$]*([\d\.]+,\d{2})/i);
    if (fgtsMatch) {
      result.fgts = toFloat(fgtsMatch[1]);
    }

    // Total de Vantagens e Total de Descontos
    const totVantMatch = text.match(/Total\s+de\s+Vantagens\s*[:\sR\$]*([\d\.]+,\d{2})/i);
    if (totVantMatch) result.totalVantagens = toFloat(totVantMatch[1]);

    const totDescMatch = text.match(/Total\s+de\s+Descontos\s*[:\sR\$]*([\d\.]+,\d{2})/i);
    if (totDescMatch) result.totalDescontos = toFloat(totDescMatch[1]);

    // Líquido (prefere "Valor Líquido" ou "Líquido a Receber" ou último "Líquido")
    const liqMatch = text.match(/(?:Valor\s+)?L[íi]quido(?:\s+a\s+Receber)?\s*[:\sR\$]*([\d\.]+,\d{2})/i);
    if (liqMatch) {
      result.liquido = toFloat(liqMatch[1]);
    } else if (result.totalVantagens && result.totalDescontos) {
      result.liquido = Math.round((result.totalVantagens - result.totalDescontos) * 100) / 100;
    }

    return result;
  }

  // Regex para formato MPSP
  function parseMpspText(fullText) {
    const text = String(fullText || '').replace(/\s+/g, ' ');
    const now = new Date();
    const result = {
      tipo: 'MPSP',
      orgao: 'Ministério Público de São Paulo (MPSP)',
      competencia: '',
      ano: now.getFullYear(),
      mesNome: '',
      vencimentoBruto: 0,
      totalVantagens: 0,
      totalDescontos: 0,
      liquido: 0,
      itens: []
    };

    const compMatch = text.match(/FOLHA\s+NORMAL\s*-\s*(\d{2})\/(\d{4})/i);
    if (compMatch) {
      const monthNum = parseInt(compMatch[1], 10);
      result.ano = parseInt(compMatch[2], 10);
      result.mesNome = MONTHS[monthNum - 1] || '';
      result.competencia = `${result.ano}-${result.mesNome}`;
    }

    const liqMatch = text.match(/L[íi]quido\s+a\s+Receber\s*[:\sR\$]*([\d\.]+,\d{2})/i);
    if (liqMatch) result.liquido = toFloat(liqMatch[1]);

    const totVantMatch = text.match(/Total\s+Vencimentos\s*[:\sR\$]*([\d\.]+,\d{2})/i);
    if (totVantMatch) result.totalVantagens = toFloat(totVantMatch[1]);

    const totDescMatch = text.match(/Total\s+Descontos\s*[:\sR\$]*([\d\.]+,\d{2})/i);
    if (totDescMatch) result.totalDescontos = toFloat(totDescMatch[1]);

    return result;
  }

  function getPdfJsLib() {
    if (typeof window !== 'undefined' && window.pdfjsLib) return window.pdfjsLib;
    if (typeof pdfjsLib !== 'undefined') return pdfjsLib;
    return null;
  }

  function ensureWorkerConfigured(lib) {
    if (!lib || !lib.GlobalWorkerOptions) return;
    if (!lib.GlobalWorkerOptions.workerSrc) {
      try {
        lib.GlobalWorkerOptions.workerSrc = new URL('js/vendor/pdf.worker.min.js', window.location.href).href;
      } catch (e) {
        lib.GlobalWorkerOptions.workerSrc = './js/vendor/pdf.worker.min.js';
      }
    }
  }

  // Leitura usando PDF.js local (offline-first, com fallback sem worker caso o ambiente bloqueie Worker)
  async function extractTextFromPdfData(arrayBuffer) {
    const lib = getPdfJsLib();
    if (!lib) {
      throw new Error('Biblioteca PDF.js não carregada. Atualize a página (Ctrl+F5) ou lance os valores manualmente abaixo.');
    }

    ensureWorkerConfigured(lib);

    let pdf;
    try {
      pdf = await lib.getDocument({ data: arrayBuffer.slice(0) }).promise;
    } catch (workerErr) {
      // Fallback sem Web Worker caso a política do navegador/webview bloqueie o worker local
      pdf = await lib.getDocument({ data: arrayBuffer.slice(0), disableWorker: true }).promise;
    }

    let fullText = '';
    for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
      const page = await pdf.getPage(pageNum);
      const content = await page.getTextContent();
      const strings = content.items.map(item => item.str);
      fullText += strings.join(' ') + '\n';
    }
    return fullText;
  }

  async function processPdfFile(file) {
    const arrayBuffer = await file.arrayBuffer();
    const text = await extractTextFromPdfData(arrayBuffer);

    if (/UNIVERSIDADE\s+DE\s+S[ÃA]O\s+PAULO|Marteweb|\bUSP\b/i.test(text)) {
      return parseUspText(text);
    } else if (/MINIST[ÉE]RIO\s+P[ÚU]BLICO|\bMPSP\b/i.test(text)) {
      return parseMpspText(text);
    } else {
      // Tenta parsing genérico USP
      return parseUspText(text);
    }
  }

  return {
    parseUspText,
    parseMpspText,
    extractTextFromPdfData,
    processPdfFile
  };
})();

if (typeof window !== 'undefined') {
  window.PdfHoleriteReader = PdfHoleriteReader;
}
