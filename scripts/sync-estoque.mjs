#!/usr/bin/env node
/* ============================================================
   SINCRONIZAÇÃO DE ESTOQUE — Loja Conectada → site
   ------------------------------------------------------------
   Lê o estoque real da loja na API do integrador e regrava
   assets/estoque.js (a lista de veículos usada pelo site).

   Roda sozinho pelo GitHub Actions. Para rodar na mão:
     LC_TOKEN=xxxx node scripts/sync-estoque.mjs
   Para testar sem chamar a API (usando um arquivo salvo):
     node scripts/sync-estoque.mjs --fixture caminho/resposta.json
   ============================================================ */

import { writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const RAIZ     = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BASE_API = 'https://api-site.lojaconectada.com.br/v2';
const LOJA_ID  = process.env.LC_LOJA_ID || '261';
const TOKEN    = process.env.LC_TOKEN;
const SITE     = 'https://jrveiculossantos.com.br/';

/* Campos que NUNCA vão para o site público.
   A API devolve placa e chassi — dado sensível do veículo e do proprietário.
   Só copiamos o que está na lista de permitidos abaixo. */
const NUNCA_PUBLICAR = ['license_plate', 'chassi'];

/* Anúncios que NÃO devem aparecer no site, mesmo que continuem no painel.
   Use o número do anúncio (ad_id). Para voltar a mostrar, é só tirar da lista.
   O ideal é ocultar/baixar no próprio painel; esta lista é para quando
   isso não for possível na hora. */
const OCULTAR_DO_SITE = new Set([
  448359, // Fiat Toro 2.4 16V Multiair Volcano 2019 — retirado a pedido em 28/11/2026
  451808, // Chevrolet Cobalt 1.4 SFI LTZ 8V 2012 — retirado a pedido em 05/12/2026
]);

/* ---------------- utilidades ---------------- */

const semAcento = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '');
const slug = s => semAcento(s).toLowerCase().replace(/[^a-z0-9]+/g, '');

/* Siglas técnicas que devem continuar em caixa alta. */
const SIGLAS = /^(tsi|tce|tgdi|gdi|mpi|msi|sce|thp|crdi|gls|glx|lts?|ltz|lt|xlt|xls|xei|xrs|cvt|awd|4wd|4x4|4x2|cd|cs|sv|sl|se|s|ex|exl|lx|rs|gt|abs|srs|dvd|led)$/i;

/** "NISSAN" -> "Nissan" · "JAC" -> "JAC" · "HB20S" -> "HB20S" · "T-CROSS" -> "T-Cross" */
function titulo(txt) {
  return String(txt || '')
    .trim()
    .split(/\s+/)
    .map(palavra =>
      palavra.split('-').map(p => {
        if (!p) return p;
        if (/\d/.test(p)) return p.toUpperCase();            // HB20S, J2, C3, 16V, 1.6
        if (SIGLAS.test(p)) return p.toUpperCase();          // TSI, AWD, LTZ
        if (p.length <= 3 && p === p.toUpperCase()) return p; // JAC, VW, BMW
        return p[0].toUpperCase() + p.slice(1).toLowerCase();
      }).join('-')
    )
    .join(' ');
}

const fmtKm = n => Number(n || 0).toLocaleString('pt-BR');

/* A API grava as marcas sem acento e em caixa alta. */
const MARCAS = {
  'CITROEN': 'Citroën', 'CAOA CHERY': 'Caoa Chery', 'CHERY': 'Chery',
  'JAC': 'JAC', 'BMW': 'BMW', 'GM': 'GM', 'VW': 'VW', 'KIA': 'Kia',
  'LAND ROVER': 'Land Rover', 'MERCEDES-BENZ': 'Mercedes-Benz',
  'RAM': 'RAM', 'JEEP': 'Jeep', 'BYD': 'BYD', 'GWM': 'GWM',
};
const marcaLabel = nome => MARCAS[String(nome || '').toUpperCase().trim()] || titulo(nome);

/** A API mistura "SUV" e "UTILITÁRIO ESPORTIVO" para a mesma coisa. */
const CARROCERIA = {
  'HATCHBACK': 'Hatch',
  'SEDAN': 'Sedan',
  'SUV': 'SUV',
  'UTILITARIO ESPORTIVO': 'SUV',
  'PICAPE': 'Picape',
  'PERUA': 'Perua',
  'MINIVAN': 'Minivan',
  'CUPE': 'Cupê',
  'CONVERSIVEL': 'Conversível',
  'VAN': 'Van',
};
function carroceria(nome) {
  const chave = semAcento(nome).toUpperCase().trim();
  return CARROCERIA[chave] || titulo(nome) || 'Veículo';
}

/* ---------------- busca na API ---------------- */

async function buscarEstoque() {
  if (!TOKEN) throw new Error('Falta a variável LC_TOKEN (o token da API).');
  const veiculos = [];
  let url = `${BASE_API}/dealer/${LOJA_ID}/inventory`;
  let pagina = 1;

  while (url) {
    const resp = await fetch(url, {
      headers: { 'Authorization': `Token ${TOKEN}`, 'Accept': 'application/json' },
    });
    if (!resp.ok) throw new Error(`API respondeu ${resp.status} em ${url}`);
    const dados = await resp.json();
    veiculos.push(...(dados.results || []));
    console.log(`  página ${pagina}: ${dados.results?.length || 0} veículos`);
    // a API devolve o "next" em http:// — forçamos https
    url = dados.next ? dados.next.replace(/^http:/, 'https:') : null;
    pagina++;
    if (pagina > 50) break; // trava de segurança
  }
  return veiculos;
}

/* ---------------- tradução ---------------- */

/* O campo de texto do preço é livre no painel, e às vezes chega sujo
   (já veio "True" num veículo). Nesses casos ignoramos e mostramos o valor. */
const LIXO_PRECO = /^(true|false|null|undefined|nan|0|-|\.)$/i;
function rotuloPreco(txt) {
  const t = String(txt || '').trim();
  if (!t || LIXO_PRECO.test(t)) return '';
  return t;
}

function traduzir(v) {
  const marca = marcaLabel(v.manufacturer?.name);
  const modelo     = titulo(v.model?.name);
  const versao     = titulo(v.version?.name);
  const nome       = [marca, modelo, versao].filter(Boolean).join(' ').replace(/\s+/g, ' ');

  const anoFab = v.make_year || v.model_year;
  const anoMod = v.model_year || v.make_year;

  const opcionais = (v.optionals || [])
    .map(o => titulo(o.name))
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b, 'pt-BR'));

  const fotos = (v.photos || [])
    .slice()
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    .map(f => f.photo)
    .filter(Boolean);

  return {
    id: v.ad_id,
    name: nome,
    brand: slug(v.manufacturer?.name),
    brandLabel: marca,
    year: anoMod,
    yearLabel: anoFab === anoMod ? String(anoMod) : `${anoFab}/${anoMod}`,
    km: fmtKm(v.km),
    kmNum: Number(v.km || 0),
    showKm: v.show_km_site !== false,
    price: Number(v.price || 0),
    priceLabel: rotuloPreco(v.text_price_site),      // ex.: "CONSULTE"
    showPrice: v.show_price_site !== false,
    body: carroceria(v.bodywork?.name),
    transmission: titulo(v.transmission?.name),
    fuel: titulo(v.fuel?.name),
    color: titulo(v.color?.name),
    doors: v.doors || null,
    optionals: opcionais,
    destaque: !!v.featured,
    aceitaTroca: !!v.accept_exchange,
    fotos,
    descricao: montarDescricao({ nome, anoMod, km: fmtKm(v.km), body: carroceria(v.bodywork?.name),
                                 transmissao: titulo(v.transmission?.name), fuel: titulo(v.fuel?.name),
                                 cor: titulo(v.color?.name), opcionais }),
  };
}

function montarDescricao({ nome, anoMod, km, body, transmissao, fuel, cor, opcionais }) {
  /* "é um SUV automático na cor prata, com motor flex e 7.234 km rodados"
     — a cor entra depois de "na cor" para não brigar com o gênero da carroceria. */
  const ficha = [
    body,
    transmissao ? transmissao.toLowerCase() : '',
    cor ? `na cor ${cor.toLowerCase()}` : '',
  ].filter(Boolean).join(' ');

  const detalhes = [
    fuel ? `motor ${fuel.toLowerCase()}` : '',
    km ? `${km} km rodados` : '',
  ].filter(Boolean).join(' e ');

  const itens = opcionais.length
    ? ` Vem com ${opcionais.slice(0, 6).join(', ').toLowerCase()}${opcionais.length > 6 ? ' e mais' : ''}.`
    : '';

  return `O ${nome} ${anoMod} é um ${ficha}${detalhes ? ', com ' + detalhes : ''}.${itens} ` +
    `Veículo periciado, com procedência garantida e pronto para transferência. ` +
    `Aceitamos seu usado na troca e temos ótimas condições de financiamento. ` +
    `Agende seu test drive com a equipe da JR Veículos, em Santos — SP.`;
}

/* ---------------- geração dos arquivos ---------------- */

function gerarEstoqueJs(carros) {
  const cab = `/* ============================================================
   ARQUIVO GERADO AUTOMATICAMENTE — NÃO EDITE À MÃO
   Fonte: painel Loja Conectada (loja ${LOJA_ID})
   Atualizado em: ${new Date().toISOString()}
   Veículos: ${carros.length}
   ============================================================ */\n`;
  return `${cab}window.CARS_SYNC = ${JSON.stringify(carros, null, 1)};\n`;
}

function gerarSitemap(carros) {
  const hoje = new Date().toISOString().slice(0, 10);
  const fixas = { '': '1.0', 'estoque.html': '0.9', 'sobre.html': '0.6', 'privacidade.html': '0.3' };
  const linhas = Object.entries(fixas).map(([p, pr]) =>
    `  <url><loc>${SITE}${p}</loc><lastmod>${hoje}</lastmod><priority>${pr}</priority></url>`);
  for (const c of carros) {
    linhas.push(`  <url><loc>${SITE}carro.html?id=${c.id}</loc><lastmod>${hoje}</lastmod><priority>0.7</priority></url>`);
  }
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${linhas.join('\n')}\n</urlset>\n`;
}

/* ---------------- comparação com o que já está no site ---------------- */

/** Lê o window.CARS_SYNC atualmente gravado (ou [] se não existir/estiver ilegível). */
function lerEstoqueAtual() {
  try {
    const txt = readFileSync(resolve(RAIZ, 'assets/estoque.js'), 'utf8');
    const ini = txt.indexOf('window.CARS_SYNC = ');
    if (ini < 0) return [];
    const json = txt.slice(ini + 'window.CARS_SYNC = '.length).trim().replace(/;\s*$/, '');
    return JSON.parse(json);
  } catch {
    return [];
  }
}

/** Mostra no log do Actions quais preços mudaram, entraram ou saíram. */
function relatarPrecos(antes, depois) {
  const fmt = n => 'R$ ' + Number(n || 0).toLocaleString('pt-BR');
  const mapaAntes = new Map(antes.map(c => [c.id, c]));
  const idsDepois = new Set(depois.map(c => c.id));
  for (const c of depois) {
    const a = mapaAntes.get(c.id);
    if (!a) console.log(`  + entrou: ${c.name} — ${fmt(c.price)}`);
    else if (a.price !== c.price) console.log(`  $ preço: ${c.name} — ${fmt(a.price)} → ${fmt(c.price)}`);
  }
  for (const a of antes) if (!idsDepois.has(a.id)) console.log(`  - saiu: ${a.name}`);
}

/* ---------------- execução ---------------- */

async function main() {
  const iFixture = process.argv.indexOf('--fixture');
  let brutos;

  if (iFixture > -1) {
    const caminho = process.argv[iFixture + 1];
    console.log(`Lendo arquivo de teste: ${caminho}`);
    const j = JSON.parse(readFileSync(caminho, 'utf8'));
    brutos = j.results || j;
  } else {
    console.log(`Consultando a API da loja ${LOJA_ID}...`);
    brutos = await buscarEstoque();
  }

  if (!Array.isArray(brutos) || !brutos.length) {
    throw new Error('A API não devolveu nenhum veículo — abortando para não apagar o estoque do site.');
  }

  const ocultos = brutos.filter(v => OCULTAR_DO_SITE.has(Number(v.ad_id)));
  if (ocultos.length) console.log(`  oculto(s) do site: ${ocultos.map(v => v.ad_id).join(', ')}`);
  const carros = brutos.filter(v => !OCULTAR_DO_SITE.has(Number(v.ad_id))).map(traduzir);

  /* conferências */
  const semFoto = carros.filter(c => !c.fotos.length);
  const semPreco = carros.filter(c => !c.price && !c.priceLabel);
  const vazados = brutos.filter(v => NUNCA_PUBLICAR.some(k => v[k]))
                        .filter(v => JSON.stringify(carros).includes(String(v.license_plate || ' ')));

  if (vazados.length)  throw new Error('ABORTADO: dado sensível (placa/chassi) chegou ao arquivo público.');

  /* Só regrava se algum dado mudou (preço, km, fotos, carro entrou/saiu).
     Antes o arquivo era regravado toda vez só por causa da data no cabeçalho,
     gerando um commit + deploy a cada execução sem nada novo. */
  const anteriores = lerEstoqueAtual();
  const mudou = JSON.stringify(anteriores) !== JSON.stringify(carros);

  if (mudou) {
    mkdirSync(resolve(RAIZ, 'assets'), { recursive: true });
    writeFileSync(resolve(RAIZ, 'assets/estoque.js'), gerarEstoqueJs(carros));
    writeFileSync(resolve(RAIZ, 'sitemap.xml'), gerarSitemap(carros));
    console.log(`\n✓ ${carros.length} veículos gravados em assets/estoque.js`);
    console.log(`✓ sitemap.xml regenerado (${carros.length + 4} URLs)`);
    relatarPrecos(anteriores, carros);
  } else {
    console.log(`\n= Nenhuma mudança nos ${carros.length} veículos — arquivos mantidos.`);
  }
  console.log(`  destaques: ${carros.filter(c => c.destaque).length}`);
  console.log(`  marcas: ${[...new Set(carros.map(c => c.brandLabel))].sort().join(', ')}`);
  if (semFoto.length)  console.log(`  ⚠ ${semFoto.length} sem foto: ${semFoto.map(c => c.name).join(' | ')}`);
  if (semPreco.length) console.log(`  ⚠ ${semPreco.length} sem preço: ${semPreco.map(c => c.name).join(' | ')}`);
}

main().catch(e => { console.error('\n✗ ' + e.message); process.exit(1); });
