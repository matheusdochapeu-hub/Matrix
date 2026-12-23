#!/usr/bin/env node
/**
 * MATRIX FINANCE - GERA data/quotes.json
 *
 * Roda no GitHub Actions (servidor), então não sofre com CORS.
 * 1. Lê os tickers da carteira no backup da planilha (action=get_state).
 * 2. Busca fechamento do dia anterior + preço atual no Yahoo Finance.
 * 3. Escreve data/quotes.json, servido pelo GitHub Pages junto com o app.
 *
 * Uso local: node scripts/fetch-quotes.mjs
 */
import { writeFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

const BACKUP_URL = 'https://script.google.com/macros/s/AKfycbyTXjWm4651tmwl4AujcG299cHBYGmECtLKoTruRaI7y9kzNOKr58QeKp0O46Erxb7DFQ/exec';
const TOKEN = (process.env.MATRIX_TOKEN || '').trim();
if (!TOKEN) {
  console.warn('[quotes] MATRIX_TOKEN ausente; usando tickers de fallback (configure o secret MATRIX_TOKEN para ler a carteira).');
}
const FALLBACK_TICKERS = ['CSNA3', 'MGLU3'];
const OUT = path.join(process.cwd(), 'data', 'quotes.json');

const log = (...a) => console.log('[quotes]', ...a);

function tickerDe(item) {
  if (!item) return null;
  if (item.ticker) {
    const t = String(item.ticker).toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (t) return t;
  }
  const m = String(item.ativo || '').toUpperCase().match(/\b([A-Z]{4}\d{1,2})\b/);
  return m ? m[1] : null;
}

async function tickersDaCarteira() {
  try {
    if (!TOKEN) {
      log('sem token; usando fallback');
      return FALLBACK_TICKERS;
    }
    const url = `${BACKUP_URL}?action=get_state&token=${encodeURIComponent(TOKEN)}&_t=${Date.now()}`;
    const res = await fetch(url, { headers: { 'User-Agent': 'matrix-quotes-bot' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    const inv = json && json.data && Array.isArray(json.data.investimentos) ? json.data.investimentos : [];
    const set = new Set();
    inv.forEach((it) => {
      const t = tickerDe(it);
      if (t) set.add(t);
    });
    if (set.size) return Array.from(set).slice(0, 12);
    log('carteira sem tickers; usando fallback');
  } catch (e) {
    log('não consegui ler a carteira:', e.message);
  }
  return FALLBACK_TICKERS;
}

async function cotacao(ticker) {
  const symbol = `${ticker}.SA`;
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=1mo&interval=1d&includePrePost=false`;
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`Yahoo HTTP ${res.status}`);
  const json = await res.json();
  const result = json && json.chart && json.chart.result && json.chart.result[0];
  if (!result) throw new Error('sem resultado');

  const meta = result.meta || {};
  const ts = result.timestamp || [];
  const closes = (result.indicators && result.indicators.quote && result.indicators.quote[0] && result.indicators.quote[0].close) || [];
  const hoje = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());

  let fechamento = null;
  let fechamentoData = null;
  for (let i = ts.length - 1; i >= 0; i--) {
    if (closes[i] == null) continue;
    const dia = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date(ts[i] * 1000));
    if (dia < hoje) {
      fechamento = closes[i];
      fechamentoData = dia;
      break;
    }
  }
  if (fechamento == null) fechamento = meta.chartPreviousClose ?? meta.previousClose ?? null;
  const atual = typeof meta.regularMarketPrice === 'number' ? meta.regularMarketPrice : (closes.length ? closes[closes.length - 1] : fechamento);

  const r2 = (v) => (v == null || !isFinite(v)) ? null : Math.round(Number(v) * 100) / 100;
  return {
    ticker,
    ok: true,
    moeda: meta.currency || 'BRL',
    fechamento: r2(fechamento),
    fechamentoData,
    atual: r2(atual),
    atualEm: meta.regularMarketTime ? new Date(meta.regularMarketTime * 1000).toISOString() : new Date().toISOString(),
    fonte: 'Yahoo Finance (GitHub Actions)'
  };
}

function parseBrNum(str) {
  return parseFloat(String(str || '').replace(/R\$/gi, '').replace(/\s+/g, '').replace(/\./g, '').replace(',', '.'));
}

async function cotacaoTesouroRenda2055() {
  // 1. Página oficial do Tesouro Direto via r.jina.ai (intradiário ao vivo)
  try {
    const res = await fetch('https://r.jina.ai/https://www.tesourodireto.com.br/titulos/precos-e-taxas.htm', {
      headers: { Accept: 'text/plain', 'User-Agent': 'matrix-quotes-bot' }
    });
    if (res.ok) {
      const txt = await res.text();
      const linha = txt.split(/\r?\n/).find(l => /renda\+/i.test(l) && (/\b2055\b/.test(l) || /15\/12\/2074/.test(l)));
      if (linha) {
        const taxaM = linha.match(/IPCA\s*\+\s*([0-9]{1,2}[,\.][0-9]{2})\s*%/i) || linha.match(/([0-9]{1,2},[0-9]{2})\s*%/);
        const vals = Array.from(linha.matchAll(/R\$\s*([0-9]{1,3}(?:\.[0-9]{3})*,[0-9]{2}|[0-9]+,[0-9]{2})/gi))
          .map(m => parseBrNum(m[1]))
          .filter(v => isFinite(v) && v > 0);
        if (taxaM && vals.length) {
          const taxa = Math.round(parseBrNum(taxaM[1]) * 100) / 100;
          const pu = Math.round((vals.length >= 2 ? Math.max(...vals) : vals[0]) * 100) / 100;
          const investMin = Math.round((vals.length >= 2 ? Math.min(...vals) : pu / 100) * 100) / 100;
          if (pu >= 50 && taxa > 0) {
            return {
              titulo: 'Tesouro RendA+ Aposentadoria Extra 2055',
              pu,
              taxa,
              investMin,
              vencimento: '15/12/2074',
              fonte: 'Tesouro Direto (GitHub Actions)',
              aoVivo: true,
              atualizadoEm: new Date().toISOString()
            };
          }
        }
      }
    }
  } catch (e) {
    log('tesouro ao vivo falhou:', e.message);
  }

  // 2. Fallback oficial: CSV do Tesouro Transparente (taxa e PU de abertura do dia útil mais recente)
  try {
    const csvUrl = 'https://www.tesourotransparente.gov.br/ckan/dataset/df56aa42-484a-4a59-8184-7676580c81e3/resource/796d2059-14e9-44e3-80c9-2d9e30b405c1/download/precotaxatesourodireto.csv';
    const res = await fetch(csvUrl, { headers: { 'User-Agent': 'matrix-quotes-bot' } });
    if (res.ok) {
      const txt = await res.text();
      let melhor = null;
      let melhorDataNum = -1;
      for (const l of txt.split(/\r?\n/)) {
        if (!/renda\+/i.test(l) || !l.includes('15/12/2074')) continue;
        const cols = l.split(';');
        if (cols.length < 6) continue;
        const dataBase = (cols[2] || '').trim();
        const p = dataBase.split('/');
        const dataNum = p.length === 3 ? parseInt(`${p[2]}${p[1]}${p[0]}`, 10) : 0;
        const taxa = Math.round(parseBrNum(cols[3]) * 100) / 100;
        const pu = Math.round(parseBrNum(cols[5]) * 100) / 100;
        if (pu >= 50 && taxa > 0 && dataNum > melhorDataNum) {
          melhorDataNum = dataNum;
          melhor = {
            titulo: 'Tesouro RendA+ Aposentadoria Extra 2055',
            pu,
            taxa,
            investMin: Math.round((pu / 100) * 100) / 100,
            vencimento: '15/12/2074',
            dataBase,
            fonte: 'Tesouro Transparente (Oficial)',
            aoVivo: false,
            atualizadoEm: new Date().toISOString()
          };
        }
      }
      if (melhor) return melhor;
    }
  } catch (e) {
    log('tesouro CSV falhou:', e.message);
  }
  return null;
}

async function main() {
  const tickers = await tickersDaCarteira();
  log('tickers:', tickers.join(', '));
  const quotes = [];
  for (const t of tickers) {
    try {
      quotes.push(await cotacao(t));
      log('ok', t);
    } catch (e) {
      quotes.push({ ticker: t, ok: false, error: e.message });
      log('falhou', t, e.message);
    }
  }

  const tesouroRenda2055 = await cotacaoTesouroRenda2055();
  if (tesouroRenda2055) {
    log('ok Tesouro Renda+ 2055:', `PU R$ ${tesouroRenda2055.pu} • IPCA + ${tesouroRenda2055.taxa}%`);
  }

  const payload = { geradoEm: new Date().toISOString(), quotes };
  if (tesouroRenda2055) payload.tesouroRenda2055 = tesouroRenda2055;
  mkdirSync(path.dirname(OUT), { recursive: true });

  // por padrão só regrava se algo mudou (evita commit à toa). No workflow a branch `quotes`
  // recebe um commit novo a cada execução, então lá usamos QUOTES_ALWAYS_WRITE=1.
  if (process.env.QUOTES_ALWAYS_WRITE !== '1' && existsSync(OUT)) {
    try {
      const atual = JSON.parse(readFileSync(OUT, 'utf8'));
      const igual = JSON.stringify(atual.quotes) === JSON.stringify(quotes)
        && JSON.stringify(atual.tesouroRenda2055 || null) === JSON.stringify(tesouroRenda2055 || null);
      if (igual) {
        log('sem mudança nas cotações; nada a gravar');
        return;
      }
    } catch (e) {}
  }

  writeFileSync(OUT, JSON.stringify(payload, null, 2) + '\n');
  log('gravado', OUT);
}

main().then(() => process.exit(0)).catch((e) => {
  console.error('[quotes] erro fatal:', e);
  process.exit(1);
});
