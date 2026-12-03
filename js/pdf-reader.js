/**
 * MATRIX FINANCE - PDF HOLERITE PARSER & MANUAL ENTRY ENGINE (v2.0)
 * Processamento client-side de demonstrativos da USP (Marteweb) e MPSP
 * com extração geométrica por linhas/colunas (PDF.js), validação matemática
 * (Vantagens - Descontos = Líquido) e lançamento automático no fluxo de caixa.
 */

const PdfHoleriteReader = (function () {
  const MONTHS = [
    'Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho',
    'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'
  ];

  const MONEY_RE = /(?:\d{1,3}(?:\.\d{3})+|\d+),\d{2}/g;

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

  function round2(n) {
    return Math.round((Number(n) || 0) * 100) / 100;
  }

  function extractMoneyValues(str) {
    const matches = String(str || '').match(MONEY_RE) || [];
    return matches.map(toFloat).filter(v => isFinite(v) && v >= 0);
  }

  // Agrupa itens de texto do PDF.js em linhas visuais ordenadas por (y desc, x asc)
  function buildStructuredLines(items) {
    const raw = (items || [])
      .filter(it => it && typeof it.str === 'string' && it.str.trim() !== '')
      .map(it => {
        const tr = Array.isArray(it.transform) ? it.transform : [1, 0, 0, 1, 0, 0];
        return {
          str: it.str.trim(),
          x: Number(tr[4]) || 0,
          y: Number(tr[5]) || 0,
          w: Number(it.width) || (it.str.trim().length * 5)
        };
      });

    raw.sort((a, b) => {
      if (Math.abs(b.y - a.y) > 4) return b.y - a.y;
      return a.x - b.x;
    });

    const lines = [];
    for (const it of raw) {
      let line = lines.find(l => Math.abs(l.y - it.y) <= 4);
      if (!line) {
        line = { y: it.y, items: [] };
        lines.push(line);
      }
      line.items.push(it);
    }

    lines.forEach(line => {
      line.items.sort((a, b) => a.x - b.x);
      line.text = line.items.map(i => i.str).join(' ');
    });

    return lines;
  }

  // Procura um valor monetário associado a um rótulo:
  // 1) Na mesma linha à direita do rótulo (quando não há outros rótulos de coluna antes)
  // 2) Nas próximas 1 ou 2 linhas abaixo, alinhado pela coluna X (layout tabular Marteweb USP)
  function findValueNearLabel(lines, labelRegex, opts = {}) {
    if (!Array.isArray(lines) || lines.length === 0) return 0;
    const maxColDist = opts.maxColDist || 120;

    for (let li = lines.length - 1; li >= 0; li--) {
      const line = lines[li];
      if (!labelRegex.test(line.text)) continue;

      // Localiza TODOS os itens (ou blocos contíguos) que correspondem ao rótulo nesta linha
      const matchedLabels = [];
      for (const it of line.items) {
        if (labelRegex.test(it.str) && !(opts.excludeRegex && opts.excludeRegex.test(it.str))) {
          matchedLabels.push(it);
        }
      }
      if (matchedLabels.length === 0) {
        for (let a = 0; a < line.items.length; a++) {
          let combined = '';
          for (let b = a; b < Math.min(line.items.length, a + 5); b++) {
            combined = combined ? `${combined} ${line.items[b].str}` : line.items[b].str;
            if (labelRegex.test(combined) && !(opts.excludeRegex && opts.excludeRegex.test(combined))) {
              const first = line.items[a];
              const last = line.items[b];
              matchedLabels.push({
                str: combined,
                x: first.x,
                y: first.y,
                w: Math.max(first.w, (last.x + last.w) - first.x)
              });
              break;
            }
          }
        }
      }

      for (const labelItem of matchedLabels) {
        const labelCenter = labelItem.x + labelItem.w / 2;

        // 1. Verifica na mesma linha à direita do rótulo (se houver valor direto na mesma linha)
        const sameLineMoney = line.items
          .filter(it => it.x > labelItem.x + 2 && new RegExp(`^R?\\$?\\s*(?:\\d{1,3}(?:\\.\\d{3})+|\\d+),\\d{2}$`).test(it.str))
          .sort((a, b) => a.x - b.x);
        if (sameLineMoney.length > 0 && !opts.preferBelow) {
          const cand = sameLineMoney[0];
          const val = toFloat(cand.str.replace(/[^\d,\.]/g, ''));
          if (val > 0 && (!opts.maxVal || val <= opts.maxVal)) {
            return val;
          }
        }

        // 2. Verifica na linha seguinte (e até 2 linhas abaixo) alinhado na mesma coluna X
        for (let delta = 1; delta <= 2; delta++) {
          const nextLine = lines[li + delta];
          if (!nextLine) break;
          const moneyItems = nextLine.items
            .map(it => {
              const vals = extractMoneyValues(it.str);
              if (!vals.length) return null;
              const center = it.x + it.w / 2;
              return {
                val: vals[vals.length - 1],
                dist: Math.abs(center - labelCenter),
                xDist: Math.abs(it.x - labelItem.x)
              };
            })
            .filter(Boolean)
            .sort((a, b) => Math.min(a.dist, a.xDist) - Math.min(b.dist, b.xDist));

          if (moneyItems.length > 0 && Math.min(moneyItems[0].dist, moneyItems[0].xDist) <= maxColDist) {
            const val = moneyItems[0].val;
            if (val > 0 && (!opts.maxVal || val <= opts.maxVal)) {
              return val;
            }
          }
        }
      }
    }
    return 0;
  }

  // Encontra o trio matemático (Vantagens, Descontos, Líquido) onde Vantagens - Descontos = Líquido
  function findSummaryTriple(values) {
    if (!Array.isArray(values) || values.length < 3) return null;
    // Percorre do fim para o começo (o resumo sempre fica no rodapé do holerite)
    for (let i = values.length - 3; i >= 0; i--) {
      const a = values[i];
      const b = values[i + 1];
      const c = values[i + 2];
      if (a > 0 && b >= 0 && c > 0 && a >= c && Math.abs((a - b) - c) <= 0.05) {
        return { totalVantagens: round2(a), totalDescontos: round2(b), liquido: round2(c) };
      }
    }
    // Também verifica ordem alternativa: Descontos, Vantagens, Líquido
    for (let i = values.length - 3; i >= 0; i--) {
      const a = values[i];
      const b = values[i + 1];
      const c = values[i + 2];
      if (b > a && a >= 0 && c > 0 && Math.abs((b - a) - c) <= 0.05) {
        return { totalVantagens: round2(b), totalDescontos: round2(a), liquido: round2(c) };
      }
    }
    return null;
  }

  // Extrai o valor monetário PT-BR (ex: 6.264,04) mesmo quando há coluna de referência/dias antes
  function extractRubricaValue(text, regex) {
    const m = text.match(regex);
    if (!m) return 0;
    const raw = m[2] || m[1];
    return toFloat(raw);
  }

  // Regex e extratores para formato USP Marteweb
  function parseUspText(fullText, structuredLines = null) {
    const rawText = String(fullText || '');
    const text = rawText.replace(/\s+/g, ' ');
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
      consignado: 0,
      fgts: 0,
      totalVantagens: 0,
      totalDescontos: 0,
      liquido: 0,
      itens: []
    };

    // Competência ex: "Demonstrativo de Pagamento de Novembro/2026" ou "Referência: 11/2026"
    const compMatch = text.match(/Demonstrativo\s+de\s+Pagamento\s+(?:de\s+)?([A-Za-zÀ-ÿ]+)\s*\/\s*(\d{4})/i)
      || text.match(/(?:Compet[êe]ncia|Refer[êe]ncia|M[êe]s\s*\/\s*Ano|Folha(?:\s+Normal)?)\s*[:\-]?\s*([A-Za-zÀ-ÿ]+)\s*\/\s*(\d{4})/i)
      || text.match(/\b(Janeiro|Fevereiro|Mar[çc]o|Abril|Maio|Junho|Julho|Agosto|Setembro|Outubro|Novembro|Dezembro)\s*(?:\/|de)\s*(20\d{2})\b/i);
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

    // 220 Vencimento (aceita opcionalmente coluna de quantidade/dias/referência antes do valor)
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

    // Empréstimo Consignado em folha (quando existir)
    const consigVal = extractRubricaValue(text, /\b\d{2,4}\s+(?:Empr[ée]stimo\s+)?Consignado[^\d]*?(?:\d{1,3}(?:[,\.]\d{1,2})?\s+)?([\d\.]+,\d{2})/i);
    if (consigVal > 0) {
      result.consignado = consigVal;
      result.itens.push({ cod: 'CONS', desc: 'Empréstimo Consignado', tipo: 'Desconto', valor: result.consignado });
    }

    // 1. Extração geométrica por colunas (quando temos as coordenadas do PDF.js)
    if (Array.isArray(structuredLines) && structuredLines.length > 0) {
      const colVant = findValueNearLabel(structuredLines, /Total\s+(?:de\s+)?(?:Vantagens|Vencimentos|Proventos)/i);
      const colDesc = findValueNearLabel(structuredLines, /Total\s+(?:de\s+)?Descontos/i);
      const colLiq = findValueNearLabel(structuredLines, /(?:Valor\s+|Total\s+|Sal[áa]rio\s+|Vlr\.?\s+)?L[íi]q(?:uido|\.?)(?:\s+a\s+Receber)?/i);
      const colFgts = findValueNearLabel(structuredLines, /(?:Valor\s+(?:do\s+)?)?F\.?G\.?T\.?S\.?(?:\s+do\s+M[êe]s|\s+Depositado)?\b/i, { maxVal: 2500, excludeRegex: /\bBase\b/i });

      if (colVant > 0) result.totalVantagens = colVant;
      if (colDesc > 0) result.totalDescontos = colDesc;
      if (colLiq > 0) result.liquido = colLiq;
      if (colFgts > 0) result.fgts = colFgts;
    }

    // 2. Bloco tabular clássico no texto corrido:
    //    "Total de Vantagens  Total de Descontos  Líquido  7.023,05  1.232,26  5.790,79"
    const tripleBlockMatch = text.match(/Total\s+(?:de\s+)?(?:Vantagens|Vencimentos|Proventos)[\s\S]{0,80}?Total\s+(?:de\s+)?Descontos[\s\S]{0,80}?L[íi]q(?:uido|\.?)(?:\s+a\s+Receber)?[\s:=\->R\$]*([\d\.]+,\d{2})\s+R?\$?\s*([\d\.]+,\d{2})\s+R?\$?\s*([\d\.]+,\d{2})/i);
    if (tripleBlockMatch) {
      const v1 = toFloat(tripleBlockMatch[1]);
      const v2 = toFloat(tripleBlockMatch[2]);
      const v3 = toFloat(tripleBlockMatch[3]);
      if (v1 > 0 && v3 > 0 && Math.abs((v1 - v2) - v3) <= 0.05) {
        result.totalVantagens = v1;
        result.totalDescontos = v2;
        result.liquido = v3;
      }
    }

    // 3. Fallback por regex linha a linha (quando rótulo e valor ficam na mesma linha)
    if (!result.totalVantagens) {
      const totVantMatch = rawText.match(/Total\s+(?:de\s+)?(?:Vantagens|Vencimentos|Proventos)[ \t:=\->R\$]*([\d\.]+,\d{2})/i);
      if (totVantMatch) result.totalVantagens = toFloat(totVantMatch[1]);
    }

    if (!result.totalDescontos) {
      const totDescMatch = rawText.match(/Total\s+(?:de\s+)?Descontos[ \t:=\->R\$]*([\d\.]+,\d{2})/i);
      if (totDescMatch) result.totalDescontos = toFloat(totDescMatch[1]);
    }

    if (!result.fgts) {
      const fgtsMatch = rawText.match(/(?:Valor\s+(?:do\s+)?)?F\.?G\.?T\.?S\.?(?:\s+do\s+M[êe]s|\s+Depositado)?[ \t:=\->R\$]*([\d\.]+,\d{2})/i);
      if (fgtsMatch) {
        const fgtsCand = toFloat(fgtsMatch[1]);
        // Evita capturar Base de Cálculo FGTS (ex: 6.264,04) se houver outro valor de FGTS (~8%)
        if (fgtsCand > 0 && (!result.vencimentoBruto || fgtsCand < result.vencimentoBruto * 0.35)) {
          result.fgts = fgtsCand;
        }
      }
    }

    if (!result.liquido) {
      const liqSameLine = rawText.match(/(?:Valor\s+|Total\s+|Sal[áa]rio\s+|Vlr\.?\s+)?L[íi]q(?:uido|\.?)(?:\s+a\s+Receber)?[ \t:=\->R\$]*([\d\.]+,\d{2})/i);
      if (liqSameLine) {
        const cand = toFloat(liqSameLine[1]);
        // Só aceita se não for idêntico ao Total de Vantagens quando há descontos
        if (cand > 0 && !(result.totalVantagens > 0 && result.totalDescontos > 0 && Math.abs(cand - result.totalVantagens) < 0.05)) {
          result.liquido = cand;
        }
      }
    }

    // 4. Validação matemática no rodapé: procura 3 valores consecutivos (Vantagens - Descontos = Líquido)
    if (!result.liquido || (result.totalVantagens > 0 && result.totalDescontos > 0 && Math.abs((result.totalVantagens - result.totalDescontos) - result.liquido) > 0.05)) {
      const footerSlice = rawText.slice(Math.floor(rawText.length * 0.4));
      const triple = findSummaryTriple(extractMoneyValues(footerSlice));
      if (triple) {
        result.totalVantagens = triple.totalVantagens;
        result.totalDescontos = triple.totalDescontos;
        result.liquido = triple.liquido;
      }
    }

    // 5. Fallback aritmético garantido:
    //    (a) Total de Vantagens - Total de Descontos
    //    (b) Soma das rubricas extraídas (Vencimento + Auxílio-Saúde - Descontos)
    if (!result.liquido && result.totalVantagens > 0 && result.totalDescontos >= 0) {
      result.liquido = round2(Math.max(0, result.totalVantagens - result.totalDescontos));
    }
    if (!result.liquido && result.vencimentoBruto > 0) {
      const somaVant = result.vencimentoBruto + result.auxilioSaude;
      const somaDesc = result.inss + result.irrf + result.sindicato + result.descontoVr + result.consignado;
      if (somaVant > 0) {
        result.totalVantagens = result.totalVantagens || round2(somaVant);
        result.totalDescontos = result.totalDescontos || round2(somaDesc);
        result.liquido = round2(Math.max(0, somaVant - somaDesc));
      }
    }

    // Guarda final: nunca devolver Líquido igual ao Bruto/Vantagens se há descontos conhecidos
    if (result.totalVantagens > 0 && result.totalDescontos > 0 && Math.abs(result.liquido - result.totalVantagens) < 0.05) {
      result.liquido = round2(Math.max(0, result.totalVantagens - result.totalDescontos));
    }

    return result;
  }

  // Regex para formato MPSP
  function parseMpspText(fullText, structuredLines = null) {
    const rawText = String(fullText || '');
    const text = rawText.replace(/\s+/g, ' ');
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

    if (Array.isArray(structuredLines) && structuredLines.length > 0) {
      const colLiq = findValueNearLabel(structuredLines, /L[íi]quido\s+a\s+Receber/i);
      const colVant = findValueNearLabel(structuredLines, /Total\s+Vencimentos/i);
      const colDesc = findValueNearLabel(structuredLines, /Total\s+Descontos/i);
      if (colLiq > 0) result.liquido = colLiq;
      if (colVant > 0) result.totalVantagens = colVant;
      if (colDesc > 0) result.totalDescontos = colDesc;
    }

    if (!result.liquido) {
      const liqMatch = rawText.match(/L[íi]quido\s+a\s+Receber[ \t:=\->R\$]*([\d\.]+,\d{2})/i);
      if (liqMatch) result.liquido = toFloat(liqMatch[1]);
    }
    if (!result.totalVantagens) {
      const totVantMatch = rawText.match(/Total\s+Vencimentos[ \t:=\->R\$]*([\d\.]+,\d{2})/i);
      if (totVantMatch) result.totalVantagens = toFloat(totVantMatch[1]);
    }
    if (!result.totalDescontos) {
      const totDescMatch = rawText.match(/Total\s+Descontos[ \t:=\->R\$]*([\d\.]+,\d{2})/i);
      if (totDescMatch) result.totalDescontos = toFloat(totDescMatch[1]);
    }
    if (!result.liquido && result.totalVantagens > 0 && result.totalDescontos >= 0) {
      result.liquido = round2(Math.max(0, result.totalVantagens - result.totalDescontos));
    }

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

  // Extrai texto ordenado por linhas visuais + linhas estruturadas com coordenadas (x, y)
  async function extractStructuredFromPdfData(arrayBuffer) {
    const lib = getPdfJsLib();
    if (!lib) {
      throw new Error('Biblioteca PDF.js não carregada. Atualize a página (Ctrl+F5) ou lance os valores manualmente abaixo.');
    }

    ensureWorkerConfigured(lib);

    let pdf;
    try {
      pdf = await lib.getDocument({ data: arrayBuffer.slice(0) }).promise;
    } catch (workerErr) {
      pdf = await lib.getDocument({ data: arrayBuffer.slice(0), disableWorker: true }).promise;
    }

    let allLines = [];
    let fullText = '';
    for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
      const page = await pdf.getPage(pageNum);
      const content = await page.getTextContent();
      const pageLines = buildStructuredLines(content.items || []);
      if (pageLines.length > 0) {
        allLines = allLines.concat(pageLines);
        fullText += pageLines.map(l => l.text).join('\n') + '\n';
      } else {
        const strings = (content.items || []).map(item => item.str);
        fullText += strings.join(' ') + '\n';
      }
    }
    return { text: fullText, lines: allLines };
  }

  async function extractTextFromPdfData(arrayBuffer) {
    const { text } = await extractStructuredFromPdfData(arrayBuffer);
    return text;
  }

  async function processPdfFile(file) {
    const arrayBuffer = await file.arrayBuffer();
    const { text, lines } = await extractStructuredFromPdfData(arrayBuffer);

    if (/UNIVERSIDADE\s+DE\s+S[ÃA]O\s+PAULO|Marteweb|\bUSP\b/i.test(text)) {
      return parseUspText(text, lines);
    } else if (/MINIST[ÉE]RIO\s+P[ÚU]BLICO|\bMPSP\b/i.test(text)) {
      return parseMpspText(text, lines);
    } else {
      return parseUspText(text, lines);
    }
  }

  return {
    parseUspText,
    parseMpspText,
    buildStructuredLines,
    extractStructuredFromPdfData,
    extractTextFromPdfData,
    processPdfFile
  };
})();

if (typeof window !== 'undefined') {
  window.PdfHoleriteReader = PdfHoleriteReader;
}
