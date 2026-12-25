import "server-only";

export type Pagina = { url: string; texto: string; imagem: string | null; titulo: string };

const UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
// cabeçalhos de navegador de verdade: alguns sites (Fragrantica/Cloudflare) só respondem com eles
const CABECALHOS: Record<string, string> = {
  "User-Agent": UA,
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
  "Accept-Language": "pt-BR,pt;q=0.9,en;q=0.8",
  "sec-ch-ua": '"Chromium";v="124", "Not.A/Brand";v="24"',
  "sec-ch-ua-mobile": "?1",
  "sec-ch-ua-platform": '"iOS"',
  "sec-fetch-dest": "document",
  "sec-fetch-mode": "navigate",
  "sec-fetch-site": "none",
  "sec-fetch-user": "?1",
  "upgrade-insecure-requests": "1",
};

const meta = (html: string, prop: string) =>
  html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${prop}["'][^>]+content=["']([^"']+)["']`, "i"))?.[1] ??
  html.match(new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${prop}["']`, "i"))?.[1] ?? null;

function paraTexto(html: string) {
  return html
    .replace(/<(script|style|noscript|svg|iframe)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<img[^>]*alt=["']([^"']+)["'][^>]*>/gi, " [$1] ")
    // a força dos acordes no Fragrantica vem na largura da barra
    .replace(/<div[^>]*accord-bar[^>]*width:\s*([\d.]+)%[^>]*>([^<]*)</gi, " $2 ($1%) <")
    .replace(/<(br|\/p|\/div|\/li|\/h\d)[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"')
    .replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim();
}

async function baixar(url: string): Promise<Pagina | null> {
  try {
    const r = await fetch(url, { headers: CABECALHOS, signal: AbortSignal.timeout(8000), redirect: "follow" });
    if (!r.ok) return null;
    const html = await r.text();
    // página de bloqueio do Cloudflare não serve: trata como falha
    if (html.length < 2000 || /cf-challenge|Just a moment|Attention Required|captcha|Enable JavaScript and cookies/i.test(html.slice(0, 5000))) return null;
    const texto = paraTexto(html);
    // pula o menu do site: começa perto da pirâmide ou dos acordes, se achar
    const i = texto.search(/acordes principais|main accords|pirâmide|pyramid|notas de topo|top notes/i);
    const recorte = (i > 3000 ? texto.slice(i - 3000) : texto).slice(0, 30000);
    const imagem = meta(html, "og:image") ?? html.match(/https:\/\/fimgs\.net\/mdimg\/perfume[^"' )]+\.jpg/)?.[0] ?? null;
    return { url, texto: recorte, imagem: imagem?.startsWith("http") ? imagem : null, titulo: meta(html, "og:title") ?? "" };
  } catch {
    return null;
  }
}

/**
 * Reserva: proxy leitor (r.jina.ai) que renderiza a página e passa pelo Cloudflare.
 * Só a URL pública do perfume é enviada — nenhum dado do usuário. Devolve texto já limpo.
 */
// cabeçalhos do proxy leitor; com a chave (process.env, nunca no código) ele renderiza e fura o Cloudflare
function cabecalhosLeitor(): Record<string, string> {
  const h: Record<string, string> = { Accept: "text/plain", "Accept-Language": "pt-BR,pt;q=0.9,en;q=0.8" };
  if (process.env.JINA_API_KEY) { h.Authorization = `Bearer ${process.env.JINA_API_KEY}`; h["X-Engine"] = "browser"; }
  return h;
}

async function viaLeitor(url: string): Promise<Pagina | null> {
  try {
    const r = await fetch(`https://r.jina.ai/${url}`, { headers: cabecalhosLeitor(), signal: AbortSignal.timeout(30000) });
    if (!r.ok) return null;
    const txt = await r.text();
    if (txt.length < 500 || /Just a moment|Attention Required|captcha/i.test(txt.slice(0, 2000))) return null;
    const i = txt.search(/acordes principais|main accords|pirâmide|pyramid|notas de topo|top notes/i);
    const recorte = (i > 3000 ? txt.slice(i - 3000) : txt).slice(0, 30000);
    const imagem = txt.match(/https:\/\/fimgs\.net\/mdimg\/perfume[^\s"')]+\.jpg/)?.[0] ?? null;
    const titulo = txt.match(/Title:\s*(.+)/i)?.[1]?.trim() ?? "";
    return { url, texto: recorte, imagem, titulo };
  } catch {
    return null;
  }
}

/** Diagnóstico: testa cada caminho de leitura e diz o que aconteceu em cada um. */
export async function diagnosticarLeitura(url: string): Promise<Record<string, string>> {
  const r: Record<string, string> = {};
  const tentar = async (nome: string, u: string, headers: Record<string, string>, bloqueio: RegExp) => {
    try {
      const resp = await fetch(u, { headers, signal: AbortSignal.timeout(20000), redirect: "follow" });
      const txt = await resp.text();
      const bloqueado = bloqueio.test(txt.slice(0, 5000));
      r[nome] = `HTTP ${resp.status}, ${txt.length} letras${bloqueado ? " — BLOQUEIO (Cloudflare)" : resp.ok && txt.length >= 2000 ? " — ok" : " — vazio/curto"}`;
    } catch (e) {
      r[nome] = `falhou: ${e instanceof Error ? e.message.slice(0, 120) : "erro"}`;
    }
  };
  await tentar("direto", url, CABECALHOS, /cf-challenge|Just a moment|Attention Required|captcha|Enable JavaScript and cookies/i);
  const alt = /fragrantica\.com\.br/i.test(url) ? url.replace(/fragrantica\.com\.br/i, "fragrantica.com")
    : /fragrantica\.com(?!\.br)/i.test(url) ? url.replace(/fragrantica\.com(?!\.br)/i, "fragrantica.com.br") : null;
  if (alt) await tentar("alternativo", alt, CABECALHOS, /cf-challenge|Just a moment|Attention Required|captcha|Enable JavaScript and cookies/i);
  r.chave_leitor = process.env.JINA_API_KEY ? "configurada" : "FALTA (JINA_API_KEY na Vercel)";
  await tentar("proxy_leitor", `https://r.jina.ai/${url}`, cabecalhosLeitor(), /Just a moment|Attention Required|captcha/i);
  const pg = await lerPagina(url);
  r.resultado = pg ? `LEU: ${pg.texto.length} letras, início: ${pg.texto.slice(0, 160).replace(/\s+/g, " ")}` : "nenhum caminho funcionou";
  return r;
}

/** Baixa a página do perfume e devolve o texto, a foto oficial e o título. Null se o site bloquear. */
export async function lerPagina(url: string): Promise<Pagina | null> {
  const p = await baixar(url);
  if (p) return p;
  // Fragrantica às vezes bloqueia um domínio e libera o outro (.com x .com.br): tenta o alternativo
  const alt = /fragrantica\.com\.br/i.test(url) ? url.replace(/fragrantica\.com\.br/i, "fragrantica.com")
    : /fragrantica\.com(?!\.br)/i.test(url) ? url.replace(/fragrantica\.com(?!\.br)/i, "fragrantica.com.br")
    : null;
  if (alt) { const a = await baixar(alt); if (a) return a; }
  // último recurso: o proxy leitor passa pelo Cloudflare do Fragrantica/Parfumo
  return await viaLeitor(url);
}

/** Primeiro link de página de perfume (Fragrantica ou Parfumo) encontrado num texto. */
export const linkDePerfume = (t: string) => t.match(/https?:\/\/(?:www\.)?(?:fragrantica\.com(?:\.br)?\/perfume|parfumo\.(?:com|net|de)\/Perfumes)\/[^\s)"'\]]+/i)?.[0] ?? null;
