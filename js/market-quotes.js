/**
 * MATRIX FINANCE - MARKET QUOTES (v129)
 * Cotações de ações da B3 para a aba Investimentos.
 *
 * - Fechamento do dia anterior: puxado automaticamente ao abrir a aba (uma vez por dia/sessão).
 * - Cotação do momento: botão "Cotação atual" — busca o preço intradiário.
 *
 * A busca roda no Google Apps Script (`action=quotes`), porque o Yahoo Finance não libera
 * CORS para o navegador. O Apps Script devolve `Access-Control-Allow-Origin: *`.
 * Se a planilha ainda não tiver a ação publicada, o módulo devolve uma mensagem clara.
 */
const MarketQuotes = (function () {
  const CACHE_KEY = 'matrix_market_quotes_v1';
  const CACHE_TTL_MS = 12 * 60 * 1000; // 12 min para não bater no endpoint a cada render
  const AUTO_INTERVALO_MS = 10 * 60 * 1000;

  let emAndamento = false;
  let ultimoAutoMs = 0;
  let ultimoErro = '';
  // v136: quando o Apps Script falha (sem permissão/planilha sem calcular), não insistimos
  // a cada clique — vamos direto para o data/quotes.json por alguns minutos.
  let gasIndisponivelAte = 0;
  // v154: quando o usuário pede "Cotação atual", o auto-sync (fechamento) não pode sobrescrever
  // o preço do momento nos 10 minutos seguintes.
  let ultimoManualAtualMs = 0;

  // ---------------------------------------------------------------- utilidades
  function tickerDe(item) {
    if (!item) return null;
    if (item.ticker) {
      const t = String(item.ticker).toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (t) return t;
    }
    // "CSNA3 (Cia Siderúrgica Nacional)" -> "CSNA3"
    const m = String(item.ativo || '').toUpperCase().match(/\b([A-Z]{4}\d{1,2})\b/);
    return m ? m[1] : null;
  }

  function posicaoAtiva(item) {
    if (!item || typeof item !== 'object') return false;
    if (/liquidado|encerrado|zerado/i.test(String(item.status || ''))) return false;
    const val = parseFloat(item.valorAtual);
    if (isFinite(val) && val <= 0) return false;
    if (item.quantidade !== undefined && item.quantidade !== null && item.quantidade !== '') {
      const qtd = parseFloat(item.quantidade);
      if (isFinite(qtd) && qtd <= 0) return false;
    }
    const qtd = parseFloat(item.quantidade) || 0;
    return (isFinite(val) && val > 0) || qtd > 0;
  }

  function tickersDaCarteira(invList) {
    const set = new Set();
    (invList || []).forEach(it => {
      if (!posicaoAtiva(it)) return;
      const t = tickerDe(it);
      if (t) set.add(t);
    });
    return Array.from(set);
  }

  function hojeISO() {
    const d = new Date();
    const off = d.getTimezoneOffset() * 60000;
    return new Date(d.getTime() - off).toISOString().slice(0, 10);
  }

  function formatarDataCurta(iso) {
    if (!iso) return '';
    const p = String(iso).slice(0, 10).split('-');
    return p.length === 3 ? `${p[2]}/${p[1]}` : iso;
  }

  function formatarHoraCurta(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  }

  // ---------------------------------------------------------------- cache local
  function lerCache() {
    try {
      const raw = localStorage.getItem(CACHE_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch (e) {
      return {};
    }
  }

  function gravarCache(cache) {
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify(cache));
    } catch (e) {}
  }

  function registrarNoCache(quotes) {
    const cache = lerCache();
    const agora = Date.now();
    (quotes || []).forEach(q => {
      if (!q || !q.ok || !q.ticker) return;
      cache[q.ticker] = {
        fechamento: q.fechamento,
        fechamentoData: q.fechamentoData,
        atual: q.atual,
        atualEm: q.atualEm,
        moeda: q.moeda,
        fonte: q.fonte,
        ts: agora
      };
    });
    gravarCache(cache);
  }

  // ---------------------------------------------------------------- rede
  function config() {
    return (typeof SyncEngine !== 'undefined' && SyncEngine.getConfig) ? SyncEngine.getConfig() : null;
  }

  async function buscarQuotes(tickers) {
    if (!tickers || !tickers.length) return { ok: true, data: [] };
    const cfg = config();
    if (!cfg || !cfg.cloudUrl) {
      return { ok: false, error: 'Backup do Matrix não configurado (Backup & Conexões).' };
    }

    const params = {
      action: 'quotes',
      symbols: tickers.join(','),
      token: cfg.cloudToken || ''
    };

    if (Date.now() < gasIndisponivelAte) {
      return { ok: false, error: 'Apps Script temporariamente indisponível para cotações.', pulado: true };
    }

    let json = null;
    let erroFetch = '';
    try {
      const qs = new URLSearchParams(Object.assign({}, params, { _: String(Date.now()) }));
      const controller = (typeof AbortController !== 'undefined') ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), 9000) : null;
      const resp = await fetch(`${cfg.cloudUrl}?${qs.toString()}`, controller
        ? { method: 'GET', cache: 'no-store', signal: controller.signal }
        : { method: 'GET', cache: 'no-store' });
      if (timer) clearTimeout(timer);
      if (resp.ok) {
        json = await resp.json();
      } else {
        erroFetch = `HTTP ${resp.status}`;
      }
    } catch (e) {
      erroFetch = String((e && e.message) || e);
    }

    if (!json) {
      gasIndisponivelAte = Date.now() + 10 * 60 * 1000;
      ultimoErro = erroFetch || 'Falha ao consultar as cotações';
      return { ok: false, error: ultimoErro };
    }

    // A planilha pode ainda estar calculando o GOOGLEFINANCE.
    if (json && json.pendente) {
      gasIndisponivelAte = Date.now() + 5 * 60 * 1000;
      return { ok: false, pendente: true, data: json.data || [] };
    }

    if (json.success === false) {
      const msg = String(json.error || '');
      // A versão publicada do Apps Script ainda não conhece a ação "quotes".
      if (/a[cç][aã]o inv[aá]lida|unknown action/i.test(msg)) {
        ultimoErro = 'O Apps Script publicado ainda não tem a ação de cotações. Reimplante o script do Matrix (Implantar → Gerenciar implantações → Editar → Versão: Nova versão → Implantar) e tente de novo.';
        return { ok: false, error: ultimoErro, precisaReimplantar: true };
      }
      ultimoErro = msg || 'O Apps Script recusou a consulta de cotações.';
      return { ok: false, error: ultimoErro };
    }

    const data = Array.isArray(json.data) ? json.data : null;
    if (data && data.length) {
      const oks = data.filter(q => q && q.ok);
      if (!oks.length) {
        const primeiro = data.map(q => (q && q.error) || '').filter(Boolean)[0] || '';
        ultimoErro = mapearErroProvedor(primeiro);
        return { ok: false, error: ultimoErro, precisaAutorizar: /UrlFetchApp|external_request/i.test(primeiro) };
      }
    }

    if (!data) {
      // Planilha publicada ainda sem a ação "quotes": devolve o estado, não as cotações.
      ultimoErro = 'O Apps Script publicado ainda não tem a ação de cotações. Reimplante o script do Matrix (Implantar → Gerenciar implantações → Nova versão).';
      return { ok: false, error: ultimoErro, precisaReimplantar: true };
    }

    ultimoErro = '';
    gasIndisponivelAte = 0;
    registrarNoCache(data);
    return { ok: true, data };
  }

  function mapearErroProvedor(msg) {
    const bruto = String(msg || '');
    if (/UrlFetchApp|external_request|permiss[ãa]o para chamar/i.test(bruto)) {
      return 'O script do Matrix ainda não está autorizado a acessar serviços externos (UrlFetchApp).\n\n' +
        'No editor do Apps Script: rode a função testarCotacoes uma vez e aceite a permissão; ' +
        'depois Implantar → Gerenciar implantações → Editar → Versão: "Nova versão" → Implantar.';
    }
    if (/HTTP 429|Too Many Requests|rate limit/i.test(bruto)) {
      return 'O Yahoo Finance limitou as consultas (HTTP 429). Tente de novo em alguns minutos.';
    }
    if (/HTTP 4\d\d|HTTP 5\d\d/i.test(bruto)) {
      return 'O provedor de cotações respondeu com erro: ' + bruto + '. Tente de novo em alguns minutos.';
    }
    return bruto ? 'Não foi possível obter as cotações: ' + bruto : 'Nenhuma cotação foi retornada.';
  }

  // v153: cotação AO VIVO, no momento do clique. O Yahoo não libera CORS; o r.jina.ai
  // faz a ponte e devolve o JSON do endpoint `spark` (vários tickers numa única chamada).
  let cacheVivo = { ts: 0, data: null, tickers: '' };

  function diaAnteriorUtilISO() {
    const d = new Date();
    for (let i = 1; i <= 10; i++) {
      const c = new Date(d.getTime() - i * 86400000);
      const dow = c.getDay();
      if (dow === 0 || dow === 6) continue;
      return c.toISOString().slice(0, 10);
    }
    return new Date(d.getTime() - 86400000).toISOString().slice(0, 10);
  }

  const r2 = (v) => (v == null || !isFinite(v)) ? null : Math.round(Number(v) * 100) / 100;

  async function buscarQuotesAoVivo(tickers) {
    if (!tickers || !tickers.length) return null;
    const chave = tickers.join(',');
    if (cacheVivo.data && cacheVivo.tickers === chave && (Date.now() - cacheVivo.ts) < 60000) {
      return { ok: true, data: cacheVivo.data, aoVivo: true, cache: true };
    }

    const symbols = tickers.map(t => `${t}.SA`).join(',');
    const alvo = `https://query1.finance.yahoo.com/v7/finance/spark?symbols=${encodeURIComponent(symbols)}&range=1d&interval=1m`;
    let json = null;
    try {
      const res = await fetch('https://r.jina.ai/' + alvo, {
        headers: { Accept: 'application/json' },
        cache: 'no-store'
      });
      if (res.ok) json = await res.json();
    } catch (e) {
      json = null;
    }
    if (!json) return null;

    let interno = null;
    try {
      interno = typeof json.data?.content === 'string' ? JSON.parse(json.data.content) : json;
    } catch (e) {
      return null;
    }

    const linhas = (interno && interno.spark && interno.spark.result) || [];
    if (!linhas.length) return null;

    const fechData = diaAnteriorUtilISO();
    const agora = new Date().toISOString();
    const data = linhas.map(r => {
      const resp = (r.response && r.response[0]) || {};
      const meta = resp.meta || {};
      const ticker = String(r.symbol || '').replace(/\.SA$/i, '').toUpperCase();
      const atual = meta.regularMarketPrice;
      const fech = meta.chartPreviousClose != null ? meta.chartPreviousClose : meta.previousClose;
      if (atual == null) return { ticker, ok: false, error: 'sem preço' };
      return {
        ticker,
        ok: true,
        moeda: meta.currency || 'BRL',
        fechamento: r2(fech),
        fechamentoData: fechData,
        atual: r2(atual),
        atualEm: agora,
        fonte: 'Yahoo Finance (ao vivo)'
      };
    }).filter(q => q && q.ok);

    if (!data.length) return null;
    cacheVivo = { ts: Date.now(), data, tickers: chave };
    registrarNoCache(data);
    return { ok: true, data, aoVivo: true };
  }

  // Plano B: JSON publicado pelo GitHub Actions.
  // Primário: branch `quotes` (atualizada a cada 10 min no pregão) via raw.githubusercontent.
  // Fallback: data/quotes.json na mesma origem (último retrato commitado no main).
  const RAW_QUOTES_URL = 'https://raw.githubusercontent.com/matheusdochapeu-hub/Matrix/quotes/data/quotes.json';

  async function buscarQuotesDoJson() {
    let rapido = null;
    try {
      const resp = await fetch(RAW_QUOTES_URL + '?_=' + Date.now(), { cache: 'no-store' });
      if (resp.ok) {
        const json = await resp.json();
        const data = Array.isArray(json.quotes) ? json.quotes.filter(q => q && q.ok) : [];
        if (data.length) rapido = { data, geradoEm: json.geradoEm || '' };
      }
    } catch (e) {}

    let local = null;
    try {
      const resp = await fetch('data/quotes.json?_=' + Date.now(), { cache: 'no-store' });
      if (resp.ok) {
        const json = await resp.json();
        const data = Array.isArray(json.quotes) ? json.quotes.filter(q => q && q.ok) : [];
        if (data.length) local = { data, geradoEm: json.geradoEm || '' };
      }
    } catch (e) {}

    const escolhido = (rapido && (!local || Date.parse(rapido.geradoEm || 0) >= Date.parse(local.geradoEm || 0)))
      ? rapido
      : local;
    if (!escolhido) return null;
    registrarNoCache(escolhido.data);
    return { ok: true, data: escolhido.data, geradoEm: escolhido.geradoEm };
  }

  // ---------------------------------------------------------------- aplicação no estado
  function aplicarQuotes(invList, quotes, modo) {
    let mudou = false;
    const porTicker = {};
    (quotes || []).forEach(q => {
      if (q && q.ok && q.ticker) porTicker[q.ticker] = q;
    });

    (invList || []).forEach(item => {
      const t = tickerDe(item);
      if (!t || !porTicker[t]) return;
      const q = porTicker[t];
      const qtd = parseFloat(item.quantidade) || 0;
      const preco = modo === 'atual' ? q.atual : q.fechamento;
      if (!preco || !isFinite(preco)) return;

      item.precoAtual = preco;
      if (qtd > 0) item.valorAtual = Math.round(qtd * preco * 100) / 100;
      item.cotacaoFechamento = q.fechamento;
      item.cotacaoFechamentoData = q.fechamentoData;
      item.cotacaoAtual = q.atual;
      item.cotacaoAtualEm = q.atualEm;
      item.cotacaoModo = modo;
      item.cotacaoFonte = q.fonte || 'Yahoo Finance';
      item.cotacaoAtualizadaEm = new Date().toISOString();
      mudou = true;
    });

    return mudou;
  }

  function precisaSincronizar(invList) {
    const tickers = tickersDaCarteira(invList);
    if (!tickers.length) return false;
    const cache = lerCache();
    const hoje = hojeISO();
    const limite = new Date(Date.now() - 4 * 86400000).toISOString().slice(0, 10);
    return tickers.some(t => {
      const c = cache[t];
      if (!c) return true;
      if (!c.fechamentoData) return true;
      if (c.fechamentoData < limite) return true; // fechamento velho (fim de semana/feriado fica dentro do limite)
      return c.fechamentoData > hoje;
    });
  }

  // ---------------------------------------------------------------- API pública
  async function sincronizar(modo = 'atual') {
    if (emAndamento) return { ok: false, error: 'Consulta já em andamento.' };
    const state = (typeof MatrixDB !== 'undefined') ? MatrixDB.getState() : null;
    if (!state) return { ok: false, error: 'Estado indisponível.' };

    const tickers = tickersDaCarteira(state.investimentos);
    if (!tickers.length) return { ok: true, vazio: true, data: [] };

    emAndamento = true;
    if (modo === 'atual') ultimoManualAtualMs = Date.now();
    atualizarStatus('Consultando cotações…', 'loading');
    try {
      const aplicar = (quotes, motivo) => {
        const mudou = aplicarQuotes(state.investimentos, quotes, modo);
        if (mudou) MatrixDB.saveState(state, motivo, { skipCloudSync: true });
        if (typeof MatrixApp !== 'undefined' && MatrixApp.renderInvestments) MatrixApp.renderInvestments();
        return mudou;
      };

      // 1) AO VIVO (Yahoo via r.jina.ai) — é o "momento" que o botão promete
      const vivo = await buscarQuotesAoVivo(tickers);
      if (vivo && vivo.ok) {
        aplicar(vivo.data, modo === 'atual' ? 'cotacao_ao_vivo' : 'fechamento_ao_vivo');
        const hora = new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
        atualizarStatus(`Cotações ao vivo • ${hora} — ${vivo.data.length}/${tickers.length}.`, 'ok');
        return { ok: true, data: vivo.data, fonte: 'ao-vivo' };
      }

      // 2) JSON do GitHub (fechamento do dia / última atualização do robô)
      const jsonRapido = await buscarQuotesDoJson();
      if (jsonRapido) {
        aplicar(jsonRapido.data, 'cotacao_json_github');
        let idadeTxt = '';
        if (jsonRapido.geradoEm) {
          const ms = Date.now() - Date.parse(jsonRapido.geradoEm);
          if (isFinite(ms) && ms >= 0) {
            const min = Math.round(ms / 60000);
            idadeTxt = min < 1 ? ' (agora)' : ` (há ${min} min)`;
          }
        }
        atualizarStatus(`Cotações via GitHub${idadeTxt} — ${jsonRapido.data.length}/${tickers.length}.`, 'ok');
        return { ok: true, data: jsonRapido.data, fonte: 'github' };
      }

      // 3) Apps Script (só funciona se a permissão UrlFetchApp for aceita)
      const res = await buscarQuotes(tickers);
      if (res && res.ok && res.data) {
        aplicar(res.data, modo === 'atual' ? 'cotacao_gas' : 'fechamento_gas');
        atualizarStatus(`Cotações atualizadas (${res.data.filter(q => q && q.ok).length}/${tickers.length}).`, 'ok');
        return res;
      }

      atualizarStatus((res && res.error) || 'Não foi possível obter as cotações.', 'erro');
      return res || { ok: false, error: 'Não foi possível obter as cotações.' };
    } finally {
      emAndamento = false;
    }
  }

  async function autoSincronizarFechamentos() {
    if (emAndamento) return { ok: false, ignorado: true };
    if (Date.now() - ultimoManualAtualMs < 10 * 60 * 1000) return { ok: false, ignorado: true };
    if (Date.now() - ultimoAutoMs < AUTO_INTERVALO_MS) return { ok: false, ignorado: true };
    const state = (typeof MatrixDB !== 'undefined') ? MatrixDB.getState() : null;
    if (!state) return { ok: false };
    if (!precisaSincronizar(state.investimentos)) return { ok: false, ignorado: true };
    ultimoAutoMs = Date.now();
    const res = await sincronizar('fechamento');
    if (!res || !res.ok) {
      const fb = await buscarQuotesDoJson();
      if (fb) {
        const mudou = aplicarQuotes(state.investimentos, fb.data, 'fechamento');
        if (mudou) MatrixDB.saveState(state, 'cotacao_fallback_github', { skipCloudSync: true });
        if (typeof MatrixApp !== 'undefined' && MatrixApp.renderInvestments) MatrixApp.renderInvestments();
        return { ok: true, data: fb.data, fonte: 'github' };
      }
    }
    return res;
  }

  // Reaplica o que já está no cache local (sem rede). Usado depois de restaurar a nuvem,
  // que pode trazer precoAtual antigo por cima da cotação recém-buscada.
  function aplicarCacheNoEstado(modo = 'fechamento') {
    try {
      const cache = lerCache();
      const tickers = Object.keys(cache);
      if (!tickers.length) return false;
      const quotes = tickers.map(t => ({
        ticker: t,
        ok: true,
        fechamento: cache[t].fechamento,
        fechamentoData: cache[t].fechamentoData,
        atual: cache[t].atual,
        atualEm: cache[t].atualEm,
        moeda: cache[t].moeda,
        fonte: cache[t].fonte
      }));
      const state = MatrixDB.getState();
      const mudou = aplicarQuotes(state.investimentos, quotes, modo);
      if (mudou) MatrixDB.saveState(state, 'cotacao_cache_local', { skipCloudSync: true });
      return mudou;
    } catch (e) {
      return false;
    }
  }

  function atualizarStatus(texto, tipo) {
    const el = document.getElementById('invQuoteStatus');
    if (!el) return;
    el.textContent = texto || '';
    el.style.color = tipo === 'erro' ? 'var(--rose)' : (tipo === 'ok' ? 'var(--matrix-green)' : 'var(--text-muted)');
  }

  function resumo(item) {
    if (!item) return null;
    const fech = item.cotacaoFechamento != null ? parseFloat(item.cotacaoFechamento) : null;
    const atual = item.cotacaoAtual != null ? parseFloat(item.cotacaoAtual) : null;
    return {
      fechamento: fech,
      fechamentoData: item.cotacaoFechamentoData || '',
      atual,
      atualEm: item.cotacaoAtualEm || '',
      modo: item.cotacaoModo || '',
      atualizadaEm: item.cotacaoAtualizadaEm || ''
    };
  }

  function ultimoErroMsg() { return ultimoErro; }

  // ---------------------------------------------------------------- Tesouro Renda+ 2055 (v175)
  const TESOURO_TD_URL = 'https://www.tesourodireto.com.br/titulos/precos-e-taxas.htm';

  function parseNumeroBR(str) {
    if (str == null) return NaN;
    const limpo = String(str).replace(/R\$/gi, '').replace(/\s+/g, '').replace(/\./g, '').replace(',', '.');
    return parseFloat(limpo);
  }

  function parseTesouroRenda2055FromText(texto) {
    if (!texto) return null;
    const linhas = String(texto).split(/\r?\n/);
    let linhaAlvo = linhas.find(l => /renda\+/i.test(l) && /\b2055\b/.test(l));
    if (!linhaAlvo) {
      linhaAlvo = linhas.find(l => /renda\+/i.test(l) && /15\/12\/2074/.test(l));
    }
    if (!linhaAlvo) {
      const idx = String(texto).search(/Tesouro\s+RendA\+\s+Aposentadoria\s+Extra\s+2055/i);
      if (idx !== -1) linhaAlvo = String(texto).slice(idx, idx + 280);
    }
    if (!linhaAlvo) return null;

    const taxaMatch = linhaAlvo.match(/IPCA\s*\+\s*([0-9]{1,2}[,\.][0-9]{2})\s*%/i) || linhaAlvo.match(/([0-9]{1,2},[0-9]{2})\s*%/);
    const valores = Array.from(linhaAlvo.matchAll(/R\$\s*([0-9]{1,3}(?:\.[0-9]{3})*,[0-9]{2}|[0-9]+,[0-9]{2})/gi))
      .map(m => parseNumeroBR(m[1]))
      .filter(v => isFinite(v) && v > 0);

    if (!taxaMatch || !valores.length) return null;
    const taxa = parseNumeroBR(taxaMatch[1]);
    // Na tabela do Tesouro Direto aparecem 2 valores: Investimento Mínimo (~1% do PU, ex.: R$ 3,80) e Preço Unitário (ex.: R$ 380,35).
    const pu = valores.length >= 2 ? Math.max(...valores) : valores[0];
    const investMin = valores.length >= 2 ? Math.min(...valores) : Math.round((pu / 100) * 100) / 100;
    if (!isFinite(taxa) || taxa <= 0 || !isFinite(pu) || pu < 50) return null;

    return {
      titulo: 'Tesouro RendA+ Aposentadoria Extra 2055',
      pu: Math.round(pu * 100) / 100,
      taxa: Math.round(taxa * 100) / 100,
      investMin: Math.round(investMin * 100) / 100,
      vencimento: '15/12/2074',
      fonte: 'Tesouro Direto (ao vivo)',
      aoVivo: true,
      atualizadoEm: new Date().toISOString()
    };
  }

  function parseTesouroRenda2055FromCsv(csvText) {
    if (!csvText) return null;
    const linhas = String(csvText).split(/\r?\n/);
    let melhor = null;
    let melhorDataNum = -1;
    for (let i = 0; i < linhas.length; i++) {
      const l = linhas[i];
      if (!l || !/renda\+/i.test(l) || !l.includes('15/12/2074')) continue;
      const cols = l.split(';');
      if (cols.length < 6) continue;
      const dataBase = (cols[2] || '').trim(); // DD/MM/AAAA
      const p = dataBase.split('/');
      const dataNum = p.length === 3 ? parseInt(`${p[2]}${p[1]}${p[0]}`, 10) : 0;
      const taxa = parseNumeroBR(cols[3]); // Taxa Compra Manha
      const pu = parseNumeroBR(cols[5]);   // PU Compra Manha
      if (!isFinite(taxa) || taxa <= 0 || !isFinite(pu) || pu < 50) continue;
      if (dataNum > melhorDataNum) {
        melhorDataNum = dataNum;
        melhor = {
          titulo: 'Tesouro RendA+ Aposentadoria Extra 2055',
          pu: Math.round(pu * 100) / 100,
          taxa: Math.round(taxa * 100) / 100,
          investMin: Math.round((pu / 100) * 100) / 100,
          vencimento: '15/12/2074',
          dataBase,
          fonte: 'Tesouro Transparente (Oficial)',
          aoVivo: false,
          atualizadoEm: new Date().toISOString()
        };
      }
    }
    return melhor;
  }

  function isLegacyTesouroFallback(q) {
    if (!q) return true;
    const pu = parseFloat(q.pu);
    const taxa = parseFloat(q.taxa);
    if (!isFinite(pu) || pu < 50 || !isFinite(taxa) || taxa <= 0) return true;
    return Math.abs(pu - 466.07) < 0.01 && Math.abs(taxa - 6.50) < 0.01;
  }

  async function buscarTesouroRenda2055(force = false) {
    // 1. Tempo real direto da página oficial do Tesouro Direto via ponte CORS r.jina.ai
    try {
      const controller = (typeof AbortController !== 'undefined') ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), 11000) : null;
      const urlLive = 'https://r.jina.ai/' + TESOURO_TD_URL + (force ? ('?_=' + Date.now()) : '');
      const res = await fetch(urlLive, {
        headers: { Accept: 'text/plain' },
        cache: 'no-store',
        ...(controller ? { signal: controller.signal } : {})
      });
      if (timer) clearTimeout(timer);
      if (res.ok) {
        const txt = await res.text();
        const parsed = parseTesouroRenda2055FromText(txt);
        if (parsed) return parsed;
      }
    } catch (e) {}

    // 2. Fallback rápido via data/quotes.json (branch `quotes` atualizada pelo GitHub Actions / local)
    const jsonUrls = [RAW_QUOTES_URL + '?_=' + Date.now(), 'data/quotes.json?_=' + Date.now()];
    for (const u of jsonUrls) {
      try {
        const res = await fetch(u, { cache: 'no-store' });
        if (!res.ok) continue;
        const json = await res.json();
        const td = json && json.tesouroRenda2055;
        if (td && !isLegacyTesouroFallback(td)) {
          return Object.assign({}, td, {
            pu: Math.round(parseFloat(td.pu) * 100) / 100,
            taxa: Math.round(parseFloat(td.taxa) * 100) / 100,
            fonte: td.fonte || 'Tesouro Direto (GitHub Actions)',
            atualizadoEm: td.atualizadoEm || json.geradoEm || new Date().toISOString()
          });
        }
      } catch (e) {}
    }

    // 3. Fallback via Apps Script do Matrix (ignora se ainda estiver na versão legada 466,07 / 6,50)
    try {
      const cfg = config();
      if (cfg && cfg.cloudUrl) {
        const sep = cfg.cloudUrl.includes('?') ? '&' : '?';
        const target = `${cfg.cloudUrl}${sep}action=get_tesouro_2055&token=${encodeURIComponent(cfg.cloudToken || '')}&_t=${Date.now()}`;
        const controller = (typeof AbortController !== 'undefined') ? new AbortController() : null;
        const timer = controller ? setTimeout(() => controller.abort(), 9000) : null;
        const res = await fetch(target, {
          method: 'GET',
          mode: 'cors',
          credentials: 'omit',
          cache: 'no-store',
          ...(controller ? { signal: controller.signal } : {})
        });
        if (timer) clearTimeout(timer);
        if (res.ok) {
          const json = await res.json();
          if (json && json.success && json.data && !isLegacyTesouroFallback(json.data)) {
            return json.data;
          }
        }
      }
    } catch (e) {}

    return null;
  }

  function calcularPrazoTesouro2055(refDate = new Date()) {
    const d = refDate instanceof Date ? refDate : new Date(refDate || Date.now());
    const anoAtual = d.getFullYear();
    const mesAtual = d.getMonth(); // 0..11
    const diaAtual = d.getDate();

    // Conversão oficial do Tesouro RendA+ 2055: 15/01/2055; vencimento da 240ª parcela: 15/12/2074
    let mesesAcumulacao = (2055 - anoAtual) * 12 + (0 - mesAtual);
    if (diaAtual > 15) mesesAcumulacao -= 1;
    mesesAcumulacao = Math.max(0, mesesAcumulacao);

    const mesesUsufruto = 240;
    const mesesAteVencimento = mesesAcumulacao + mesesUsufruto;
    const anosInteiros = Math.floor(mesesAcumulacao / 12);
    const mesesExtras = mesesAcumulacao % 12;
    const anosFracionados = mesesAcumulacao / 12;

    const parteAnos = anosInteiros > 0 ? `${anosInteiros} ${anosInteiros === 1 ? 'ano' : 'anos'}` : '';
    const parteMeses = mesesExtras > 0 ? `${mesesExtras} ${mesesExtras === 1 ? 'mês' : 'meses'}` : '';
    const labelAcumulacao = (parteAnos && parteMeses)
      ? `${parteAnos} e ${parteMeses}`
      : (parteAnos || parteMeses || '0 meses');
    const labelCurta = anosInteiros > 0
      ? (mesesExtras > 0 ? `${anosInteiros}a ${mesesExtras}m` : `${anosInteiros}a`)
      : `${mesesExtras}m`;

    return {
      mesesAcumulacao,
      mesesUsufruto,
      mesesAteVencimento,
      anosInteiros,
      mesesExtras,
      anosFracionados,
      dataConversao: '15/01/2055',
      dataVencimento: '15/12/2074',
      labelAcumulacao,
      labelCurta
    };
  }

  function calcularAporteTesouro2055(rendaDesejada, params, refDate = new Date()) {
    const prazo = calcularPrazoTesouro2055(refDate);
    const mesesAcumulacao = prazo.mesesAcumulacao;
    const mesesUsufruto = prazo.mesesUsufruto;
    const fatorIr = 0.875; // 15% de IR sobre os ganhos reais
    const taxaRealPct = parseFloat(params && params.taxaReal);
    const taxaReal = (isFinite(taxaRealPct) && taxaRealPct >= 0 ? taxaRealPct : 7.15) / 100;
    const saldoAtual = Math.max(0, parseFloat(params && params.saldoAtual) || 0);
    const puTitulo = Math.max(0, parseFloat(params && params.puTitulo) || 380.35);
    const renda = Math.max(0, parseFloat(rendaDesejada) || 0);

    const rMes = Math.pow(1 + taxaReal, 1 / 12) - 1;
    const rendaBrutaNecessaria = renda / fatorIr;
    const vpSaques = rMes === 0
      ? rendaBrutaNecessaria * mesesUsufruto
      : rendaBrutaNecessaria * (1 - Math.pow(1 + rMes, -mesesUsufruto)) / rMes;

    const fatorCapitalizacao = Math.pow(1 + rMes, mesesAcumulacao);
    const fvSaldoAtual = saldoAtual * fatorCapitalizacao;
    const saldoLiquidoAcumular = Math.max(0, vpSaques - fvSaldoAtual);

    const fatorAcum = mesesAcumulacao <= 0
      ? 0
      : (rMes === 0 ? mesesAcumulacao : (fatorCapitalizacao - 1) / rMes);
    const aporteMensal = fatorAcum > 0 ? saldoLiquidoAcumular / fatorAcum : saldoLiquidoAcumular;
    const titulosPorMes = puTitulo > 0 ? aporteMensal / puTitulo : 0;
    const puNaConversao = puTitulo * fatorCapitalizacao;
    const totalTitulosAcumulados = puNaConversao > 0 ? (vpSaques / puNaConversao) : 0;
    const titulosJaAcumulados = puTitulo > 0 ? (saldoAtual / puTitulo) : 0;
    const titulosFaltantes = Math.max(0, totalTitulosAcumulados - titulosJaAcumulados);
    const titulosFixosPorMes = mesesAcumulacao > 0 ? (titulosFaltantes / mesesAcumulacao) : titulosFaltantes;
    const aporteHojePorTitulos = titulosFixosPorMes * puTitulo;
    const aporteEm5AnosPorTitulos = aporteHojePorTitulos * Math.pow(1 + taxaReal, Math.min(5, prazo.anosFracionados));
    const aporteEm10AnosPorTitulos = aporteHojePorTitulos * Math.pow(1 + taxaReal, Math.min(10, prazo.anosFracionados));
    const aporteEm20AnosPorTitulos = aporteHojePorTitulos * Math.pow(1 + taxaReal, Math.min(20, prazo.anosFracionados));

    return {
      aporteMensal,
      vpSaques,
      titulosPorMes,
      totalTitulosAcumulados,
      titulosJaAcumulados,
      titulosFaltantes,
      titulosFixosPorMes,
      aporteHojePorTitulos,
      aporteEm5AnosPorTitulos,
      aporteEm10AnosPorTitulos,
      aporteEm20AnosPorTitulos,
      puNaConversao,
      fvSaldoAtual,
      fatorCapitalizacao,
      rendaBrutaNecessaria,
      rMes,
      prazo
    };
  }

  return {
    tickerDe,
    posicaoAtiva,
    tickersDaCarteira,
    buscarQuotes,
    buscarQuotesAoVivo,
    parseTesouroRenda2055FromText,
    parseTesouroRenda2055FromCsv,
    buscarTesouroRenda2055,
    calcularPrazoTesouro2055,
    calcularAporteTesouro2055,
    sincronizar,
    autoSincronizarFechamentos,
    resumo,
    aplicarCacheNoEstado,
    formatarDataCurta,
    formatarHoraCurta,
    ultimoErroMsg,
    atualizarStatus
  };
})();

if (typeof window !== 'undefined') {
  window.MarketQuotes = MarketQuotes;
}
