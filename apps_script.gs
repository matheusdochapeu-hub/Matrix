/**
 * ============================================================================
 * MATRIX FINANCE - GOOGLE APPS SCRIPT BACKEND (v2.1.0)
 * ============================================================================
 * Conector de alta confiabilidade para o Google Sheets (Planilha Matrix Finance 360),
 * com travas de concorrência (LockService), suporte a CORS (POST/GET), fallback
 * JSONP nativo, fatiamento automático multi-célula (supera o limite de 50.000
 * caracteres por célula do Google Sheets) e abas estruturadas completas.
 *
 * INSTRUÇÕES DE INSTALAÇÃO / ATUALIZAÇÃO:
 * 1. Abra a planilha "Matrix Finance 360" no Google Sheets:
 *    https://docs.google.com/spreadsheets/d/1imbffaHJJIIZDqFbTwCJS7_TPUJAvRhcBWPtURYoMwU/edit
 * 2. Clique em Extensões > Apps Script.
 * 3. Cole este código completo no editor e salve (Ctrl+S).
 * 4. Em Configurações do projeto > Propriedades do Script, defina MATRIX_TOKEN
 *    com um valor aleatório forte. O código NÃO tem token padrão (falha fechado)
 *    e o token antigo está revogado.
 * 5. No GitHub, cadastre o mesmo valor no secret MATRIX_TOKEN (workflow de cotações).
 * 6. Clique em Implantar > Gerenciar implantações > Editar (ícone de lápis) >
 *    Versão: "Nova versão" > Implantar (ou "Nova implantação" se for a primeira vez).
 * 7. No app, em Backup & Conexões, informe o mesmo token.
 * ============================================================================
 */

// SHA-256 dos tokens já vazados em commits públicos: nunca devem voltar a ser aceitos.
var REVOKED_SECRET_HASHES = ["825a78bca120ef4c6a2e5a88f61cc5c1c9b7c9c60076032704c9027c6bd9cfdf"];
var DEFAULT_SPREADSHEET_ID = "1imbffaHJJIIZDqFbTwCJS7_TPUJAvRhcBWPtURYoMwU"; // Matrix Finance 360
var SHEET_LANCAMENTOS = "Lancamentos";
var SHEET_INVESTIMENTOS = "Investimentos";
var SHEET_HOLERITES = "Holerites";
var SHEET_FINANCIAMENTO = "Financiamento";
var SHEET_SIMULACOES = "Simulacoes";
var SHEET_BACKUP_JSON = "Backup_JSON";
var SHEET_CONFIG = "_Config";

var HEADERS_LANCAMENTOS = ["ID", "Ano", "Mes", "Tipo", "Nome", "Valor", "Pago", "Categoria", "AtualizadoEm"];
var HEADERS_INVESTIMENTOS = ["ID", "Ativo", "Corretora", "Categoria", "ValorAtual", "Status", "AtualizadoEm"];
var HEADERS_HOLERITES = ["Competencia", "Orgao", "Cargo", "Vencimentos", "Descontos", "Liquido", "FGTS", "AtualizadoEm"];

function sha256Hex_(value) {
  try {
    var digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(value), Utilities.Charset.UTF_8);
    var hex = "";
    for (var i = 0; i < digest.length; i++) {
      var b = digest[i] < 0 ? digest[i] + 256 : digest[i];
      var h = b.toString(16);
      hex += (h.length === 1 ? "0" : "") + h;
    }
    return hex;
  } catch (e) { return ""; }
}

function getSecretToken() {
  try {
    var prop = String(PropertiesService.getScriptProperties().getProperty("MATRIX_TOKEN") || "").trim();
    if (!prop) return "";
    var hash = sha256Hex_(prop);
    if (hash && REVOKED_SECRET_HASHES.indexOf(hash) === -1) return prop;
  } catch (e) {}
  return "";
}

function constantTimeEquals_(a, b) {
  var sa = String(a == null ? "" : a);
  var sb = String(b == null ? "" : b);
  var diff = sa.length ^ sb.length;
  var n = Math.max(sa.length, sb.length);
  for (var i = 0; i < n; i++) {
    var ca = i < sa.length ? sa.charCodeAt(i) : 0;
    var cb = i < sb.length ? sb.charCodeAt(i) : 0;
    diff |= ca ^ cb;
  }
  return diff === 0;
}

function isAuthorized(e) {
  var secret = getSecretToken();
  if (!secret) return false;
  var token = (e && e.parameter && e.parameter.token) || "";
  if (!token && e && e.postData && e.postData.contents) {
    try {
      var body = JSON.parse(e.postData.contents);
      token = body.token || "";
    } catch (err) {}
  }
  return constantTimeEquals_(token, secret);
}

function getTargetSpreadsheet(e) {
  try {
    var active = SpreadsheetApp.getActiveSpreadsheet();
    if (active) return active;
  } catch (err) {}
  var customId = (e && e.parameter && e.parameter.sheetId) || DEFAULT_SPREADSHEET_ID;
  return SpreadsheetApp.openById(customId);
}

function jsonResponse(data, e) {
  var jsonStr = JSON.stringify(data);
  var callback = e && e.parameter && e.parameter.callback;
  if (callback) {
    var cleanCb = String(callback).replace(/[^a-zA-Z0-9_$.]/g, "");
    return ContentService.createTextOutput(cleanCb + "(" + jsonStr + ");")
      .setMimeType(ContentService.MimeType.JAVASCRIPT);
  }
  return ContentService.createTextOutput(jsonStr)
    .setMimeType(ContentService.MimeType.JSON);
}

function ensureSheetWithHeaders(ss, sheetName, headers) {
  var sheet = ss.getSheetByName(sheetName);
  if (!sheet) {
    sheet = ss.insertSheet(sheetName);
    sheet.appendRow(headers);
    sheet.setFrozenRows(1);
    sheet.getRange(1, 1, 1, headers.length).setFontWeight("bold").setBackground("#0f1713").setFontColor("#00ff66");
  }
  return sheet;
}

/**
 * Cotações de ações da B3 (v129).
 * Busca no Yahoo Finance (mesmo provedor que o app já usa para o Tesouro) o fechamento do
 * dia anterior e o preço atual. Roda no servidor porque o Yahoo não libera CORS para o
 * navegador — a URL /exec do Apps Script devolve Access-Control-Allow-Origin: *.
 */
function roundQuote2(v) {
  var n = Number(v);
  if (!isFinite(n)) return null;
  return Math.round(n * 100) / 100;
}

function fetchStockQuote(ticker) {
  var t = String(ticker || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!t) return { ticker: ticker, ok: false, error: "ticker inválido" };

  var cache = null;
  try { cache = CacheService.getScriptCache(); } catch (e) {}
  var cacheKey = "quote_" + t;
  if (cache) {
    try {
      var hit = cache.get(cacheKey);
      if (hit) return JSON.parse(hit);
    } catch (e) {}
  }

  var url = "https://query1.finance.yahoo.com/v8/finance/chart/" + encodeURIComponent(t + ".SA") +
    "?range=1mo&interval=1d&includePrePost=false";
  var out = { ticker: t, ok: false, error: "sem cotação" };
  try {
    var res = UrlFetchApp.fetch(url, {
      muteHttpExceptions: true,
      followRedirects: true,
      headers: { "User-Agent": "Mozilla/5.0" }
    });
    if (res.getResponseCode() === 200) {
      var json = JSON.parse(res.getContentText());
      var result = json && json.chart && json.chart.result && json.chart.result[0];
      if (result) {
        var meta = result.meta || {};
        var ts = result.timestamp || [];
        var closes = (result.indicators && result.indicators.quote && result.indicators.quote[0] && result.indicators.quote[0].close) || [];
        var hoje = Utilities.formatDate(new Date(), "America/Sao_Paulo", "yyyy-MM-dd");
        var fechamento = null, fechamentoData = null;
        for (var i = ts.length - 1; i >= 0; i--) {
          if (closes[i] === null || closes[i] === undefined) continue;
          var dia = Utilities.formatDate(new Date(ts[i] * 1000), "America/Sao_Paulo", "yyyy-MM-dd");
          if (dia < hoje) { fechamento = closes[i]; fechamentoData = dia; break; }
        }
        if (fechamento === null) {
          fechamento = meta.chartPreviousClose != null ? meta.chartPreviousClose : meta.previousClose;
        }
        var atual = (typeof meta.regularMarketPrice === "number")
          ? meta.regularMarketPrice
          : (closes.length ? closes[closes.length - 1] : fechamento);
        var atualEm = meta.regularMarketTime
          ? new Date(meta.regularMarketTime * 1000).toISOString()
          : new Date().toISOString();

        out = {
          ticker: t,
          ok: true,
          moeda: meta.currency || "BRL",
          fechamento: roundQuote2(fechamento),
          fechamentoData: fechamentoData,
          atual: roundQuote2(atual),
          atualEm: atualEm,
          fonte: "Yahoo Finance"
        };
      }
    } else {
      out.error = "Yahoo HTTP " + res.getResponseCode();
    }
  } catch (err) {
    out.error = String(err);
  }

  if (cache && out.ok) {
    try { cache.put(cacheKey, JSON.stringify(out), 180); } catch (e) {}
  }
  return out;
}

/** Rode esta função UMA VEZ no editor do Apps Script para autorizar o UrlFetchApp
 *  (escopo https://www.googleapis.com/auth/script.external_request).
 *  Ela não altera nenhuma planilha — só consulta a cotação de CSNA3 no Yahoo e loga o resultado.
 */
function testarCotacoes() {
  var viaSheets = fetchQuotesViaSheets(["CSNA3", "MGLU3"]);
  Logger.log("GOOGLEFINANCE: " + JSON.stringify(viaSheets));
  var viaYahoo = fetchStockQuote("CSNA3");
  Logger.log("Yahoo/UrlFetchApp: " + JSON.stringify(viaYahoo));
  return viaSheets;
}

/**
 * Cotações SEM UrlFetchApp (v132).
 * O escopo script.external_request pode não estar autorizado na conta; o GOOGLEFINANCE
 * é uma função da própria planilha e funciona só com o escopo de spreadsheets.
 * Escreve as fórmulas numa aba técnica e lê o valor calculado.
 */
function diaUtilAnteriorISO() {
  var agora = new Date();
  for (var i = 1; i <= 12; i++) {
    var cand = new Date(agora.getTime() - i * 86400000);
    var dow = cand.getDay();
    if (dow === 0 || dow === 6) continue;
    return Utilities.formatDate(cand, "America/Sao_Paulo", "yyyy-MM-dd");
  }
  return Utilities.formatDate(agora, "America/Sao_Paulo", "yyyy-MM-dd");
}

function fetchQuotesViaSheets(tickers, tentativasEspera) {
  var espera = (typeof tentativasEspera === "number") ? tentativasEspera : 4;
  var lista = (tickers || []).map(function (t) { return String(t).toUpperCase(); });
  var out = lista.map(function (t) { return { ticker: t, ok: false, error: "sem cotação" }; });
  var ss = null;
  try { ss = getTargetSpreadsheet({}); } catch (e) { ss = null; }
  if (!ss) {
    for (var x = 0; x < out.length; x++) out[x].error = "planilha indisponível";
    return out;
  }

  var NOME = "_CotacoesMatrix";
  var sh = ss.getSheetByName(NOME);
  if (!sh) sh = ss.insertSheet(NOME);

  // A planilha pode usar vírgula ou ponto e vírgula como separador de argumentos.
  // Em vez de adivinhar, escrevemos as duas versões em colunas diferentes e lemos a que funcionar.
  var COL_PRECO_VIRG = 2, COL_FECH_VIRG = 3, COL_PRECO_PONTOVIRG = 4, COL_FECH_PONTOVIRG = 5;

  try {
    var precisoEscrever = true;
    if (sh.getLastRow() >= lista.length && lista.length > 0) {
      var atuais = sh.getRange(1, 1, lista.length, 1).getValues();
      precisoEscrever = atuais.some(function (row, i) { return String(row[0]).toUpperCase() !== lista[i]; });
    }

    if (precisoEscrever) {
      sh.clearContents();
      for (var i = 0; i < lista.length; i++) {
        var r = i + 1;
        var t = lista[i];
        sh.getRange(r, 1).setValue(t);
        sh.getRange(r, COL_PRECO_VIRG).setFormula('=GOOGLEFINANCE("BVMF:' + t + '","price")');
        sh.getRange(r, COL_FECH_VIRG).setFormula('=GOOGLEFINANCE("BVMF:' + t + '","closeyest")');
        sh.getRange(r, COL_PRECO_PONTOVIRG).setFormula('=GOOGLEFINANCE("BVMF:' + t + '";"price")');
        sh.getRange(r, COL_FECH_PONTOVIRG).setFormula('=GOOGLEFINANCE("BVMF:' + t + '";"closeyest")');
      }
      SpreadsheetApp.flush();
    }

    if (espera <= 0) return out; // chamada de aquecimento: só grava as fórmulas

    var valores = null;
    for (var tent = 0; tent < espera; tent++) {
      valores = sh.getRange(1, 1, lista.length, 5).getValues();
      var todosOk = true;
      for (var j = 0; j < lista.length; j++) {
        if (!(typeof valores[j][1] === "number") && !(typeof valores[j][3] === "number")) { todosOk = false; break; }
      }
      if (todosOk) break;
      Utilities.sleep(1500);
      SpreadsheetApp.flush();
    }

    var dataFech = diaUtilAnteriorISO();
    var agoraIso = new Date().toISOString();
    for (var k = 0; k < lista.length; k++) {
      var row = valores[k];
      var preco = (typeof row[1] === "number" && row[1] > 0) ? row[1]
        : ((typeof row[3] === "number" && row[3] > 0) ? row[3] : null);
      var fech = (typeof row[2] === "number" && row[2] > 0) ? row[2]
        : ((typeof row[4] === "number" && row[4] > 0) ? row[4] : null);
      if (preco) {
        out[k] = {
          ticker: lista[k],
          ok: true,
          moeda: "BRL",
          fechamento: roundQuote2(fech || preco),
          fechamentoData: dataFech,
          atual: roundQuote2(preco),
          atualEm: agoraIso,
          fonte: "Google Finance (Sheets)"
        };
      } else {
        out[k] = {
          ticker: lista[k],
          ok: false,
          pendente: true,
          error: "GOOGLEFINANCE sem preço para " + lista[k] +
            " (leitura: " + JSON.stringify([row[1], row[3]]) + ")"
        };
      }
    }
  } catch (e) {
    for (var m = 0; m < out.length; m++) out[m] = { ticker: lista[m], ok: false, error: String(e) };
  }
  return out;
}

function fetchStockQuotes(tickers) {
  var lista = String(tickers || "CSNA3,MGLU3").split(",")
    .map(function (s) { return String(s).trim().toUpperCase(); })
    .filter(function (s) { return s.length > 0; })
    .slice(0, 12);
  return lista.map(fetchStockQuote);
}

function doGet(e) {
  try {
    if (!isAuthorized(e)) {
      return jsonResponse({ success: false, error: "Acesso não autorizado (token inválido)" }, e);
    }

    var action = (e && e.parameter && e.parameter.action) || "get_state";
    var ss = getTargetSpreadsheet(e);

    if (action === "ping") {
      return jsonResponse({
        success: true,
        ping: "pong",
        title: ss.getName(),
        spreadsheetId: ss.getId(),
        timestamp: new Date().toISOString()
      }, e);
    }

    if (action === "quotes_debug" || action === "cotacoes_debug") {
      var ssDbg = getTargetSpreadsheet(e);
      var shDbg = ssDbg.getSheetByName("_CotacoesMatrix");
      var linhas = [], formulas = [];
      if (shDbg && shDbg.getLastRow() > 0) {
        linhas = shDbg.getRange(1, 1, shDbg.getLastRow(), 5).getDisplayValues();
        formulas = shDbg.getRange(1, 2, shDbg.getLastRow(), 1).getFormulas();
      }
      return jsonResponse({
        success: true,
        aba: "_CotacoesMatrix",
        existe: !!shDbg,
        linhas: linhas,
        formulas: formulas,
        locale: ssDbg.getSpreadsheetLocale(),
        agora: new Date().toISOString()
      }, e);
    }

    if (action === "quotes" || action === "cotacoes") {
      var alvo = (e && e.parameter && (e.parameter.symbols || e.parameter.tickers)) || "CSNA3,MGLU3";
      var listaAlvo = String(alvo).split(",")
        .map(function (s) { return String(s).trim().toUpperCase(); })
        .filter(function (s) { return s.length > 0; })
        .slice(0, 12);

      // 1º: GOOGLEFINANCE (não exige script.external_request)
      var quotes = fetchQuotesViaSheets(listaAlvo);

      // 2º: para quem ficou sem preço, tenta o Yahoo (se a conta já autorizou UrlFetchApp)
      var faltando = quotes.filter(function (q) { return !q.ok; }).map(function (q) { return q.ticker; });
      if (faltando.length) {
        var viaYahoo = fetchStockQuotes(faltando.join(","));
        quotes = quotes.map(function (q) {
          if (q.ok) return q;
          var alt = viaYahoo.filter(function (y) { return y.ticker === q.ticker && y.ok; })[0];
          return alt || q;
        });
      }

      var pendente = quotes.some(function (q) { return q && q.pendente; });
      return jsonResponse({
        success: true,
        pendente: pendente,
        data: quotes,
        timestamp: new Date().toISOString()
      }, e);
    }

    if (action === "get_tesouro_2055" || action === "tesouro_2055") {
      var quote = fetchTesouroRenda2055();
      return jsonResponse({
        success: !!quote,
        data: quote,
        error: quote ? null : "Cotação do Tesouro Direto indisponível no momento",
        timestamp: new Date().toISOString()
      }, e);
    }

    if (action === "get_state" || action === "restore" || action === "getData") {
      // v134: deixa o GOOGLEFINANCE calculando em segundo plano (sem esperar), para o
      // botão "Cotação atual" já encontrar o valor pronto na primeira consulta do dia.
      try { fetchQuotesViaSheets(["CSNA3", "MGLU3"], 0); } catch (e) {}

      var sheetRaw = ss.getSheetByName(SHEET_BACKUP_JSON);
      if (!sheetRaw || sheetRaw.getLastRow() < 2) {
        return jsonResponse({
          success: true,
          title: ss.getName(),
          data: null,
          message: "Nenhum backup encontrado nesta planilha."
        }, e);
      }

      var lastCol = Math.max(5, sheetRaw.getLastColumn());
      var rowVals = sheetRaw.getRange(2, 1, 1, lastCol).getValues()[0];
      var updated = rowVals[0];
      var jsonStr = rowVals.slice(1).filter(function (c) {
        return c !== null && c !== undefined && String(c) !== "";
      }).join("");
      // v141: leitura tolerante. O Backup_JSON grava o estado fatiado em colunas; quando o
      // tamanho do estado diminui (ou uma gravação é interrompida), pode sobrar um bloco antigo
      // depois do JSON válido e o JSON.parse explodia — a planilha inteira virava ilegível e o
      // app parava de restaurar (foi o "Unexpected non-whitespace character after JSON").
      // Aqui ficamos com o MAIOR prefixo que fecha um JSON completo e sinalizamos reparo.
      var parsed = null;
      var reparado = false;
      if (jsonStr) {
        try {
          parsed = JSON.parse(jsonStr);
        } catch (parseErr) {
          var fim = -1;
          for (var corte = jsonStr.length - 1; corte > 1; corte--) {
            if (jsonStr.charAt(corte) !== "}") continue;
            try {
              parsed = JSON.parse(jsonStr.slice(0, corte + 1));
              fim = corte + 1;
              break;
            } catch (e2) { /* tenta um corte anterior */ }
          }
          if (!parsed) throw parseErr;
          reparado = true;
        }
      }

      // Integração Soberana com a aba Lançamentos:
      // Se o usuário adicionou ou editou linhas diretamente na aba Lançamentos da planilha,
      // essas alterações são incorporadas dinamicamente ao estado retornado.
      if (parsed && parsed.anos && ss.getSheetByName(SHEET_LANCAMENTOS)) {
        try {
          var sheetLanc = ss.getSheetByName(SHEET_LANCAMENTOS);
          var lr = sheetLanc.getLastRow();
          if (lr >= 2) {
            var lc = Math.max(9, sheetLanc.getLastColumn());
            var lancRows = sheetLanc.getRange(2, 1, lr - 1, lc).getValues();
            lancRows.forEach(function (r) {
              var rId = String(r[0] || "");
              var rAno = String(r[1] || "");
              var rMes = String(r[2] || "");
              var rTipo = String(r[3] || "").toLowerCase();
              var rNome = String(r[4] || "").trim();
              var rValor = parseFloat(r[5]) || 0;
              var rPago = String(r[6] || "").toUpperCase() === "SIM";
              var rCat = String(r[7] || "").trim();

              if (!rAno || !rMes || !rNome) return;
              if (!parsed.anos[rAno]) parsed.anos[rAno] = {};
              if (!parsed.anos[rAno][rMes]) parsed.anos[rAno][rMes] = { fixos: [], outros: [], receitas: [], diarios: [], totais: {} };

              var listKey = "outros";
              if (rTipo.indexOf("rec") >= 0) listKey = "receitas";
              else if (rTipo.indexOf("fix") >= 0) listKey = "fixos";
              else if (rTipo.indexOf("di") >= 0) listKey = "diarios";

              if (!Array.isArray(parsed.anos[rAno][rMes][listKey])) {
                parsed.anos[rAno][rMes][listKey] = [];
              }
              var targetList = parsed.anos[rAno][rMes][listKey];
              var existing = targetList.find(function (it) {
                return (rId && it.id === rId) || (it.nome && it.nome.trim().toLowerCase() === rNome.toLowerCase());
              });
              if (existing) {
                existing.valor = rValor;
                existing.pago = rPago;
                if (rCat) existing.categoria = rCat;
              } else {
                targetList.push({
                  id: rId || (listKey.slice(0, 3) + "_" + Date.now() + "_" + Math.floor(Math.random() * 1000)),
                  nome: rNome,
                  valor: rValor,
                  categoria: rCat || (listKey === "diarios" ? "Alimentação & Lanches" : "Outros"),
                  pago: rPago
                });
              }
            });
          }
        } catch (mergeErr) {
          // Em caso de formatação atípica na planilha, preserva parsed original do Backup_JSON
        }
      }

      return jsonResponse({
        success: true,
        title: ss.getName(),
        timestamp: updated,
        data: parsed,
        state: parsed,
        reparado: reparado,
        message: reparado
          ? "Dados recuperados com sucesso (backup tinha sobra de bloco antigo e foi lido até o último JSON válido)."
          : "Dados recuperados com sucesso da nuvem."
      }, e);
    }

    return jsonResponse({ success: false, error: "Ação inválida: " + action }, e);
  } catch (err) {
    return jsonResponse({ success: false, error: err.toString() }, e);
  }
}

function doPost(e) {
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(30000); // Trava de concorrência por até 30s
  } catch (lockErr) {
    return jsonResponse({
      success: false,
      error: "Servidor ocupado. Tente novamente em alguns segundos."
    }, e);
  }

  try {
    if (!isAuthorized(e)) {
      return jsonResponse({ success: false, error: "Acesso não autorizado (token inválido)" }, e);
    }

    var body = (e && e.postData && e.postData.contents) ? JSON.parse(e.postData.contents) : {};
    var action = body.action || (e && e.parameter && e.parameter.action) || "sync_all";
    var ss = getTargetSpreadsheet(e);

    if (action === "ping") {
      return jsonResponse({
        success: true,
        ping: "pong",
        title: ss.getName(),
        spreadsheetId: ss.getId(),
        timestamp: new Date().toISOString()
      }, e);
    }

    var state = body.state || body.data;
    if ((action === "sync_all" || action === "backup" || action === "save") && state) {
      var nowIso = new Date().toISOString();

      // 1. Gravar Snapshot JSON fatiado em blocos de 45.000 caracteres (evita limite de 50.000 chars/célula do Google Sheets)
      var sheetRaw = ensureSheetWithHeaders(ss, SHEET_BACKUP_JSON, ["Timestamp", "Payload_JSON", "Payload_Parte_2", "Payload_Parte_3", "Payload_Parte_4"]);
      var fullJson = JSON.stringify(state);
      var chunkSize = 45000;
      var chunks = [];
      for (var offset = 0; offset < fullJson.length; offset += chunkSize) {
        chunks.push(fullJson.slice(offset, offset + chunkSize));
      }
      if (chunks.length === 0) chunks.push("{}");
      // v141: grava SEMPRE as 5 colunas do cabeçalho (Timestamp + 4 partes). Antes o número de
      // células variava com o tamanho do estado e uma sobra de bloco antigo podia ficar numa
      // coluna não limpa — o JSON concatenado virava inválido e a nuvem parava de ser lida.
      var HEADER_COLS = 5;
      var rowPayload = [nowIso].concat(chunks);
      while (rowPayload.length < HEADER_COLS) rowPayload.push("");
      var clearCols = Math.max(HEADER_COLS, rowPayload.length, sheetRaw.getLastColumn(), 2);
      sheetRaw.getRange(2, 1, 1, clearCols).clearContent();
      sheetRaw.getRange(2, 1, 1, rowPayload.length).setValues([rowPayload]);

      // 2. Gravar Lançamentos tabulados (Ano / Mês) - Otimizado (sem recriar formatação a cada sync)
      if (state.anos) {
        var sheetLanc = ensureSheetWithHeaders(ss, SHEET_LANCAMENTOS, HEADERS_LANCAMENTOS);
        var lrLanc = sheetLanc.getLastRow();
        if (lrLanc >= 2) {
          sheetLanc.getRange(2, 1, lrLanc - 1, HEADERS_LANCAMENTOS.length).clearContent();
        }

        var rowsLanc = [];
        for (var ano in state.anos) {
          for (var mes in state.anos[ano]) {
            var mData = state.anos[ano][mes];
            if (!mData) continue;
            if (mData.receitas && Array.isArray(mData.receitas)) {
              mData.receitas.forEach(function (r) {
                rowsLanc.push([r.id || "", ano, mes, "Receita", r.nome || "", r.valor || 0, r.pago ? "SIM" : "NÃO", r.categoria || "Salário / Proventos", nowIso]);
              });
            }
            if (mData.fixos && Array.isArray(mData.fixos)) {
              mData.fixos.forEach(function (f) {
                rowsLanc.push([f.id || "", ano, mes, "Fixo", f.nome || "", f.valor || 0, f.pago ? "SIM" : "NÃO", f.categoria || "Geral", nowIso]);
              });
            }
            if (mData.outros && Array.isArray(mData.outros)) {
              mData.outros.forEach(function (o) {
                rowsLanc.push([o.id || "", ano, mes, "Variável", o.nome || "", o.valor || 0, o.pago ? "SIM" : "NÃO", o.categoria || "Variável", nowIso]);
              });
            }
            if (mData.diarios && Array.isArray(mData.diarios)) {
              mData.diarios.forEach(function (d) {
                rowsLanc.push([d.id || "", ano, mes, "Diário", d.nome || "", d.valor || 0, d.pago !== false ? "SIM" : "NÃO", d.categoria || "Alimentação & Lanches", nowIso]);
              });
            }
          }
        }
        if (rowsLanc.length > 0) {
          sheetLanc.getRange(2, 1, rowsLanc.length, HEADERS_LANCAMENTOS.length).setValues(rowsLanc);
        }
      }

      // 3. Gravar Investimentos tabulados - Otimizado
      if (state.investimentos && Array.isArray(state.investimentos)) {
        var sheetInv = ensureSheetWithHeaders(ss, SHEET_INVESTIMENTOS, HEADERS_INVESTIMENTOS);
        var lrInv = sheetInv.getLastRow();
        if (lrInv >= 2) {
          sheetInv.getRange(2, 1, lrInv - 1, HEADERS_INVESTIMENTOS.length).clearContent();
        }

        var rowsInv = state.investimentos.map(function (inv) {
          return [inv.id || "", inv.ativo || "", inv.corretora || "", inv.categoria || "", inv.valorAtual || 0, inv.status || "", nowIso];
        });
        if (rowsInv.length > 0) {
          sheetInv.getRange(2, 1, rowsInv.length, HEADERS_INVESTIMENTOS.length).setValues(rowsInv);
        }
      }

      // 4. Gravar Holerites tabulados - Otimizado
      if (state.holerites && Array.isArray(state.holerites)) {
        var sheetHol = ensureSheetWithHeaders(ss, SHEET_HOLERITES, HEADERS_HOLERITES);
        var lrHol = sheetHol.getLastRow();
        if (lrHol >= 2) {
          sheetHol.getRange(2, 1, lrHol - 1, HEADERS_HOLERITES.length).clearContent();
        }

        var rowsHol = state.holerites.map(function (h) {
          return [h.periodo || "", h.orgao || "", h.cargo || "", h.vencimentos || 0, h.descontos || 0, h.liquido || 0, h.fgts || 0, nowIso];
        });
        if (rowsHol.length > 0) {
          sheetHol.getRange(2, 1, rowsHol.length, HEADERS_HOLERITES.length).setValues(rowsHol);
        }
      }

      return jsonResponse({
        success: true,
        title: ss.getName(),
        timestamp: nowIso,
        chunks: chunks.length,
        message: "Sincronização realizada com sucesso absoluto."
      }, e);
    }

    return jsonResponse({ success: false, error: "Payload inválido para sync" }, e);

  } catch (err) {
    return jsonResponse({ success: false, error: err.toString() }, e);
  } finally {
    lock.releaseLock();
  }
}

function fetchTesouroRenda2055() {
  function parseBr_(s) {
    return parseFloat(String(s || "").replace(/R\$/gi, "").replace(/\s+/g, "").replace(/\./g, "").replace(",", "."));
  }
  try {
    var url = "https://r.jina.ai/https://www.tesourodireto.com.br/titulos/precos-e-taxas.htm";
    var res = UrlFetchApp.fetch(url, { muteHttpExceptions: true, followRedirects: true, headers: { Accept: "text/plain" } });
    if (res.getResponseCode() === 200) {
      var lines = res.getContentText().split(/\r?\n/);
      for (var i = 0; i < lines.length; i++) {
        var line = lines[i];
        if (/renda\+/i.test(line) && (/\b2055\b/.test(line) || line.indexOf("15/12/2074") !== -1)) {
          var taxaMatch = line.match(/IPCA\s*\+\s*([0-9]{1,2}[,\.][0-9]{2})\s*%/i) || line.match(/([0-9]{1,2},[0-9]{2})\s*%/);
          var vals = [];
          var reVal = /R\$\s*([0-9]{1,3}(?:\.[0-9]{3})*,[0-9]{2}|[0-9]+,[0-9]{2})/gi;
          var m;
          while ((m = reVal.exec(line)) !== null) {
            var v = parseBr_(m[1]);
            if (!isNaN(v) && v > 0) vals.push(v);
          }
          if (taxaMatch && vals.length > 0) {
            var pu = vals.length >= 2 ? Math.max.apply(null, vals) : vals[0];
            var taxa = parseBr_(taxaMatch[1]);
            if (pu >= 50 && taxa > 0) {
              return { pu: pu, taxa: taxa, fonte: "Tesouro Direto (ao vivo)", aoVivo: true, atualizadoEm: new Date().toISOString() };
            }
          }
        }
      }
    }
  } catch (err) {
    Logger.log("Erro ao buscar cotação Tesouro ao vivo: " + err);
  }
  return null;
}
